import { RuntimeTaskSnapshotIndex } from './RuntimeTaskSnapshotIndex'

const MAX_STORED_TASK_KEYS = 200

export function serializeTaskKeys(keys: Iterable<string>): string {
  return JSON.stringify([...keys].slice(-MAX_STORED_TASK_KEYS))
}

export function readStoredTaskKeys(storageKey: string): Set<string> {
  if (typeof window === 'undefined') return new Set()
  try {
    const value = JSON.parse(window.localStorage.getItem(storageKey) ?? '[]')
    return new Set(Array.isArray(value) ? value.filter(item => typeof item === 'string') : [])
  } catch {
    return new Set()
  }
}

/** Keep the v2 storage format while reading only its bounded tail on writes. */
export class StoredRuntimeTaskKeys implements Iterable<string> {
  private index = new RuntimeTaskSnapshotIndex<string>()
  private nextOrder = 0
  private cachedSerialization: string | undefined

  constructor(keys: Iterable<string>) {
    for (const key of keys) this.add(key)
  }

  has(key: string): boolean {
    return this.index.has(key)
  }

  add(key: string): void {
    if (!this.has(key)) this.setOrder(key, this.nextOrder++)
  }

  delete(key: string): boolean {
    if (!this.has(key)) return false
    this.setOrder(key, undefined)
    return true
  }

  setOrder(key: string, order: number | undefined): void {
    const next = order === undefined ? this.index.remove(key) : this.index.set(key, key, order)
    if (next === this.index) return
    this.index = next
    this.cachedSerialization = undefined
  }

  serialize(): string {
    return (this.cachedSerialization ??= JSON.stringify(
      this.index.recentKeys(MAX_STORED_TASK_KEYS)
    ))
  }

  [Symbol.iterator](): IterableIterator<string> {
    return this.index.keys()
  }
}
