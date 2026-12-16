/**
 * Insertion-ordered map with per-entry TTL expiration and bounded capacity eviction.
 */
export class BoundedTtlMap<K, V> {
  private readonly entries = new Map<K, { value: V; expiresAt: number }>()

  constructor(
    private ttlMs: number,
    private readonly maxSize: number,
  ) {}

  /** Updates the TTL applied to newly inserted entries. */
  setTtlMs(nextTtlMs: number): void {
    this.ttlMs = nextTtlMs
  }

  /** Stores `value` under `key`, pruning expired entries and evicting the oldest if at capacity. */
  set(key: K, value: V, nowMs = Date.now()): void {
    this.prune(nowMs)
    if (this.entries.has(key)) {
      this.entries.delete(key)
    } else if (this.entries.size >= this.maxSize) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey)
      }
    }
    this.entries.set(key, { value, expiresAt: nowMs + this.ttlMs })
  }

  /** Returns the stored value if present and unexpired, evicting it automatically if expired. */
  get(key: K, nowMs = Date.now()): V | undefined {
    const record = this.entries.get(key)
    if (!record) return undefined
    if (nowMs > record.expiresAt) {
      this.entries.delete(key)
      return undefined
    }
    return record.value
  }

  /** Removes and returns the stored value if present and unexpired. */
  consume(key: K, nowMs = Date.now()): V | undefined {
    const value = this.get(key, nowMs)
    if (value !== undefined) {
      this.entries.delete(key)
    }
    return value
  }

  /** Deletes all expired entries. */
  prune(nowMs = Date.now()): void {
    for (const [key, record] of this.entries.entries()) {
      if (nowMs > record.expiresAt) {
        this.entries.delete(key)
      }
    }
  }

  /** Clears all entries. */
  clear(): void {
    this.entries.clear()
  }
}
