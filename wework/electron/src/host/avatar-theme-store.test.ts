import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { AvatarThemeStore } from './avatar-theme-store.js'

// The storage boundary reads grid dimensions from the PNG header.
function header(width: number, height: number) {
  const bytes = Buffer.alloc(24)
  bytes.write('89504e470d0a1a0a0000000d49484452', 'hex')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes.toString('base64')
}

test('reads legacy and HD grids and rejects invalid replacements without losing the theme', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avatar-themes-'))
  const store = new AvatarThemeStore(root)
  const clips = Array.from({ length: 8 }, () => ({ frames: 8, fps: 6 }))
  try {
    for (const [width, variants] of [
      [224, 8],
      [768, 16],
      [384, 3],
      [512, 32],
    ]) {
      const image = header(width, width * variants)
      expect(await store.save('Example', image, true, clips)).toBe(true)
      expect(await store.read('Example')).toMatchObject({ image, variants, clips })
    }
    for (const [width, height] of [
      [0, 0],
      [768, 0],
      [767, 767],
      [768, 12289],
      [776, 776],
      [512, 16896],
    ]) {
      await expect(store.save('Example', header(width, height), true, clips)).rejects.toThrow()
    }
    expect(await store.read('Example')).toMatchObject({ variants: 32 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
