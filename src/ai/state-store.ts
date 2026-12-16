import path from 'node:path'
import type { AiNarrationConfig } from '../config.js'
import type { AiNarrationMode, GroupAiNarrationOverride } from '../types.js'
import { atomicWriteFile, readJsonFileSafely } from '../utils/fs.js'

const STATE_FILENAME = 'ai-narration-state.json'
const STATE_SCHEMA_VERSION = 1

interface PersistedStateFile {
  version: typeof STATE_SCHEMA_VERSION
  groups: Record<string, GroupAiNarrationOverride>
}

/** Resolved effective narration policy for a single group or private chat scope. */
export interface EffectiveNarrationPolicy {
  isEnabled: boolean
  mode: AiNarrationMode
  stylePrompt?: string
  reason?: string
}

/**
 * Persists per-group AI narration overrides (`isEnabled`, `mode`, `stylePrompt`)
 * with atomic writes, corrupt-file backup protection, and policy resolution.
 */
export class AiNarrationStateStore {
  private readonly groups = new Map<string, GroupAiNarrationOverride>()
  private filePath: string | null = null
  private isReadOnly = false
  private saveChain: Promise<void> = Promise.resolve()

  /** Whether the store entered read-only protection because the on-disk file was unreadable or corrupt. */
  get isReadOnlyMode(): boolean {
    return this.isReadOnly
  }

  /**
   * Loads persisted overrides from `<storageDir>/ai-narration-state.json`, transparently
   * migrating legacy `enabled` keys to `isEnabled` and protecting corrupted files from overwrite.
   */
  async init(storageDir: string | null): Promise<void> {
    if (!storageDir) return
    this.filePath = path.join(storageDir, STATE_FILENAME)
    this.isReadOnly = false

    const readResult = await readJsonFileSafely<{
      groups?: Record<string, Record<string, unknown>>
    }>(this.filePath, 'state-store')

    if (readResult.status === 'missing') {
      return
    }
    if (readResult.status !== 'ok') {
      this.isReadOnly = true
      return
    }

    const persistedData = readResult.data
    if (
      !persistedData?.groups ||
      typeof persistedData.groups !== 'object' ||
      Array.isArray(persistedData.groups)
    ) {
      return
    }

    this.groups.clear()
    for (const [groupId, rawEntry] of Object.entries(persistedData.groups)) {
      if (!rawEntry || typeof rawEntry !== 'object') continue
      const entry: GroupAiNarrationOverride = {
        updatedAt: typeof rawEntry.updatedAt === 'number' ? rawEntry.updatedAt : Date.now(),
      }
      // Transparent read-time migration from legacy `enabled` to standardized `isEnabled`.
      const isEnabled =
        typeof rawEntry.isEnabled === 'boolean'
          ? rawEntry.isEnabled
          : typeof rawEntry.enabled === 'boolean'
            ? rawEntry.enabled
            : undefined
      if (isEnabled !== undefined) entry.isEnabled = isEnabled
      if (rawEntry.mode === 'append' || rawEntry.mode === 'rewrite') entry.mode = rawEntry.mode
      if (typeof rawEntry.stylePrompt === 'string' && rawEntry.stylePrompt.trim()) {
        entry.stylePrompt = rawEntry.stylePrompt.trim()
      }
      this.groups.set(groupId, entry)
    }
  }

  /** Retrieves a shallow clone of a group's persisted override, if any. */
  getGroupOverride(groupId: string): GroupAiNarrationOverride | undefined {
    const entry = this.groups.get(groupId)
    return entry ? { ...entry } : undefined
  }

  /** Retrieves shallow clones of all persisted per-group overrides. */
  getAllOverrides(): Record<string, GroupAiNarrationOverride> {
    const overrides: Record<string, GroupAiNarrationOverride> = {}
    for (const [groupId, entry] of this.groups.entries()) {
      overrides[groupId] = { ...entry }
    }
    return overrides
  }

  /**
   * Merges a partial override for `groupId` and persists atomically.
   * Deletes the record and returns `undefined` when all override fields are cleared.
   */
  async setGroupOverride(
    groupId: string,
    patch: Partial<Omit<GroupAiNarrationOverride, 'updatedAt'>>,
  ): Promise<GroupAiNarrationOverride | undefined> {
    const current = this.groups.get(groupId) ?? { updatedAt: Date.now() }
    const nextOverride: GroupAiNarrationOverride = {
      ...current,
      updatedAt: Date.now(),
    }

    if ('isEnabled' in patch) {
      if (patch.isEnabled === undefined) delete nextOverride.isEnabled
      else nextOverride.isEnabled = patch.isEnabled
    }
    if ('mode' in patch) {
      if (patch.mode === undefined) delete nextOverride.mode
      else nextOverride.mode = patch.mode
    }
    if ('stylePrompt' in patch) {
      const trimmed = patch.stylePrompt?.trim()
      if (!trimmed) delete nextOverride.stylePrompt
      else nextOverride.stylePrompt = trimmed
    }

    const isEmptyOverride =
      nextOverride.isEnabled === undefined &&
      nextOverride.mode === undefined &&
      nextOverride.stylePrompt === undefined
    if (isEmptyOverride) {
      this.groups.delete(groupId)
      await this.persist()
      return undefined
    }

    this.groups.set(groupId, nextOverride)
    await this.persist()
    return { ...nextOverride }
  }

  /** Removes all overrides for `groupId` and persists the updated store. */
  async resetGroupOverride(groupId: string): Promise<void> {
    this.groups.delete(groupId)
    await this.persist()
  }

  /** Resolves the effective narration enablement, mode, and optional group style prompt. */
  resolvePolicy(
    targetType: 'group' | 'private',
    groupId: string,
    config: AiNarrationConfig,
  ): EffectiveNarrationPolicy {
    if (groupId && config.blockedGroups.includes(groupId)) {
      return { isEnabled: false, mode: config.mode, reason: 'group-blocked' }
    }

    const override = groupId ? this.groups.get(groupId) : undefined
    const mode = override?.mode ?? config.mode
    const stylePrompt = override?.stylePrompt

    if (targetType === 'private' && !config.includePrivateChat) {
      return { isEnabled: false, mode, reason: 'private-disabled' }
    }

    // Explicit per-group `.aidice on/off` takes precedence even when global default is off.
    if (override?.isEnabled !== undefined) {
      return {
        isEnabled: override.isEnabled,
        mode,
        ...(stylePrompt ? { stylePrompt } : {}),
        ...(override.isEnabled ? {} : { reason: 'group-disabled' }),
      }
    }

    if (!config.enabled) {
      return { isEnabled: false, mode, reason: 'global-disabled' }
    }

    if (
      targetType === 'group' &&
      config.allowedGroups.length > 0 &&
      !config.allowedGroups.includes(groupId)
    ) {
      return { isEnabled: false, mode, reason: 'not-in-allowlist' }
    }

    return {
      isEnabled: true,
      mode,
      ...(stylePrompt ? { stylePrompt } : {}),
    }
  }

  private async persist(): Promise<void> {
    const targetPath = this.filePath
    if (!targetPath || this.isReadOnly) return

    const snapshot: PersistedStateFile = {
      version: STATE_SCHEMA_VERSION,
      groups: this.getAllOverrides(),
    }

    this.saveChain = this.saveChain
      .catch(() => {})
      .then(async () => {
        await atomicWriteFile(targetPath, JSON.stringify(snapshot, null, 2))
      })

    await this.saveChain
  }
}
