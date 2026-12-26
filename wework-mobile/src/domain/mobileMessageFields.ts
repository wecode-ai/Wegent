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

type TextSnapshot = { content: string }
const textLengths = new WeakMap<TextSnapshot, number>()

// Executor offsets count Unicode code points. Keep this local to immutable
// text snapshots so a normal append measures only the new fragment.
export function streamTextLength(item: TextSnapshot) {
  const known = textLengths.get(item)
  if (known !== undefined) return known
  const length = Array.from(item.content).length
  textLengths.set(item, length)
  return length
}

export function appendTextDelta<T extends TextSnapshot>(
  item: T,
  delta: string,
  offset?: number
): T {
  if (!delta) return item
  let prefix = item.content
  let length = streamTextLength(item)
  if (offset !== undefined && offset >= 0 && offset < length) {
    const start = Math.trunc(offset)
    const index =
      start === 0 || length === prefix.length
        ? start
        : Array.from(prefix).slice(0, start).join('').length
    if (prefix.startsWith(delta, index)) return item
    prefix = prefix.slice(0, index)
    length = start
  }
  const next = { ...item, content: prefix + delta }
  textLengths.set(next, length + Array.from(delta).length)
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
