import { previewEncoding } from '../../../../electron/src/shared/preview-encoding'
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

function gbBoundary(bytes: Uint8Array, start: number, end: number) {
  let i = start
  while (i < end) {
    const length = bytes[i] < 0x81 ? 1 : bytes[i + 1] >= 48 && bytes[i + 1] <= 57 ? 4 : 2
    if (i + length > end) break
    i += length
  }
  return i
}

type PageIndex = {
  encoding?: string
  splits: Map<number, number>
}
const indexes = new WeakMap<PreviewStream, PageIndex>()

async function block(stream: PreviewStream, start: number, end: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const bytes = new Uint8Array(await readRange(stream, start, end, signal))
  if (bytes.length !== end - start) throw new Error('Incomplete preview range')
  return bytes
}

// Only separators outside the GB18030 trail alphabet can synchronize a seek.
function separator(bytes: Uint8Array, end: number) {
  for (let i = end - 1; i >= 0; i--) {
    if (bytes[i] < 0x30 || (bytes[i] >= 0x3a && bytes[i] < 0x40)) return i + 1
  }
  return 0
}

async function gbStart(
  stream: PreviewStream,
  index: PageIndex,
  bytes: Uint8Array,
  page: number,
  signal: AbortSignal
) {
  const known = index.splits.get(page)
  if (known !== undefined) return known
  const anchor = separator(bytes, OVERLAP)
  if (anchor) return gbBoundary(bytes, anchor, OVERLAP)

  // A run of high bytes contains only two-byte characters. Work back
  // from EOF or the following page's known split without reading the gap.
  const next = index.splits.get(page + 1)
  const end =
    next !== undefined
      ? PAGE_BYTES + next
      : stream.size === page * PAGE_BYTES - OVERLAP + bytes.length
        ? bytes.length
        : 0
  if (end && bytes[OVERLAP - 1] >= 0x81) {
    let i = OVERLAP
    while (i < end && bytes[i] >= 0x81 && bytes[i] <= 0xfe) i++
    if (i === end) return OVERLAP - ((end - OVERLAP) % 2)
  }

  // Both phases of an uninterrupted run can decode successfully. Advance
  // from a verified boundary, keeping only one block in memory.
  const previous = Math.max(0, ...Array.from(index.splits.keys()).filter(key => key < page))
  let cursor = previous * PAGE_BYTES + (index.splits.get(previous) ?? OVERLAP) - OVERLAP
  const target = page * PAGE_BYTES
  while (cursor < target) {
    const end = Math.min(target, cursor + PAGE_BYTES)
    const chunk = await block(stream, cursor, end, signal)
    cursor += gbBoundary(chunk, 0, chunk.length)
    if (end === target) break
  }
  return cursor - target + OVERLAP
}

export async function readTextPage(
  stream: PreviewStream,
  page: number,
  prefix: string | undefined,
  signal: AbortSignal
) {
  const offset = page * PAGE_BYTES - OVERLAP
  const limit = Math.min(stream.size, (page + 1) * PAGE_BYTES + 1)
  const bytes = await block(stream, offset, limit, signal)
  const left = page === 1 ? OVERLAP : lineStart(bytes, OVERLAP)
  const right =
    bytes.length > PAGE_BYTES + OVERLAP ? lineStart(bytes, PAGE_BYTES + OVERLAP) : bytes.length
  const utf8 = bytes.subarray(utf8Boundary(bytes, left), utf8Boundary(bytes, right))
  const index: PageIndex = indexes.get(stream) ?? { splits: new Map() }
  indexes.set(stream, index)
  if (!index.encoding && prefix && /[\u0080-\uffff]/.test(prefix)) {
    const first = await block(stream, 0, PAGE_BYTES, signal)
    // Match the executor's decoded prefix, including its lossy UTF-8 fallback.
    const utf8Prefix = new TextDecoder('utf-8', { ignoreBOM: true }).decode(first, { stream: true })
    index.encoding =
      utf8Prefix !== prefix && new TextDecoder('gb18030').decode(first, { stream: true }) === prefix
        ? 'gb18030'
        : 'utf-8'
    if (index.encoding === 'gb18030')
      index.splits.set(1, gbBoundary(first, 0, PAGE_BYTES) - PAGE_BYTES + OVERLAP)
  }
  if (!index.encoding && utf8.some(byte => byte >= 128))
    index.encoding = previewEncoding(utf8, false)
  if (index.encoding !== 'gb18030')
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(utf8)

  const start = left === OVERLAP ? await gbStart(stream, index, bytes, page, signal) : left
  const end = right === bytes.length ? right : gbBoundary(bytes, start, right)
  if (index.splits.size >= 32) index.splits.clear()
  index.splits.set(page, start)
  index.splits.set(page + 1, end - PAGE_BYTES)
  return new TextDecoder('gb18030').decode(bytes.subarray(start, end))
}
