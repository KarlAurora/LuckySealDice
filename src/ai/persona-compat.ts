import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { AiNarrationConfig } from '../config.js'
import type {
  AiPersonaSourceMode,
  AiPersonaSyncStatus,
  LLBotAiProvider,
  ResolvedPersonaContext,
} from '../types.js'
import { loadJsonFilesFromDir } from '../utils/fs.js'
import {
  BUILTIN_LG_PERSONA_PRESETS,
  BUILTIN_LG_STYLE_PRESETS,
  clonePersonaConfig,
  cloneStyleConfig,
  DEFAULT_LG_PERSONA,
  DEFAULT_LG_STYLE,
  mergeDefined,
  mergeStylePatch,
  normalizeLuckyGeminiPreset,
  type LuckyGeminiPersonaConfig,
  type LuckyGeminiPersonaPreset,
  type LuckyGeminiPluginRawConfig,
  type LuckyGeminiStyleConfig,
  type LuckyGeminiWorkspaceOverride,
} from './lucky-gemini/presets.js'
import {
  compileLuckyGeminiPrompt,
  expandLuckyGeminiMacros,
  scanInlineLorebook,
  type PersonaMacroContext,
} from './lucky-gemini/prompt-compiler.js'

export { expandLuckyGeminiMacros, normalizeLuckyGeminiPreset, type PersonaMacroContext }

const LUCKY_GEMINI_PLUGIN_NAME = 'luckylillia-plugin-lucky-gemini'
const PRESETS_CACHE_TTL_MS = 15_000
const PLUGINS_JSON_FILENAME = 'plugins.json'
const SHARED_STORAGE_SUBDIR = 'shared'
const LG_PERSONAS_SUBDIR = 'personas'
const LG_WORKSPACES_SUBDIR = 'workspaces'
const LG_WORKSPACES_FILENAME = 'groups.json'
const CUSTOM_PRESET_ID = 'custom'
const INHERIT_PRESET_ID = 'inherit'
const SCOPE_PREFIX_GROUP = 'group:'
const SCOPE_PREFIX_CHANNEL = 'channel:'
const SCOPE_PREFIX_DIRECT = 'direct:'

/** Minimal warning logger accepted by `LuckyGeminiPersonaBridge.resolve`. */
export interface PersonaWarningLogger {
  warn(message: string): void
}

/** Scope & chat context submitted when resolving a LuckyGemini persona. */
export interface PersonaResolveRequest {
  targetType: 'group' | 'private'
  groupId: string
  groupName: string
  userId: string
  userName: string
  scanMessages?: string[]
}

interface EffectiveProfileState {
  persona: LuckyGeminiPersonaConfig
  style: LuckyGeminiStyleConfig
}

class MtimeJsonFileCache<T> {
  private cached: { filePath: string; mtimeMs: number; value: T | null } | null = null

  clear(): void {
    this.cached = null
  }

  async load(filePath: string | null, parse: (parsedJson: unknown) => T | null): Promise<T | null> {
    if (!filePath) return null
    try {
      const fileStat = await stat(filePath)
      if (
        this.cached &&
        this.cached.filePath === filePath &&
        this.cached.mtimeMs === fileStat.mtimeMs
      ) {
        return this.cached.value
      }
      const rawJson = await readFile(filePath, 'utf8')
      const value = parse(JSON.parse(rawJson))
      this.cached = { filePath, mtimeMs: fileStat.mtimeMs, value }
      return value
    } catch {
      return null
    }
  }
}

function createCustomPersonaStatus(mode: AiPersonaSourceMode): AiPersonaSyncStatus {
  return {
    mode,
    activeSource: 'custom',
    personaName: null,
    styleName: null,
  }
}

function normalizeScopeId(
  targetType: 'group' | 'private',
  groupId: string,
  userId: string,
): string | undefined {
  if (groupId) {
    return groupId.startsWith(SCOPE_PREFIX_GROUP) || groupId.startsWith(SCOPE_PREFIX_CHANNEL)
      ? groupId
      : `${SCOPE_PREFIX_GROUP}${groupId}`
  }
  if (targetType === 'private' && userId) {
    return userId.startsWith(SCOPE_PREFIX_DIRECT) ? userId : `${SCOPE_PREFIX_DIRECT}${userId}`
  }
  return undefined
}

function applyPersonaPresetToProfile(
  profile: EffectiveProfileState,
  presetId: string | undefined,
  filePresets: Map<string, LuckyGeminiPersonaPreset>,
): void {
  if (!presetId || presetId === CUSTOM_PRESET_ID) return
  const preset = filePresets.get(presetId) ?? BUILTIN_LG_PERSONA_PRESETS[presetId]
  if (!preset) return
  profile.persona = mergeDefined(profile.persona, preset.persona)
  if (preset.style) {
    profile.style = mergeStylePatch(profile.style, preset.style)
  }
}

function applyStylePresetToProfile(
  profile: EffectiveProfileState,
  stylePresetId: string | undefined,
): void {
  if (!stylePresetId || stylePresetId === CUSTOM_PRESET_ID) return
  const preset = BUILTIN_LG_STYLE_PRESETS[stylePresetId]
  if (preset) {
    profile.style = mergeStylePatch(profile.style, preset)
  }
}

/**
 * Resolves the active LuckyGemini persona/style/lorebook for AI roll narration,
 * preferring the live `ctx.ai.resolvePersonaContext` runtime hook with a lean
 * local disk-file fallback when LuckyGemini's runtime hook is unavailable.
 */
export class LuckyGeminiPersonaBridge {
  private sealdiceStorageDir: string | null = null
  private aiProvider: LLBotAiProvider | null = null

  private readonly pluginsJsonCache = new MtimeJsonFileCache<LuckyGeminiPluginRawConfig>()
  private readonly workspacesCache = new MtimeJsonFileCache<
    Record<string, LuckyGeminiWorkspaceOverride>
  >()
  private presetsCache: {
    dir: string
    loadedAt: number
    map: Map<string, LuckyGeminiPersonaPreset>
  } | null = null
  private lastResolvedStatus: AiPersonaSyncStatus = createCustomPersonaStatus('auto')

  /** Configure the SealDice plugin storage directory used to infer LuckyGemini disk paths. */
  configurePaths(options: { sealdiceStorageDir?: string | null }): void {
    if (options.sealdiceStorageDir !== undefined) {
      this.sealdiceStorageDir = options.sealdiceStorageDir
    }
    this.pluginsJsonCache.clear()
    this.workspacesCache.clear()
    this.presetsCache = null
  }

  /** Attach or detach the live LLBot `ctx.ai` provider for runtime persona resolution. */
  attachAiProvider(provider: LLBotAiProvider | null): void {
    this.aiProvider = provider
  }

  /** Return the last cached persona sync status without performing disk or runtime I/O. */
  getCachedStatus(config: AiNarrationConfig): AiPersonaSyncStatus {
    const mode = config.personaSource
    if (mode === 'custom') {
      return createCustomPersonaStatus(mode)
    }
    return {
      ...this.lastResolvedStatus,
      mode,
    }
  }

  /** Resolve and refresh the current persona sync status (for WebUI and `.aidice status`). */
  async resolveStatus(config: AiNarrationConfig): Promise<AiPersonaSyncStatus> {
    await this.resolve(
      {
        targetType: 'group',
        groupId: '',
        groupName: '',
        userId: '',
        userName: '',
      },
      config,
    )
    return { ...this.lastResolvedStatus }
  }

  /**
   * Resolve the effective LuckyGemini persona context for the given chat scope,
   * returning `null` when custom prompts should be used.
   */
  async resolve(
    request: PersonaResolveRequest,
    config: AiNarrationConfig,
    logger?: PersonaWarningLogger,
  ): Promise<ResolvedPersonaContext | null> {
    const mode = config.personaSource
    if (mode === 'custom') {
      this.lastResolvedStatus = createCustomPersonaStatus(mode)
      return null
    }

    const scopeId = normalizeScopeId(request.targetType, request.groupId, request.userId)
    const shouldIncludeExamples = config.syncLuckyGeminiExamples
    const shouldIncludeLorebook = config.syncLuckyGeminiLorebook

    const runtimePersona = await this.tryResolveRuntimePersona(
      request,
      scopeId,
      shouldIncludeExamples,
      shouldIncludeLorebook,
    )
    if (runtimePersona) {
      this.recordResolvedStatus(mode, runtimePersona)
      return runtimePersona
    }

    const diskPersona = await this.resolveFromDiskFiles(
      request,
      scopeId,
      shouldIncludeExamples,
      shouldIncludeLorebook,
    )
    if (diskPersona) {
      this.recordResolvedStatus(mode, diskPersona)
      return diskPersona
    }

    if (mode === 'lucky-gemini') {
      logger?.warn(
        'personaSource is set to "lucky-gemini" but neither ctx.ai.resolvePersonaContext nor LuckyGemini config files were found; falling back to custom prompt',
      )
    }
    this.lastResolvedStatus = createCustomPersonaStatus(mode)
    return null
  }

  private recordResolvedStatus(mode: AiPersonaSourceMode, resolved: ResolvedPersonaContext): void {
    this.lastResolvedStatus = {
      mode,
      activeSource: resolved.source,
      personaName: resolved.personaName,
      styleName: resolved.styleName ?? null,
    }
  }

  private async tryResolveRuntimePersona(
    request: PersonaResolveRequest,
    scopeId: string | undefined,
    shouldIncludeExamples: boolean,
    shouldIncludeLorebook: boolean,
  ): Promise<ResolvedPersonaContext | null> {
    if (!this.aiProvider || typeof this.aiProvider.resolvePersonaContext !== 'function') {
      return null
    }
    try {
      const runtimePersona = await this.aiProvider.resolvePersonaContext({
        scopeId,
        groupId: request.groupId,
        groupName: request.groupName,
        userId: request.userId,
        userName: request.userName,
        scanMessages: request.scanMessages,
        shouldIncludeExamples,
        shouldIncludeLorebook,
      })
      if (!runtimePersona?.systemPrompt?.trim()) return null
      return {
        source: 'lucky-gemini-runtime',
        personaName: runtimePersona.personaName,
        ...(runtimePersona.styleName ? { styleName: runtimePersona.styleName } : {}),
        systemPrompt: runtimePersona.systemPrompt,
        ...(runtimePersona.postHistoryInstructions
          ? { postHistoryInstructions: runtimePersona.postHistoryInstructions }
          : {}),
        ...(runtimePersona.multiBubbleDelimiter
          ? { multiBubbleDelimiter: runtimePersona.multiBubbleDelimiter }
          : {}),
        ...(runtimePersona.hasGroupOverride !== undefined
          ? { hasGroupOverride: runtimePersona.hasGroupOverride }
          : {}),
      }
    } catch {
      return null
    }
  }

  private async resolveFromDiskFiles(
    request: PersonaResolveRequest,
    scopeId: string | undefined,
    shouldIncludeExamples: boolean,
    shouldIncludeLorebook: boolean,
  ): Promise<ResolvedPersonaContext | null> {
    const lgConfig = await this.loadLuckyGeminiConfig()
    if (!lgConfig) return null

    const lgDataDir = this.getLuckyGeminiDataDir()
    const presetsDir =
      lgConfig.persona?.presetsDir?.trim() || (lgDataDir ? path.join(lgDataDir, LG_PERSONAS_SUBDIR) : '')
    const filePresets = presetsDir
      ? await this.loadPresetsFromDir(presetsDir)
      : new Map<string, LuckyGeminiPersonaPreset>()
    const persistedWorkspaces = await this.loadPersistedWorkspaces()

    const effectiveProfile: EffectiveProfileState = {
      persona: clonePersonaConfig(DEFAULT_LG_PERSONA),
      style: cloneStyleConfig(DEFAULT_LG_STYLE),
    }

    this.applyGlobalProfileLayer(effectiveProfile, lgConfig, filePresets)
    const hasGroupOverride = this.applyWorkspaceOverrides(
      effectiveProfile,
      scopeId,
      lgConfig,
      persistedWorkspaces,
      filePresets,
    )

    const lorebookText = shouldIncludeLorebook
      ? scanInlineLorebook(lgConfig.lorebook, request.scanMessages ?? [])
      : ''

    const personaName = effectiveProfile.persona.name.trim() || DEFAULT_LG_PERSONA.name
    const macroContext: PersonaMacroContext = {
      charName: personaName,
      userName: request.userName || undefined,
      groupName: request.groupName || undefined,
    }

    const systemPrompt = compileLuckyGeminiPrompt(
      effectiveProfile.persona,
      effectiveProfile.style,
      macroContext,
      { shouldIncludeExamples, lorebookText },
    )
    const postHistoryInstructions = effectiveProfile.persona.postHistoryInstructions.trim()
      ? expandLuckyGeminiMacros(effectiveProfile.persona.postHistoryInstructions.trim(), macroContext)
      : undefined

    return {
      source: 'lucky-gemini-files',
      personaName,
      ...(effectiveProfile.style.name ? { styleName: effectiveProfile.style.name } : {}),
      systemPrompt,
      ...(postHistoryInstructions ? { postHistoryInstructions } : {}),
      ...(effectiveProfile.style.multiBubbleDelimiter
        ? { multiBubbleDelimiter: effectiveProfile.style.multiBubbleDelimiter }
        : {}),
      hasGroupOverride,
    }
  }

  private applyGlobalProfileLayer(
    profile: EffectiveProfileState,
    lgConfig: LuckyGeminiPluginRawConfig,
    filePresets: Map<string, LuckyGeminiPersonaPreset>,
  ): void {
    applyPersonaPresetToProfile(profile, lgConfig.persona?.preset, filePresets)
    applyStylePresetToProfile(profile, lgConfig.style?.preset)
    if (lgConfig.persona) {
      const { preset: _preset, presetsDir: _presetsDir, ...personaFields } = lgConfig.persona
      profile.persona = mergeDefined(profile.persona, personaFields)
    }
    if (lgConfig.style) {
      const { preset: _stylePreset, ...styleFields } = lgConfig.style
      profile.style = mergeStylePatch(profile.style, styleFields)
    }
  }

  private applyWorkspaceOverrides(
    profile: EffectiveProfileState,
    scopeId: string | undefined,
    lgConfig: LuckyGeminiPluginRawConfig,
    persistedWorkspaces: Record<string, LuckyGeminiWorkspaceOverride> | null,
    filePresets: Map<string, LuckyGeminiPersonaPreset>,
  ): boolean {
    if (!scopeId) return false
    let hasGroupOverride = false

    const configGroupEntry = lgConfig.workspaces?.groups?.find((entry) => {
      if (!entry?.groupId || entry.enabled === false) return false
      const normalizedEntryScope = normalizeScopeId('group', String(entry.groupId), '')
      return normalizedEntryScope === scopeId || String(entry.groupId).trim() === scopeId
    })
    if (configGroupEntry) {
      if (configGroupEntry.personaPreset && configGroupEntry.personaPreset !== INHERIT_PRESET_ID) {
        applyPersonaPresetToProfile(profile, configGroupEntry.personaPreset, filePresets)
        hasGroupOverride = true
      }
      if (configGroupEntry.stylePreset && configGroupEntry.stylePreset !== INHERIT_PRESET_ID) {
        applyStylePresetToProfile(profile, configGroupEntry.stylePreset)
        hasGroupOverride = true
      }
    }

    const workspaceOverride = persistedWorkspaces?.[scopeId]
    if (!workspaceOverride) return hasGroupOverride

    if (workspaceOverride.presetId) {
      applyPersonaPresetToProfile(profile, workspaceOverride.presetId, filePresets)
      hasGroupOverride = true
    }
    if (workspaceOverride.stylePresetId) {
      applyStylePresetToProfile(profile, workspaceOverride.stylePresetId)
      hasGroupOverride = true
    }
    if (workspaceOverride.persona) {
      profile.persona = mergeDefined(profile.persona, workspaceOverride.persona)
      hasGroupOverride = true
    }
    if (workspaceOverride.style) {
      profile.style = mergeStylePatch(profile.style, workspaceOverride.style)
      hasGroupOverride = true
    }
    return hasGroupOverride
  }

  private getPluginsJsonPath(): string | null {
    if (!this.sealdiceStorageDir) return null
    // <instanceDir>/plugin-data/luckylillia-plugin-sealdice/shared -> <instanceDir>/plugins.json
    return path.resolve(this.sealdiceStorageDir, '..', '..', '..', PLUGINS_JSON_FILENAME)
  }

  private getLuckyGeminiDataDir(): string | null {
    if (!this.sealdiceStorageDir) return null
    return path.resolve(
      this.sealdiceStorageDir,
      '..',
      '..',
      LUCKY_GEMINI_PLUGIN_NAME,
      SHARED_STORAGE_SUBDIR,
    )
  }

  private loadLuckyGeminiConfig(): Promise<LuckyGeminiPluginRawConfig | null> {
    return this.pluginsJsonCache.load(this.getPluginsJsonPath(), (parsedJson) => {
      const pluginsFile = parsedJson as {
        entries?: Array<{
          name?: string
          disabled?: boolean
          config?: LuckyGeminiPluginRawConfig
        }>
      }
      const entry = pluginsFile?.entries?.find(
        (item) => item?.name === LUCKY_GEMINI_PLUGIN_NAME && !item.disabled,
      )
      return entry ? (entry.config ?? {}) : null
    })
  }

  private loadPersistedWorkspaces(): Promise<Record<string, LuckyGeminiWorkspaceOverride> | null> {
    const dataDir = this.getLuckyGeminiDataDir()
    const filePath = dataDir
      ? path.join(dataDir, LG_WORKSPACES_SUBDIR, LG_WORKSPACES_FILENAME)
      : null
    return this.workspacesCache.load(filePath, (parsedJson) => {
      const workspacesFile = parsedJson as {
        groups?: Record<string, LuckyGeminiWorkspaceOverride>
      }
      return workspacesFile?.groups && typeof workspacesFile.groups === 'object'
        ? workspacesFile.groups
        : null
    })
  }

  private async loadPresetsFromDir(dir: string): Promise<Map<string, LuckyGeminiPersonaPreset>> {
    const nowMs = Date.now()
    if (
      this.presetsCache &&
      this.presetsCache.dir === dir &&
      nowMs - this.presetsCache.loadedAt < PRESETS_CACHE_TTL_MS
    ) {
      return this.presetsCache.map
    }

    const loaded = await loadJsonFilesFromDir(dir, (parsedJson, fallbackId) =>
      normalizeLuckyGeminiPreset(parsedJson, fallbackId),
    )
    const presetsById = new Map<string, LuckyGeminiPersonaPreset>()
    for (const preset of loaded) {
      presetsById.set(preset.id, preset)
    }

    this.presetsCache = { dir, loadedAt: nowMs, map: presetsById }
    return presetsById
  }
}
