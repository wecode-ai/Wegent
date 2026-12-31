import { BTreeEx } from 'sorted-btree/extended/index.js'

// These immutable views stay in the renderer. Keep a dense base and one
// persistent set of row replacements, never a chain of earlier snapshots.
interface Snapshot<T> {
  base: T[]
  edits: BTreeEx<number, T>
}

const snapshots = new WeakMap<object, Snapshot<unknown>>()

export function pinChanges<T>(rows: T[]) {
  return snapshots.get(rows) as Snapshot<T> | undefined
}

function rowIndex(key: PropertyKey, length: number) {
  if (typeof key !== 'string') return -1
  const index = Number(key)
  return Number.isInteger(index) && index >= 0 && index < length && String(index) === key
    ? index
    : -1
}

// A separate array target supports frozen inputs and unchanged array readers.
// Never expose the mutable base through a callback or a write to the view.
export function indexedRows<T>(
  length: number,
  read: (index: number) => T,
  source?: Snapshot<T>
): T[] {
  const target: T[] = []
  const result: T[] = new Proxy(target, {
    get(_, key, receiver) {
      if (key === 'length') return length
      if (!source && key === 'map')
        return <U>(visit: (value: T, index: number, rows: T[]) => U, context?: unknown) => {
          const values: U[] = []
          for (let index = 0; index < length; index++)
            values.push(visit.call(context, read(index), index, result))
          return values
        }
      if (source && key === 'slice')
        return (...args: [number?, number?]) => {
          if (args.length) return Array.prototype.slice.apply(result, args)
          const copy = source.base.slice()
          source.edits.forEach((value, index) => {
            copy[index] = value
          })
          return copy
        }
      if (source && key === 'forEach') {
        return (visit: (row: T, index: number, rows: T[]) => void, context?: unknown) => {
          const changes = source.edits.entries()
          let next = changes.next()
          source.base.forEach((row, i) => {
            if (!next.done && next.value[0] === i) {
              row = next.value[1]
              next = changes.next()
            }
            visit.call(context, row, i, result)
          })
        }
      }
      const index = rowIndex(key, length)
      return index < 0 ? Reflect.get(target, key, receiver) : read(index)
    },
    has: (_, key) => rowIndex(key, length) >= 0 || Reflect.has(target, key),
    ownKeys: () => [...Array.from({ length }, (_, i) => String(i)), 'length'],
    getOwnPropertyDescriptor(_, key) {
      if (key === 'length')
        return { ...Reflect.getOwnPropertyDescriptor(target, key), value: length }
      const index = rowIndex(key, length)
      if (index < 0) return undefined
      return { configurable: true, enumerable: true, writable: false, value: read(index) }
    },
    set: () => false,
    deleteProperty: () => false,
    defineProperty: () => false,
    preventExtensions: () => false,
    setPrototypeOf: () => false,
  })
  return result
}

export function replacePinRow<T extends object>(rows: T[], index: number, value: T): T[] {
  if (rows[index] === value) return rows
  const snapshot = pinChanges(rows)
  const base = snapshot?.base ?? rows
  const edits = snapshot?.edits.clone() ?? new BTreeEx<number, T>()
  if (value === base[index]) edits.delete(index)
  else edits.set(index, value)
  if (!edits.size) return base
  const source = { base, edits }
  const result = indexedRows(base.length, i => edits.get(i) ?? base[i], source)
  snapshots.set(result, source as Snapshot<unknown>)
  return result
}

// Only lists known to share one workspace can bypass per-row device grouping.
export const singleWorkspaceRows = new WeakSet<readonly unknown[]>()

// Each branch records pinned membership in a half-open range of sorted rows.
// Empty ranges share the absence of a node. A toggle copies only its search path.
export type PinRanks = { count: number; left?: PinRanks; right?: PinRanks } | undefined

export function setPinRank(
  root: PinRanks,
  length: number,
  index: number,
  pinned: boolean
): PinRanks {
  if (length === 1) return pinned ? { count: 1 } : undefined
  const mid = Math.floor(length / 2)
  let left = root?.left,
    right = root?.right
  if (index < mid) left = setPinRank(left, mid, index, pinned)
  else right = setPinRank(right, length - mid, index - mid, pinned)
  const count = (left?.count ?? 0) + (right?.count ?? 0)
  return count ? { left, right, count } : undefined
}

export function selectPinRank(
  root: PinRanks,
  length: number,
  offset: number,
  pinned: boolean
): number {
  if (!root || length === 1) return offset
  const mid = Math.floor(length / 2)
  const count = root.left?.count ?? 0
  const before = pinned ? count : mid - count
  return offset < before
    ? selectPinRank(root.left, mid, offset, pinned)
    : mid + selectPinRank(root.right, length - mid, offset - before, pinned)
}
