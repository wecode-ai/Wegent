import type { PreviewStream } from './workspacePreviewSource'

export const PAGE_BYTES = 256 * 1024
const OVERLAP = 4096

async function readRange(stream: PreviewStream, start: number, end: number, signal: AbortSignal) {
  if (stream.readRange) return stream.readRange(start, end, signal)
  const response = await fetch(stream.url, {
    headers: { Range: 'bytes=' + start + '-' + (end - 1) },
    signal,
  })
  if (response.status !== 206) throw new Error('Preview range unavailable')
  return response.arrayBuffer()
}

function lineStart(bytes: Uint8Array, index: number) {
  for (let i = index - 1; i >= index - OVERLAP; i--) if (bytes[i] === 10) return i + 1
  return index
}

function utf8Boundary(bytes: Uint8Array, index: number) {
  const min = index - 3
  while (index > min && (bytes[index] & 0xc0) === 0x80) index--
  return index
}

// GB18030 trail bytes can also be lead bytes. Anchor at a known separator,
// the executor's decoded suffix, or the preceding page's exact split.
const splits = new WeakMap<PreviewStream, Map<number, number>>()
function gbStart(bytes: Uint8Array, page: number, prefix: string, known?: number) {
  if (known !== undefined) return known
  if (page === 1) {
    const suffix = prefix.slice(-32)
    const decoder = new TextDecoder('gb18030')
    for (let skip = 0; skip <= 3; skip++) {
      const end = OVERLAP - skip
      for (let start = end - 128; start < end - 124; start++) {
        if (decoder.decode(bytes.subarray(start, end)).endsWith(suffix)) return end
      }
    }
  }
  for (let i = OVERLAP - 1; i >= 0; i--) {
    if (bytes[i] < 0x30 || (bytes[i] >= 0x3a && bytes[i] < 0x40))
      return gbBoundary(bytes, i + 1, OVERLAP)
  }
  // A random seek into an uninterrupted run can be ambiguous. Validate
  // candidates against the next separator or the end of the file.
  const decoder = new TextDecoder('gb18030', { fatal: true })
  for (let skip = 0; skip <= 3; skip++) {
    const start = OVERLAP - skip
    try {
      decoder.decode(bytes.subarray(start), { stream: bytes.length > OVERLAP + PAGE_BYTES })
      return start
    } catch {
      /* Try the next possible character start. */
    }
  }
  return OVERLAP
}

function gbBoundary(bytes: Uint8Array, start: number, end: number) {
  let i = start
  while (i < end) {
    const length = bytes[i] < 0x81 ? 1 : bytes[i + 1] >= 48 && bytes[i + 1] <= 57 ? 4 : 2
    if (i + length > end) break
    i += length
  }
  return i
}

export async function readTextPage(
  stream: PreviewStream,
  page: number,
  prefix: string,
  signal: AbortSignal
) {
  const offset = page * PAGE_BYTES - OVERLAP
  const limit = Math.min(stream.size, (page + 1) * PAGE_BYTES + 1)
  const bytes = new Uint8Array(await readRange(stream, offset, limit, signal))
  if (bytes.length !== limit - offset) throw new Error('Incomplete preview range')
  const left = page === 1 ? OVERLAP : lineStart(bytes, OVERLAP)
  const right =
    bytes.length > PAGE_BYTES + OVERLAP ? lineStart(bytes, PAGE_BYTES + OVERLAP) : bytes.length
  const utf8 = bytes.subarray(utf8Boundary(bytes, left), utf8Boundary(bytes, right))
  try {
    return new TextDecoder('utf-8', { ignoreBOM: true, fatal: true }).decode(utf8)
  } catch {
    const known = splits.get(stream) ?? new Map<number, number>()
    const start = left === OVERLAP ? gbStart(bytes, page, prefix, known.get(page)) : left
    const end = right === bytes.length ? right : gbBoundary(bytes, start, right)
    const content = bytes.subarray(start, end)
    try {
      const result = new TextDecoder('gb18030', { fatal: true }).decode(content)
      if (known.size >= 8) known.clear()
      known.set(page + 1, end - PAGE_BYTES)
      splits.set(stream, known)
      return result
    } catch {
      return new TextDecoder().decode(utf8)
    }
  }
}
