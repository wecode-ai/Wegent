import { BTreeEx } from 'sorted-btree/extended/index.js'

// Renderer-only immutable views. Keep the original dense array and one persistent
// set of replacements, never a chain of snapshots retaining intermediate states.
interface Snapshot<T> {
  base: T[]
  edits: BTreeEx<number, T>
}

const snapshots = new WeakMap<object, Snapshot<unknown>>()

export function replacePinRow<T extends object>(rows: T[], index: number, value: T): T[] {
  if (rows[index] === value) return rows
  const snapshot = snapshots.get(rows) as Snapshot<T> | undefined
  const base = snapshot?.base ?? rows
  const edits = snapshot?.edits.clone() ?? new BTreeEx<number, T>()
  if (value === base[index]) edits.delete(index)
  else edits.set(index, value)
  if (!edits.size) return base

  // Use a separate array target so even frozen inputs remain valid snapshots.
  const target: T[] = []
  const result: T[] = new Proxy(target, {
    get(_, key, receiver) {
      if (key === 'forEach') {
        return (visit: (row: T, index: number, rows: T[]) => void, context?: unknown) => {
          const changes = edits.entries()
          let next = changes.next()
          base.forEach((row, i) => {
            if (!next.done && next.value[0] === i) {
              row = next.value[1]
              next = changes.next()
            }
            visit.call(context, row, i, result)
          })
        }
      }
      if (typeof key === 'string' && String(Number(key)) === key) {
        const edit = edits.get(Number(key))
        if (edit !== undefined) return edit
      }
      return Reflect.get(base, key, receiver)
    },
    has: (_, key) => Reflect.has(base, key),
    ownKeys: () => Reflect.ownKeys(base),
    getOwnPropertyDescriptor(_, key) {
      if (key === 'length')
        return { ...Reflect.getOwnPropertyDescriptor(target, key), value: base.length }
      if (!Object.hasOwn(base, key)) return undefined
      return {
        configurable: true,
        enumerable: true,
        writable: false,
        value: Reflect.get(result, key),
      }
    },
    set: () => false,
    deleteProperty: () => false,
    defineProperty: () => false,
    preventExtensions: () => false,
    setPrototypeOf: () => false,
  })
  snapshots.set(result, { base, edits } as Snapshot<unknown>)
  return result
}
