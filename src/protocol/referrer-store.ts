import { randomBytes } from 'node:crypto'
import { MS_PER_SECOND } from '../utils/constants.js'
import { BoundedTtlMap } from '../utils/ttl-map.js'

const DEFAULT_TTL_SEC = 600
const DEFAULT_MAX_SIZE = 2000
const MIN_TTL_MS = 1_000
const KEY_RANDOM_BYTES = 8
const KEY_PREFIX = 'ref_'

/** Stored event referrer metadata associated with a single bot session. */
export interface ReferrerRecord {
  botSid: string
  referrer: unknown
}

/**
 * Short-lived mapping from opaque string keys sent to SealDice back to LuckyLilliaBot's
 * event `referrer` objects (essential for QQ official bot passive reply quotas).
 */
export class ReferrerStore {
  private readonly entries: BoundedTtlMap<string, ReferrerRecord>

  constructor(ttlSec = DEFAULT_TTL_SEC, maxSize = DEFAULT_MAX_SIZE) {
    this.entries = new BoundedTtlMap(Math.max(MIN_TTL_MS, ttlSec * MS_PER_SECOND), maxSize)
  }

  /** Update the TTL (in seconds) applied to newly stored referrer keys. */
  setTtlSec(ttlSec: number): void {
    this.entries.setTtlMs(Math.max(MIN_TTL_MS, ttlSec * MS_PER_SECOND))
  }

  /** Store a platform referrer object and return its opaque lookup key. */
  save(botSid: string, referrer: unknown): string | undefined {
    if (referrer === undefined || referrer === null) return undefined
    const key = `${KEY_PREFIX}${randomBytes(KEY_RANDOM_BYTES).toString('hex')}`
    this.entries.set(key, { botSid, referrer })
    return key
  }

  /** Retrieve a previously stored referrer object if unexpired and owned by `botSid`. */
  get(key: string | undefined, botSid?: string): unknown {
    if (!key) return undefined
    const record = this.entries.get(key)
    if (!record) return undefined
    if (botSid && record.botSid !== botSid) return undefined
    return record.referrer
  }

  /** Remove all expired referrer entries. */
  prune(): void {
    this.entries.prune()
  }

  /** Drop all cached referrer entries. */
  clear(): void {
    this.entries.clear()
  }
}
