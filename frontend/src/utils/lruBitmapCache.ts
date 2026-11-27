export interface ClosableResource {
  close(): void
}

/**
 * Fixed-capacity LRU cache that explicitly calls .close() on evicted/replaced/cleared
 * ImageBitmap (or compatible closable) instances to prevent GPU/RAM leaks during layer scrubbing.
 */
export class LruBitmapCache<T extends ClosableResource = ImageBitmap> {
  private readonly maxEntries: number
  private readonly map = new Map<number, T>()

  constructor(maxEntries = 30) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error(`maxEntries must be a positive integer, received ${maxEntries}`)
    }
    this.maxEntries = maxEntries
  }

  get size(): number {
    return this.map.size
  }

  get capacity(): number {
    return this.maxEntries
  }

  has(key: number): boolean {
    return this.map.has(key)
  }

  get(key: number): T | undefined {
    const entry = this.map.get(key)
    if (entry === undefined) return undefined
    // Refresh recency
    this.map.delete(key)
    this.map.set(key, entry)
    return entry
  }

  set(key: number, value: T): void {
    const existing = this.map.get(key)
    if (existing !== undefined) {
      this.map.delete(key)
      if (existing !== value) {
        existing.close()
      }
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey !== undefined) {
        const oldest = this.map.get(oldestKey)
        this.map.delete(oldestKey)
        oldest?.close()
      }
    }
    this.map.set(key, value)
  }

  delete(key: number): boolean {
    const existing = this.map.get(key)
    if (existing === undefined) return false
    this.map.delete(key)
    existing.close()
    return true
  }

  clear(): void {
    for (const entry of this.map.values()) {
      entry.close()
    }
    this.map.clear()
  }

  keys(): number[] {
    return Array.from(this.map.keys())
  }
}
