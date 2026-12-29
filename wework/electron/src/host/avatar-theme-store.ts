import { lstat, mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { serializePathOperation } from '../runtime/path-operation-queue.js'
import { atomicReleaseWrite } from '../runtime/release-store.js'

const suffix = '.avatar'

function filename(name: string) {
  if (!name || name.trim() !== name || /[\p{Cc}\p{Cf}]/u.test(name) || Buffer.byteLength(name) > 96)
    throw new Error('Invalid avatar theme name')
  return Buffer.from(name).toString('hex') + suffix
}

// Match the importer's encoded PNG budget. Infer the grid from the raster,
// never from a caller-supplied variant count.
const maxSheetBytes = 16 * 1024 * 1024

// Accept only a normalized PNG and bounded numeric timing, never source artwork or CSS.
function validateSheet(value: string, clips?: unknown, monochrome = false) {
  const animated = clips !== undefined
  if (
    typeof value !== 'string' ||
    value.length > (animated ? maxSheetBytes : 512 * 1024) ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  )
    throw new Error('Invalid avatar theme data')
  const header = Buffer.from(value.slice(0, 32), 'base64')
  if (header.length !== 24 || header.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452')
    throw new Error('Invalid avatar theme image')
  const width = header.readUInt32BE(16)
  const height = header.readUInt32BE(20)
  if (!animated) {
    if (width !== 672 || height !== 96) throw new Error('Invalid avatar theme image')
    return value
  }
  const variants = height / width
  if (
    width < 8 ||
    width % 8 !== 0 ||
    width > 8 * 96 ||
    height > 16_384 ||
    variants < 1 ||
    !Number.isInteger(variants) ||
    value.length > Math.max(800 * 1024, width * width * 6) * variants ||
    typeof monochrome !== 'boolean'
  )
    throw new Error('Invalid sprite variants')
  if (!Array.isArray(clips) || clips.length !== 8) throw new Error('Invalid avatar clips')
  const timings = clips.map((clip, index) => {
    const { frames, fps } = clip ?? {}
    if (
      !Number.isInteger(frames) ||
      frames < (index === 7 ? 0 : 1) ||
      frames > 8 ||
      !Number.isInteger(fps) ||
      fps < 1 ||
      fps > 30
    )
      throw new Error('Invalid avatar timing')
    return { frames, fps }
  })
  return { image: value, clips: timings, variants, monochrome }
}

export class AvatarThemeStore {
  private readonly root: string

  constructor(dataDirectory: string) {
    this.root = join(dataDirectory, 'avatar-themes')
  }

  async list() {
    const entries = await readdir(this.root, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const names: string[] = []
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(suffix)) continue
      const name = Buffer.from(entry.name.slice(0, -suffix.length), 'hex').toString('utf8')
      try {
        if (filename(name) === entry.name) names.push(name)
      } catch {
        // An invalid file must not hide other installed themes.
      }
    }
    return names.sort()
  }

  async read(name: string) {
    const path = join(this.root, filename(name))
    const info = await lstat(path)
    if (!info.isFile() || info.size > maxSheetBytes + 1024)
      throw new Error('Invalid avatar theme file')
    const stored = await readFile(path, 'utf8')
    if (!stored.startsWith('{')) return validateSheet(stored)
    const { image, clips, monochrome } = JSON.parse(stored)
    return validateSheet(image, clips, monochrome)
  }

  async save(name: string, image: string, overwrite: boolean, clips?: unknown, monochrome = false) {
    const path = join(this.root, filename(name))
    const sheet = validateSheet(image, clips, monochrome)
    return serializePathOperation(path, async () => {
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      if (!overwrite) {
        const existing = await lstat(path).catch(error => {
          if (error.code !== 'ENOENT') throw error
          return null
        })
        if (existing) return false
      }
      await atomicReleaseWrite(path, typeof sheet === 'string' ? sheet : JSON.stringify(sheet))
      return true
    })
  }

  async remove(name: string) {
    const path = join(this.root, filename(name))
    return serializePathOperation(path, () => rm(path, { force: true }))
  }
}
