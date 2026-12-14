import { randomBytes } from 'node:crypto'

const DEFAULT_TTL_SEC = 600
const DEFAULT_MAX_SIZE = 2000
const MIN_TTL_MS = 1_000
const MS_PER_SECOND = 1_000
const KEY_RANDOM_BYTES = 8
const KEY_PREFIX = 'ref_'

export interface ReferrerRecord {
  botSid: string
  channelId: string
  referrer: unknown
  expiresAt: number
}

/**
 * Short-lived mapping from opaque string keys sent to SealDice back to LuckyLilliaBot's
 * event `referrer` objects (essential for QQ official bot passive reply quotas).
 */
export class ReferrerStore {
  private readonly entries = new Map<string, ReferrerRecord>()
  private readonly maxSize: number
  private readonly ttlMs: number

  constructor(ttlSec = DEFAULT_TTL_SEC, maxSize = DEFAULT_MAX_SIZE) {
    this.ttlMs = Math.max(MIN_TTL_MS, ttlSec * MS_PER_SECOND)
    this.maxSize = maxSize
  }

  /** Store a platform referrer object and return its opaque lookup key. */
  save(botSid: string, channelId: string, referrer: unknown): string | undefined {
    if (referrer === undefined || referrer === null) return undefined
    this.prune()

    const key = `${KEY_PREFIX}${randomBytes(KEY_RANDOM_BYTES).toString('hex')}`
    this.entries.set(key, {
      botSid,
      channelId,
      referrer,
      expiresAt: Date.now() + this.ttlMs,
    })

    if (this.entries.size > this.maxSize) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey) this.entries.delete(oldestKey)
    }

    return key
  }

  /** Retrieve a previously stored referrer object if unexpired and owned by `botSid`. */
  get(key: string | undefined, botSid?: string): unknown {
    if (!key) return undefined
    const record = this.entries.get(key)
    if (!record) return undefined
    if (Date.now() > record.expiresAt) {
      this.entries.delete(key)
      return undefined
    }
    if (botSid && record.botSid !== botSid) return undefined
    return record.referrer
  }

  /** Remove all expired referrer entries. */
  prune(): void {
    const nowMs = Date.now()
    for (const [key, record] of this.entries.entries()) {
      if (nowMs > record.expiresAt) {
        this.entries.delete(key)
      }
    }
  }

  /** Drop all cached referrer entries. */
  clear(): void {
    this.entries.clear()
  }
}
