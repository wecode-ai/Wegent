// Import crops source cells into this fixed grid. The desktop never loads package paths.
export const spriteRows = [
  'leader',
  'leaderWorking',
  'idle',
  'working',
  'done',
  'interrupted',
  'failed',
  'starting',
] as const
export type SpriteState = (typeof spriteRows)[number]
export type SpriteClip = { frames: number; fps: number }
export type SpriteOptions = { variants?: number; monochrome?: boolean }
export type SpriteSheet = SpriteOptions & {
  image: string
  clips: SpriteClip[]
}
type SourceClip = SpriteClip & { row: number }

// Bound decoded images, not the number of distinct assignments in a theme.
export const maxSpriteHeight = 16_384
export const maxSpritePixels = 12 * 1024 * 1024
export const maxSpriteBase64Length = 16 * 1024 * 1024

// Each round pairs slots around a pivot. Both ends use the same decision,
// so looking up one slot is a permutation without building or walking a deck.
function shuffledSlot(count: number, slot: number, seed: number) {
  for (let round = 0; round < 8; round++) {
    seed = Math.imul(seed ^ (seed >>> 16), 0x45d9f3b)
    const partner = (((seed >>> 0) % count) + count - slot) % count
    if (Math.imul(seed ^ Math.min(slot, partner), 0x9e3779b9) < 0) slot = partner
  }
  return slot
}

// Reproduce the same shuffle in chat and the side panel, even after a remount.
// Track just this member through the swaps instead of allocating a deck per avatar.
export function memberVariant(count: number, index: number, group?: string) {
  let slot = index % count
  if (!group || count <= 3) return slot
  let random = 2166136261
  for (let i = Math.max(0, group.length - 32); i < group.length; i++)
    random = Math.imul(random ^ group.charCodeAt(i), 16777619)
  random ^= Math.imul(Math.floor(index / count) + 1, 0x9e3779b9)
  // Keep assignments stable for themes supported by earlier clients.
  if (count > 8) return shuffledSlot(count, slot, random)
  for (let last = count - 1; last > 0; last--) {
    random = Math.imul(random ^ (random >>> 16), 0x45d9f3b)
    const pick = (random >>> 0) % (last + 1)
    if (slot === last) slot = pick
    else if (slot === pick) slot = last
  }
  return slot
}

const workPets = {
  idle: { row: 0, frames: 6, fps: 4 },
  starting: { row: 3, frames: 4, fps: 6 },
  working: { row: 7, frames: 6, fps: 8 },
  done: { row: 4, frames: 5, fps: 8 },
  interrupted: { row: 6, frames: 6, fps: 5 },
  failed: { row: 5, frames: 8, fps: 8 },
}

function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw new Error('Invalid sprite dimensions or timing')
  return value
}

export function spriteLayout(manifest: Record<string, unknown>, width: number, height: number) {
  integer(width, 1, 2048)
  integer(height, 1, maxSpriteHeight)
  if (width * height > maxSpritePixels) throw new Error('Sprite sheet exceeds the pixel budget')
  const pets = manifest.layout === 'work-pets'
  if (pets && (width !== 1536 || (height !== 1872 && height !== 2288)))
    throw new Error('Invalid Work Pets sheet size')
  if (!pets && manifest.layout !== undefined) throw new Error('Unknown sprite layout')
  const columns = pets ? 8 : integer(manifest.columns ?? 8, 1, 8)
  const rows = pets ? height / 208 : integer(manifest.rows ?? 8, 1, 11)
  const variants = integer(manifest.variants ?? 1, 1, pets ? 1 : Math.floor(height / rows))
  if (manifest.monochrome !== undefined && typeof manifest.monochrome !== 'boolean')
    throw new Error('Invalid monochrome mode')
  if (width % columns || height % (rows * variants)) throw new Error('Partial sprite cells')
  const cellWidth = width / columns
  const cellHeight = height / (rows * variants)
  // The normalized sheet always has eight frames across and eight states per look.
  const size = Math.min(
    96,
    Math.max(28, cellWidth, cellHeight),
    Math.floor(maxSpriteHeight / (spriteRows.length * variants))
  )
  if (!size) throw new Error('Sprite rows exceed the canvas height')
  const animations = manifest.animations ?? {}
  if (!animations || typeof animations !== 'object' || Array.isArray(animations))
    throw new Error('Invalid animations')
  const source: Partial<Record<SpriteState, SourceClip>> = pets ? { ...workPets } : {}
  for (const [name, value] of Object.entries(animations)) {
    if (!spriteRows.includes(name as SpriteState) || !value || typeof value !== 'object')
      throw new Error('Invalid animation')
    source[name as SpriteState] = {
      row: integer(value.row, 0, rows - 1),
      frames: integer(value.frames, 1, columns),
      fps: integer(value.fps ?? 8, 1, 30),
    }
  }
  if (!source.idle || !source.working) throw new Error('Missing idle or working animation')
  source.leaderWorking ??= source.leader ?? source.working
  const idle = source.idle
  const clips = spriteRows.map(
    name => source[name] ?? (name === 'starting' ? { row: 0, frames: 0, fps: 1 } : idle)
  )
  return {
    cellWidth,
    cellHeight,
    size,
    clips,
    rows,
    variants,
    monochrome: manifest.monochrome === true,
  }
}
