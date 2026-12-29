import {
  maxSpriteBase64Length,
  maxSpriteHeight,
  maxSpritePixels,
  spriteLayout,
  type SpriteSheet,
} from './spriteLayout'
import { builtInThemes } from './builtInThemes'
import cat from './cat/manifest.json'
import JSZip from 'jszip'
import { decompressZipEntry } from '../../files/decompressZipEntry'

const MAX_BYTES = 4 * 1024 * 1024
const MAX_ENTRIES = 64
const frames = [
  'leader',
  'leaderWorking',
  'member',
  'working',
  'done',
  'interrupted',
  'failed',
] as const
type Frame = (typeof frames)[number]
type Files = Map<string, Uint8Array>

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('Invalid avatar package')
}

function entryPath(path: string) {
  check(path.length <= 512 && !path.includes('\\') && !path.includes(':') && !path.includes('\0'))
  const parts = path.split('/')
  check(parts.every(part => part && part !== '.' && part !== '..'))
  return parts.some(part => part.startsWith('.') || part === '__MACOSX') ? null : path
}

async function unzip(bytes: Uint8Array) {
  const archive = await JSZip.loadAsync(bytes)
  const entries = Object.values(archive.files)
  check(entries.length <= MAX_ENTRIES)
  let remaining = MAX_BYTES
  const files: Files = new Map()
  for (const entry of entries) {
    const mode = Number(entry.unixPermissions) & 0o170000
    check(!mode || mode === (entry.dir ? 0o040000 : 0o100000))
    if (entry.dir) continue
    check(entry.unsafeOriginalName === entry.name)
    const path = entryPath(entry.name)
    if (!path) continue
    const content = await decompressZipEntry(entry, remaining)
    remaining -= content.byteLength
    files.set(path, content)
  }
  return files
}

async function readFiles(input: File[]) {
  check(input.length && input.length <= MAX_ENTRIES)
  check(input.reduce((total, file) => total + file.size, 0) <= MAX_BYTES)
  if (input.length === 1 && /\.zip$/i.test(input[0].name)) {
    return unzip(new Uint8Array(await input[0].arrayBuffer()))
  }
  const files: Files = new Map()
  for (const file of input) {
    const path = entryPath(file.webkitRelativePath || file.name)
    if (!path) continue
    check(!files.has(path))
    files.set(path, new Uint8Array(await file.arrayBuffer()))
  }
  return files
}

export async function readAvatarPackage(input: File[]) {
  const files = await readFiles(input)
  const manifests = [...files.keys()].filter(path => /^(?:[^/]+\/)?manifest\.json$/.test(path))
  check(manifests.length === 1)
  const root = manifests[0].slice(0, -'manifest.json'.length)
  const data = files.get(manifests[0])!
  check(data.length <= 16384)
  const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
  check((manifest?.version === 1 || manifest?.version === 2) && typeof manifest.name === 'string')
  const name: string = manifest.name.trim().normalize('NFC')
  check(name && new TextEncoder().encode(name).length <= 96 && !/[\p{Cc}\p{Cf}]/u.test(name))
  if (manifest.version === 2) {
    const sheet = manifest.spritesheet ?? 'spritesheet.webp'
    check(typeof sheet === 'string' && entryPath(sheet) && /\.(webp|png)$/i.test(sheet))
    const path = root + sheet
    check(files.has(path))
    return { name, files, manifest, path, version: 2 as const }
  }
  const images = manifest.images ?? {}
  check(
    typeof images === 'object' && Object.keys(images).every(key => frames.includes(key as Frame))
  )
  const paths = {} as Record<Frame, string>
  for (const frame of frames) {
    const path = images[frame] ?? frame + '.svg'
    check(typeof path === 'string' && entryPath(path) && /\.(svg|png|webp)$/i.test(path))
    if (files.has(root + path)) paths[frame] = root + path
    else {
      check(!Object.hasOwn(images, frame) && frame !== 'member' && frame !== 'leader')
      paths[frame] = frame === 'leaderWorking' ? paths.leader : paths.member
    }
  }
  return {
    version: 1 as const,
    name,
    paths: frames.map(frame => paths[frame]),
    files,
  }
}

// Check encoded dimensions before the browser allocates a full raster.
function checkRaster(bytes: Uint8Array, extension: string, maxHeight: number) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4))
  const size = (width: number, height: number) =>
    check(
      width > 0 &&
        height > 0 &&
        width <= 2048 &&
        height <= maxHeight &&
        width * height <= maxSpritePixels
    )
  if (extension === 'png') {
    check(view.getUint32(0) === 0x89504e47 && tag(12) === 'IHDR')
    return size(view.getUint32(16), view.getUint32(20))
  }
  check(tag(0) === 'RIFF' && tag(8) === 'WEBP')
  switch (tag(12)) {
    case 'VP8X': {
      const dimension = (offset: number) =>
        1 + view.getUint16(offset, true) + 65536 * view.getUint8(offset + 2)
      check(!(view.getUint8(20) & 2))
      return size(dimension(24), dimension(27))
    }
    case 'VP8L': {
      const bits = view.getUint32(21, true)
      return size(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff))
    }
    case 'VP8 ':
      return size(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff)
    default:
      throw new Error('Invalid WebP header')
  }
}

async function loadImage(path: string, bytes: Uint8Array, maxHeight = 2048) {
  const extension = path.split('.').pop()!.toLowerCase()
  const mime = extension === 'svg' ? 'image/svg+xml' : 'image/' + extension
  if (extension !== 'svg') checkRaster(bytes, extension, maxHeight)
  else {
    check(bytes.length <= 512 * 1024)
    const source = new TextDecoder().decode(bytes)
    check(!/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(source))
    const doc = new DOMParser().parseFromString(source, 'image/svg+xml')
    check(
      doc.documentElement.localName === 'svg' &&
        !doc.querySelector(
          'parsererror, script, foreignObject, image, style, animate, animateTransform, set'
        )
    )
    for (const element of doc.querySelectorAll('*')) {
      for (const attr of element.attributes) {
        check(!/^on/i.test(attr.name) && (attr.localName !== 'href' || attr.value.startsWith('#')))
      }
    }
  }
  // Decode in image mode, never insert package markup into the application DOM.
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }))
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    check(
      image.naturalWidth > 0 &&
        image.naturalHeight > 0 &&
        image.naturalWidth <= 2048 &&
        image.naturalHeight <= maxHeight &&
        image.naturalWidth * image.naturalHeight <= maxSpritePixels
    )
    return image
  } finally {
    URL.revokeObjectURL(url)
  }
}

function pngBlob(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) resolve(blob)
      else reject(new Error('Avatar encoding failed'))
    }, 'image/png')
  })
}

function encodePng(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error)
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.readAsDataURL(blob)
  })
}

// Finish drawing before readback. Bound each temporary RGBA buffer to 4 MiB.
function verifyFrames(
  canvas: HTMLCanvasElement,
  context: CanvasRenderingContext2D,
  clips: SpriteSheet['clips']
) {
  const { width, height } = canvas
  const size = width / 8
  const batchHeight = Math.floor((1024 * 1024) / (width * size)) * size
  for (let top = 0; top < height; top += batchHeight) {
    const rows = Math.min(height - top, batchHeight) / size
    const { data } = context.getImageData(0, top, width, rows * size)
    for (let row = 0; row < rows; row++) {
      const { frames } = clips[(top / size + row) % clips.length]
      frame: for (let col = 0; col < frames; col++) {
        for (let y = row * size; y < (row + 1) * size; y++) {
          const start = (y * width + col * size) * 4 + 3
          for (let p = start; p < start + size * 4; p += 4) if (data[p]) continue frame
        }
        throw new Error('Empty avatar frame')
      }
    }
  }
}

async function drawSprites(
  context: CanvasRenderingContext2D,
  image: HTMLImageElement,
  { cellWidth, cellHeight, clips, variants, rows, size }: ReturnType<typeof spriteLayout>
) {
  const { canvas } = context
  if (
    image.naturalWidth === canvas.width &&
    image.naturalHeight === canvas.height &&
    rows === clips.length &&
    cellWidth === size &&
    clips.every(({ row, frames }, i) => row === i && frames === 8)
  ) {
    context.drawImage(image, 0, 0)
    return
  }
  context.imageSmoothingQuality = 'high'
  const scale = size / Math.max(cellWidth, cellHeight)
  const w = cellWidth * scale
  const h = cellHeight * scale
  let sliceStart = performance.now()
  for (let variant = 0; variant < variants; variant++) {
    if (performance.now() - sliceStart >= 8) {
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      sliceStart = performance.now()
    }
    for (const [index, { row, frames }] of clips.entries()) {
      const srcY = (row + variant * rows) * cellHeight
      const y = (index + variant * clips.length) * size
      if (!frames) continue
      if (cellWidth === size && cellHeight === size) {
        context.drawImage(image, 0, srcY, frames * size, size, 0, y, frames * size, size)
        continue
      }
      for (let column = 0; column < frames; column++) {
        const x = column * size
        context.drawImage(
          image,
          column * cellWidth,
          srcY,
          cellWidth,
          cellHeight,
          x + (size - w) / 2,
          y + (size - h) / 2,
          w,
          h
        )
      }
    }
  }
}

async function renderSheet(
  canvas: HTMLCanvasElement,
  image: HTMLImageElement,
  layout: ReturnType<typeof spriteLayout>
) {
  const { clips, variants, size } = layout
  canvas.width = 8 * size
  canvas.height = canvas.width * variants
  const context = canvas.getContext('2d', { willReadFrequently: true })
  check(context)
  await drawSprites(context, image, layout)
  verifyFrames(canvas, context, clips)
  return pngBlob(canvas)
}

async function prepareSprites(
  source: Extract<Awaited<ReturnType<typeof readAvatarPackage>>, { version: 2 }>
) {
  const { manifest, path, files } = source
  const image = await loadImage(path, files.get(path)!, maxSpriteHeight)
  const layout = spriteLayout(manifest, image.naturalWidth, image.naturalHeight)
  const { clips, variants, monochrome } = layout
  const canvas = document.createElement('canvas')
  let png = await renderSheet(canvas, image, layout)
  const limit = (maxSpriteBase64Length * 3) / 4
  if (png.size > limit) {
    // Several states can share a source row but need separate playback rows.
    // Budget six base64 bytes per RGBA pixel including PNG overhead, then recheck.
    const size = Math.floor(Math.sqrt(maxSpriteBase64Length / (6 * variants)) / 8)
    check(size > 0 && size < layout.size)
    png = await renderSheet(canvas, image, { ...layout, size })
    check(png.size <= limit)
  }
  // The settings preview only shows the leader and the first member.
  let previewImage: string | undefined
  if (variants > 1) {
    const preview = document.createElement('canvas')
    preview.width = preview.height = canvas.width
    const target = preview.getContext('2d')
    check(target)
    target.drawImage(canvas, 0, 0)
    previewImage = await encodePng(await pngBlob(preview))
  }
  return {
    variants,
    monochrome,
    previewImage,
    image: await encodePng(png),
    clips: clips.map(({ frames, fps }) => ({ frames, fps })),
  }
}

export async function prepareAvatarTheme(input: File[]) {
  const source = await readAvatarPackage(input)
  if (source.version === 2) return { name: source.name, ...(await prepareSprites(source)) }
  const { name, paths, files } = source
  const canvas = document.createElement('canvas')
  canvas.width = 96 * paths.length
  canvas.height = 96
  const context = canvas.getContext('2d')
  check(context)
  const loaded = new Map<string, number>()
  for (const [index, path] of paths.entries()) {
    const previous = loaded.get(path)
    if (previous !== undefined) {
      context.drawImage(canvas, previous * 96, 0, 96, 96, index * 96, 0, 96, 96)
      continue
    }
    const image = await loadImage(path, files.get(path)!)
    loaded.set(path, index)
    const scale = 96 / Math.max(image.naturalWidth, image.naturalHeight)
    const w = image.naturalWidth * scale
    const h = image.naturalHeight * scale
    context.drawImage(image, index * 96 + (96 - w) / 2, (96 - h) / 2, w, h)
    check(
      context
        .getImageData(index * 96, 0, 96, 96)
        .data.some((channel, i) => i % 4 === 3 && channel > 0)
    )
  }
  return { name, image: canvas.toDataURL('image/png').split(',')[1] }
}

export function avatarThemeTemplate() {
  const cat = (
    color: string,
    eyes: string
  ) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="96" height="96">
  <path fill="${color}" stroke="#392940" stroke-width="2" stroke-linejoin="round" d="M4 14 5 3l8 5q3-1 6 0l8-5 1 11c6 21-30 21-24 0Z"/>
  <path stroke="#392940" stroke-width="2.5" stroke-linecap="round" fill="none" d="${eyes}"/>
  <path fill="#633748" d="M13 20h6l-3 3z"/>
</svg>`
  const assets = {
    'manifest.json': JSON.stringify({ version: 1, name: 'Citrus Cats' }, null, 2),
    'leader.svg': cat('#ff9d49', 'M10 15v2m12-2v2'),
    'member.svg': cat('#ffe19e', 'M10 15v2m12-2v2'),
    'working.svg': cat('#ffe19e', 'M9 15l3 1m8 0 3-1'),
    'done.svg': cat('#ffe19e', 'M8 17q2-4 4 0m8 0q2-4 4 0'),
    'interrupted.svg': cat('#ead7ba', 'M8 16h4m8 0h4'),
    'failed.svg': cat('#ffb2a1', 'M9 15l3 3m0-3-3 3m11-3 3 3m0-3-3 3'),
  }
  const zip = new JSZip()
  for (const [path, data] of Object.entries(assets)) zip.file(path, data)
  return zip.generateAsync({ type: 'uint8array' })
}

export async function animatedAvatarThemeTemplate(
  style: keyof typeof builtInThemes | 'cat' = 'cat'
) {
  const { manifest, artwork } =
    style === 'cat'
      ? {
          manifest: cat,
          artwork: {
            sheet: new URL('./cat/spritesheet.webp', import.meta.url).href,
          },
        }
      : builtInThemes[style]
  const response = await fetch(artwork.sheet)
  if (!response.ok) throw new Error('Cannot read bundled avatar artwork')
  const zip = new JSZip()
  zip.file('manifest.json', JSON.stringify(manifest, null, 2))
  zip.file(manifest.spritesheet, new Uint8Array(await response.arrayBuffer()))
  return zip.generateAsync({ type: 'uint8array' })
}
