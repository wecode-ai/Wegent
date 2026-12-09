import { inflateSync } from 'node:zlib'

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const MAX_INPUT_BYTES = 50 * 1024 * 1024
const MAX_PIXELS = 20_000_000
const MAX_DECODED_BYTES = 100 * 1024 * 1024
const MAX_CHUNKS = 4096
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0)
  return value >>> 0
})

class InspectionFailure extends Error {}

function reject(reason = 'invalid_png') {
  throw new InspectionFailure(reason)
}

function crc32(bytes, start, end) {
  let crc = 0xffffffff
  for (let index = start; index < end; index += 1)
    crc = CRC_TABLE[(crc ^ bytes[index]) & 255] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function header(data) {
  if (data.length !== 13) reject()
  const width = data.readUInt32BE(0)
  const height = data.readUInt32BE(4)
  if (!width || !height || width > 0x7fffffff || height > 0x7fffffff) reject()
  if (width * height > MAX_PIXELS) reject('pixel_limit')
  if (data[8] !== 8) reject('unsupported_png_bit_depth')
  const color = data[9]
  const channels = CHANNELS[color]
  if (!channels) reject('unsupported_png_color_type')
  if (data[10] !== 0 || data[11] !== 0) reject()
  if (data[12] !== 0) reject('unsupported_png_interlace')
  const stride = width * channels + 1
  if (stride * height > MAX_DECODED_BYTES) reject('decoded_limit')
  return { width, height, color, channels, stride }
}

function readChunks(bytes) {
  let image
  let palette
  let transparency
  let dataEnded = false
  const compressed = []
  let count = 0
  for (let offset = 8; offset < bytes.length; ) {
    if (++count > MAX_CHUNKS) reject('chunk_limit')
    if (offset + 12 > bytes.length) reject()
    const length = bytes.readUInt32BE(offset)
    const end = offset + 12 + length
    if (length > 0x7fffffff || end > bytes.length) reject()
    const kind = bytes.toString('latin1', offset + 4, offset + 8)
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(kind)) reject()
    if (crc32(bytes, offset + 4, end - 4) !== bytes.readUInt32BE(end - 4)) reject()
    const data = bytes.subarray(offset + 8, end - 4)
    if (!image && kind !== 'IHDR') reject()
    if (compressed.length && kind !== 'IDAT') dataEnded = true
    if (kind === 'IHDR') {
      if (image) reject()
      image = header(data)
    } else if (['acTL', 'fcTL', 'fdAT'].includes(kind)) {
      reject('animated_png')
    } else if (kind === 'PLTE') {
      if (palette || transparency || compressed.length || [0, 4].includes(image.color)) reject()
      if (!length || length % 3 || length > 768) reject()
      palette = data
    } else if (kind === 'tRNS') {
      if (transparency || compressed.length || [4, 6].includes(image.color)) reject()
      if (image.color === 0 && length !== 2) reject()
      if (image.color === 2 && length !== 6) reject()
      if (image.color === 3 && (!palette || !length || length > palette.length / 3)) reject()
      transparency = data
    } else if (kind === 'IDAT') {
      if (dataEnded || (image.color === 3 && !palette)) reject()
      compressed.push(data)
    } else if (kind === 'IEND') {
      if (length || !compressed.length || end !== bytes.length) reject()
      return { ...image, palette, transparency, compressed }
    } else if ((bytes[offset + 4] & 32) === 0) {
      reject('unsupported_png_chunk')
    }
    offset = end
  }
  reject()
}

function paeth(left, up, upperLeft) {
  const prediction = left + up - upperLeft
  const a = Math.abs(prediction - left)
  const b = Math.abs(prediction - up)
  const c = Math.abs(prediction - upperLeft)
  return a <= b && a <= c ? left : b <= c ? up : upperLeft
}

function reconstruct(raw, { stride, channels, height }) {
  // Reconstruct in the bounded inflate buffer, without allocating another pixel image.
  for (let row = 0; row < height; row += 1) {
    const start = row * stride + 1
    const filter = raw[start - 1]
    if (filter > 4) reject()
    for (let index = 0; index < stride - 1; index += 1) {
      const offset = start + index
      const left = index >= channels ? raw[offset - channels] : 0
      const up = row ? raw[offset - stride] : 0
      const upperLeft = row && index >= channels ? raw[offset - stride - channels] : 0
      const predictor =
        filter === 1
          ? left
          : filter === 2
            ? up
            : filter === 3
              ? Math.floor((left + up) / 2)
              : filter === 4
                ? paeth(left, up, upperLeft)
                : 0
      raw[offset] = (raw[offset] + predictor) & 255
    }
  }
}

function pixelAlpha(raw, offset, { color, palette, transparency }) {
  if (color === 6) return raw[offset + 3]
  if (color === 4) return raw[offset + 1]
  if (color === 3) {
    const index = raw[offset]
    if (index >= palette.length / 3) reject()
    return transparency?.[index] ?? 255
  }
  if (!transparency) return 255
  // Eight-bit samples use only the low bits of the 16-bit tRNS values (PNG 11.3.1.1).
  if (color === 0) return raw[offset] === transparency[1] ? 0 : 255
  return raw[offset] === transparency[1] &&
    raw[offset + 1] === transparency[3] &&
    raw[offset + 2] === transparency[5]
    ? 0
    : 255
}

function inspectPng(bytes) {
  const image = readChunks(bytes)
  const expected = image.stride * image.height
  let raw
  try {
    raw = inflateSync(Buffer.concat(image.compressed), { maxOutputLength: expected })
  } catch {
    reject('invalid_png_compression')
  }
  if (raw.length !== expected) reject()
  reconstruct(raw, image)
  let transparent = 0
  for (let row = 0; row < image.height; row += 1) {
    for (let column = 0; column < image.width; column += 1) {
      const offset = row * image.stride + 1 + column * image.channels
      if (pixelAlpha(raw, offset, image) < 255) transparent += 1
    }
  }
  return {
    status: transparent ? 'present' : 'absent',
    width: image.width,
    height: image.height,
    transparent_pixels: transparent,
    pixel_count: image.width * image.height,
  }
}

/** Existence of transparent pixels is not proof that all background was removed. */
export function inspectTransparency(bytes, mime) {
  try {
    if (!(bytes instanceof Uint8Array)) reject('invalid_image')
    if (bytes.byteLength > MAX_INPUT_BYTES) reject('input_limit')
    const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (mime === 'image/png') {
      if (!input.subarray(0, 8).equals(PNG_SIGNATURE)) reject()
      return inspectPng(input)
    }
    if (mime === 'image/jpeg' && input[0] === 255 && input[1] === 216 && input[2] === 255)
      return { status: 'absent', reason: 'format_without_alpha' }
    return { status: 'unverified', reason: 'unsupported_format' }
  } catch (error) {
    return {
      status: 'unverified',
      reason: error instanceof InspectionFailure ? error.message : 'invalid_image',
    }
  }
}
