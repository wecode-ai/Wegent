export function serializeTaskKeys(keys: ReadonlySet<string>): string {
  return JSON.stringify([...keys].slice(-200))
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

export class PersistedTaskKeys {
  private readonly storageKey: string
  private readonly failureMessage: string
  private readonly keys: Set<string>
  private serialized: string
  private dirty = false

  constructor(storageKey: string, failureMessage: string) {
    this.storageKey = storageKey
    this.failureMessage = failureMessage
    this.keys = readStoredTaskKeys(storageKey)
    this.serialized = serializeTaskKeys(this.keys)
  }

  [Symbol.iterator]() {
    return this.keys.values()
  }

  has(key: string): boolean {
    return this.keys.has(key)
  }

  add(key: string): void {
    if (this.keys.has(key)) return
    this.keys.add(key)
    this.dirty = true
  }

  delete(key: string): boolean {
    const removed = this.keys.delete(key)
    this.dirty ||= removed
    return removed
  }

  persist(): void {
    if (!this.dirty || typeof window === 'undefined') return
    const serialized = serializeTaskKeys(this.keys)
    try {
      if (serialized !== this.serialized) window.localStorage.setItem(this.storageKey, serialized)
      this.serialized = serialized
      this.dirty = false
    } catch (error) {
      console.warn(this.failureMessage, error)
    }
  }
}
