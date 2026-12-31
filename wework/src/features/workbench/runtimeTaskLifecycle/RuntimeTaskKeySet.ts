import { RuntimeTaskSnapshotIndex } from './RuntimeTaskSnapshotIndex'

/** A read-only set view whose earlier versions remain valid after a point update. */
export class RuntimeTaskKeySet implements ReadonlySet<string> {
  readonly #keys: RuntimeTaskSnapshotIndex<string>

  constructor(keys = new RuntimeTaskSnapshotIndex<string>()) {
    this.#keys = keys
  }

  get size(): number {
    return this.#keys.size
  }

  has(key: string): boolean {
    return this.#keys.has(key)
  }

  withMembership(key: string, order: number | undefined): RuntimeTaskKeySet {
    const next = order === undefined ? this.#keys.remove(key) : this.#keys.set(key, key, order)
    return next === this.#keys ? this : new RuntimeTaskKeySet(next)
  }

  withKeys(keys: readonly string[], present = true): RuntimeTaskKeySet {
    let next = this.#keys
    for (const key of keys) next = present ? next.set(key, key) : next.remove(key)
    return next === this.#keys ? this : new RuntimeTaskKeySet(next)
  }

  *values(): SetIterator<string> {
    yield* this.#keys.values()
    return undefined
  }

  keys(): SetIterator<string> {
    return this.values()
  }

  *entries(): SetIterator<[string, string]> {
    for (const key of this.#keys.values()) yield [key, key]
    return undefined
  }

  [Symbol.iterator](): SetIterator<string> {
    return this.values()
  }

  forEach(
    callback: (value: string, key: string, set: ReadonlySet<string>) => void,
    thisArg?: unknown
  ): void {
    for (const key of this.#keys.values()) callback.call(thisArg, key, key, this)
  }
}
