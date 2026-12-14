import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AiNarrationConfig } from '../config.js'
import type { AiNarrationMode, GroupAiNarrationOverride } from '../types.js'

const STATE_FILENAME = 'ai-narration-state.json'
const STATE_SCHEMA_VERSION = 1

interface PersistedStateFile {
  version: typeof STATE_SCHEMA_VERSION
  groups: Record<string, GroupAiNarrationOverride>
}

export interface EffectiveNarrationPolicy {
  isEnabled: boolean
  mode: AiNarrationMode
  stylePrompt?: string
  reason?: string
}

/**
 * Persists per-group AI narration overrides (`isEnabled`, `mode`, `stylePrompt`)
 * and resolves the effective policy for group and private targets.
 */
export class AiNarrationStateStore {
  private readonly groups = new Map<string, GroupAiNarrationOverride>()
  private filePath: string | null = null
  private saveChain: Promise<void> = Promise.resolve()

  /**
   * Load persisted overrides from `<storageDir>/ai-narration-state.json`, transparently
   * migrating legacy `enabled` keys to `isEnabled`.
   */
  async init(storageDir: string | null): Promise<void> {
    if (!storageDir) return
    this.filePath = path.join(storageDir, STATE_FILENAME)
    try {
      const rawJson = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(rawJson) as { groups?: Record<string, Record<string, unknown>> }
      if (!parsed || typeof parsed.groups !== 'object' || !parsed.groups) return

      this.groups.clear()
      for (const [groupId, rawEntry] of Object.entries(parsed.groups)) {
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
    } catch {
      // Missing or invalid state file: start with an empty store.
    }
  }

  /** Retrieve a shallow clone of a group's persisted override, if any. */
  getGroupOverride(groupId: string): GroupAiNarrationOverride | undefined {
    const entry = this.groups.get(groupId)
    return entry ? { ...entry } : undefined
  }

  /** Retrieve shallow clones of all persisted per-group overrides. */
  getAllOverrides(): Record<string, GroupAiNarrationOverride> {
    const overrides: Record<string, GroupAiNarrationOverride> = {}
    for (const [groupId, entry] of this.groups.entries()) {
      overrides[groupId] = { ...entry }
    }
    return overrides
  }

  /**
   * Merge a partial override for `groupId` and persist. Deletes the record and returns
   * `undefined` when all override fields are cleared.
   */
  async setGroupOverride(
    groupId: string,
    patch: Partial<Omit<GroupAiNarrationOverride, 'updatedAt'>>,
  ): Promise<GroupAiNarrationOverride | undefined> {
    const current = this.groups.get(groupId) ?? { updatedAt: Date.now() }
    const next: GroupAiNarrationOverride = {
      ...current,
      updatedAt: Date.now(),
    }

    if ('isEnabled' in patch) {
      if (patch.isEnabled === undefined) delete next.isEnabled
      else next.isEnabled = patch.isEnabled
    }
    if ('mode' in patch) {
      if (patch.mode === undefined) delete next.mode
      else next.mode = patch.mode
    }
    if ('stylePrompt' in patch) {
      const trimmed = patch.stylePrompt?.trim()
      if (!trimmed) delete next.stylePrompt
      else next.stylePrompt = trimmed
    }

    const isEmptyOverride =
      next.isEnabled === undefined && next.mode === undefined && next.stylePrompt === undefined
    if (isEmptyOverride) {
      this.groups.delete(groupId)
      await this.persist()
      return undefined
    }

    this.groups.set(groupId, next)
    await this.persist()
    return { ...next }
  }

  /** Remove all overrides for `groupId` and persist the updated store. */
  async resetGroupOverride(groupId: string): Promise<void> {
    this.groups.delete(groupId)
    await this.persist()
  }

  /** Resolve the effective narration enablement, mode, and optional group style prompt. */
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
    if (!targetPath) return

    const snapshot: PersistedStateFile = {
      version: STATE_SCHEMA_VERSION,
      groups: this.getAllOverrides(),
    }

    this.saveChain = this.saveChain
      .catch(() => {})
      .then(async () => {
        await mkdir(path.dirname(targetPath), { recursive: true })
        await writeFile(targetPath, JSON.stringify(snapshot, null, 2), 'utf8')
      })

    await this.saveChain
  }
}
