import { randomBytes } from 'node:crypto'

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

  constructor(ttlSec = 600, maxSize = 2000) {
    this.ttlMs = Math.max(1_000, ttlSec * 1_000)
    this.maxSize = maxSize
  }

  save(botSid: string, channelId: string, referrer: unknown): string | undefined {
    if (referrer === undefined || referrer === null) return undefined
    this.prune()

    const key = `ref_${randomBytes(8).toString('hex')}`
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

  prune(): void {
    const now = Date.now()
    for (const [key, record] of this.entries.entries()) {
      if (now > record.expiresAt) {
        this.entries.delete(key)
      }
    }
  }

  clear(): void {
    this.entries.clear()
  }

  get size(): number {
    return this.entries.size
  }
}
