export const PAGE_BYTES = 256 * 1024
const OVERLAP = 4096

// The executor returns a decoded prefix without the partial final character.
// UTF-8 prefixes occupy at most PAGE_BYTES; legacy Chinese expands in UTF-8.
export function previewEncoding(prefix: string) {
  return new TextEncoder().encode(prefix).length > PAGE_BYTES ? 'gb18030' : 'utf-8'
}

// Neighbouring pages use the same boundary. Prefer a newline, but keep a long
// line bounded and leave any incomplete character for the following page.
function boundary(bytes: Uint8Array, index: number, first: boolean, encoding: string) {
  const from = Math.max(0, index - OVERLAP)
  if (!first) {
    for (let i = index - 1; i >= from; i--) if (bytes[i] === 10) return i + 1
  }
  if (encoding === 'gb18030') {
    let i = from
    while (i < index) {
      const length = bytes[i] < 0x81 ? 1 : bytes[i + 1] >= 48 && bytes[i + 1] <= 57 ? 4 : 2
      if (i + length > index) break
      i += length
    }
    return i
  }
  while (index > from && (bytes[index] & 0xc0) === 0x80) index--
  return index
}

export async function readTextPage(
  url: string,
  size: number,
  page: number,
  encoding: string,
  signal: AbortSignal
) {
  const offset = page * PAGE_BYTES - OVERLAP
  const limit = Math.min(size, (page + 1) * PAGE_BYTES + 1)
  const response = await fetch(url, {
    headers: { Range: 'bytes=' + offset + '-' + (limit - 1) },
    signal,
  })
  if (response.status !== 206) throw new Error('Preview range unavailable')
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.length !== limit - offset) throw new Error('Incomplete preview range')
  const start = boundary(bytes, OVERLAP, page === 1, encoding)
  const end =
    (page + 1) * PAGE_BYTES >= size
      ? bytes.length
      : boundary(bytes, PAGE_BYTES + OVERLAP, false, encoding)
  return new TextDecoder(encoding, { ignoreBOM: true }).decode(bytes.subarray(start, end))
}
