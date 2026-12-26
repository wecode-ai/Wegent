import { EmptyBTree, type default as BTree } from 'sorted-btree'

export function parseRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>
  if (typeof value !== 'string' || !value.trim()) return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function idValue(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

export function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

// A native character position is scoped to its item. Never apply it to a
// synthesized ID or mix it with the response-wide offset.
export function textDeltaTarget(
  payload: Record<string, unknown>,
  data: Record<string, unknown>,
  subtaskId: string
) {
  const id = idValue(data.itemId) ?? idValue(data.item_id)
  const position = finiteNumber(data.item_offset_chars)
  const offset =
    id && position !== undefined && Number.isSafeInteger(position) && position >= 0
      ? position
      : (finiteNumber(data.block_offset) ??
        finiteNumber(payload.offset) ??
        finiteNumber(data.offset))
  return { itemId: id ?? `text-${subtaskId}`, offset }
}

type TextSnapshot = { content: string }
type PairIndex = BTree<number, number>
const textIndexes = new WeakMap<TextSnapshot, PairIndex>()

// Each surrogate pair adds one UTF-16 unit. Store its code-point position
// and cumulative count, sharing all untouched branches across snapshots.
function indexPairs(previous: PairIndex, position: number, text: string) {
  let pairs = previous
  for (const point of text) {
    if (point.length === 2) {
      if (pairs === previous) pairs = previous.clone()
      pairs.set(position, pairs.size + 1)
    }
    position++
  }
  return pairs
}

function pairsOf(item: TextSnapshot) {
  let pairs = textIndexes.get(item)
  if (!pairs) {
    pairs = indexPairs(EmptyBTree, 0, item.content)
    textIndexes.set(item, pairs)
  }
  return pairs
}

export function streamTextLength(item: TextSnapshot) {
  return item.content.length - pairsOf(item).size
}

export function appendTextDelta<T extends TextSnapshot>(
  item: T,
  delta: string,
  offset?: number
): T {
  if (!delta) return item
  let prefix = item.content
  let pairs = pairsOf(item)
  let length = prefix.length - pairs.size
  if (offset !== undefined && offset >= 0 && offset < length) {
    const start = Math.trunc(offset)
    const extra = pairs.nextLowerPair(start)?.[1] ?? 0
    const index = start + extra
    if (prefix.startsWith(delta, index)) return item
    prefix = prefix.slice(0, index)
    if (extra !== pairs.size) pairs = extra ? pairs.withoutRange(start, length, false) : EmptyBTree
    length = start
  }
  const next = { ...item, content: prefix + delta }
  textIndexes.set(next, indexPairs(pairs, length, delta))
  return next
}

export function timestamp(
  value: string | number | null | undefined,
  fallback = Date.now()
): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback
  if (!value) return fallback
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? fallback : parsed
}
