import diffAgainst from 'sorted-btree/extended/diffAgainst'
import { EmptyBTree } from 'sorted-btree'
import type BTree from 'sorted-btree'

/** Point lookups and insertion-order iteration over a copy-on-write snapshot. */
export class RuntimeTaskSnapshotIndex<Value> implements Iterable<[string, Value]> {
  readonly #byKey: BTree<string, { order: number; value: Value }>
  readonly #byOrder: BTree<number, [string, Value]>

  constructor(
    byKey: BTree<string, { order: number; value: Value }> = EmptyBTree.clone(),
    byOrder: BTree<number, [string, Value]> = EmptyBTree.clone()
  ) {
    this.#byKey = byKey
    this.#byOrder = byOrder
  }

  get size(): number {
    return this.#byKey.size
  }

  get(key: string): Value | undefined {
    return this.#byKey.get(key)?.value
  }

  has(key: string): boolean {
    return this.#byKey.has(key)
  }

  set(
    key: string,
    value: Value,
    order = this.#byKey.get(key)?.order ?? (this.#byOrder.maxKey() ?? -1) + 1
  ): RuntimeTaskSnapshotIndex<Value> {
    const previous = this.#byKey.get(key)
    if (previous?.order === order && previous.value === value) return this
    const byKey = this.#byKey.clone()
    const byOrder = this.#byOrder.clone()
    if (previous && previous.order !== order) byOrder.delete(previous.order)
    byKey.set(key, { order, value })
    byOrder.set(order, [key, value])
    return new RuntimeTaskSnapshotIndex(byKey, byOrder)
  }

  remove(key: string): RuntimeTaskSnapshotIndex<Value> {
    const previous = this.#byKey.get(key)
    if (!previous) return this
    const byKey = this.#byKey.clone()
    const byOrder = this.#byOrder.clone()
    byKey.delete(key)
    byOrder.delete(previous.order)
    return new RuntimeTaskSnapshotIndex(byKey, byOrder)
  }

  visitChanges(
    previous: RuntimeTaskSnapshotIndex<Value>,
    visit: (key: string) => void,
    includeUpdates = true
  ): void {
    if (this !== previous)
      diffAgainst(previous.#byKey, this.#byKey, visit, visit, includeUpdates ? visit : undefined)
  }

  recentKeys(limit: number): string[] {
    const keys: string[] = []
    const entries = this.#byOrder.entriesReversed()
    while (keys.length < limit) {
      const next = entries.next()
      if (next.done) break
      keys.push(next.value[1][0])
    }
    return keys.reverse()
  }

  *entries(): IterableIterator<[string, Value]> {
    for (const [key, value] of this.#byOrder.values()) yield [key, value]
  }

  *keys(): IterableIterator<string> {
    for (const [key] of this.#byOrder.values()) yield key
  }

  *values(): IterableIterator<Value> {
    for (const [, value] of this.#byOrder.values()) yield value
  }

  [Symbol.iterator](): IterableIterator<[string, Value]> {
    return this.entries()
  }

  forEach(callback: (value: Value, key: string) => void): void {
    for (const [key, value] of this.#byOrder.values()) callback(value, key)
  }
}
