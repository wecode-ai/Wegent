import JSZip from 'jszip'
import { expect, it } from 'vitest'
import { memberVariant, spriteLayout } from './spriteLayout'
import { avatarThemeTemplate, readAvatarPackage } from './themePackage'

it('imports the downloadable ZIP and a directory with optional state artwork omitted', async () => {
  const bytes = new Uint8Array(await avatarThemeTemplate())
  const template = await readAvatarPackage([new File([bytes], 'example.zip')])
  expect(template.name).toBe('Citrus Cats')
  if (template.version !== 1) throw new Error('Expected a static package')
  expect(template.paths).toEqual([
    'leader.svg',
    'leader.svg',
    'member.svg',
    'working.svg',
    'done.svg',
    'interrupted.svg',
    'failed.svg',
  ])
  const folder = ['manifest.json', 'leader.svg', 'member.svg'].map(name => {
    const file = new File([new Uint8Array(template.files.get(name)!)], name)
    return Object.assign(file, { webkitRelativePath: 'cats/' + name })
  })
  const minimal = await readAvatarPackage(folder)
  if (minimal.version !== 1) throw new Error('Expected a static folder')
  expect(minimal.paths.slice(2)).toEqual(Array(5).fill('cats/member.svg'))
  await expect(readAvatarPackage(folder.slice(0, 2))).rejects.toThrow()
})

it('rejects traversal and oversized expanded content before preview', async () => {
  const archive = await JSZip.loadAsync(await avatarThemeTemplate())
  const read = async () =>
    readAvatarPackage([
      new File(
        [
          await archive.generateAsync({
            type: 'arraybuffer',
            compression: 'DEFLATE',
          }),
        ],
        'theme.zip'
      ),
    ])
  archive.file('../other.svg', 'unrelated', { createFolders: false })
  await expect(read()).rejects.toThrow()
  archive.remove('../other.svg')
  archive.file('member.svg', new Uint8Array(4 * 1024 * 1024))
  await expect(read()).rejects.toThrow()
})

it('maps custom sprite rows and timings and rejects cropped or out-of-bounds clips', async () => {
  const manifest = {
    version: 2,
    name: 'Kitten',
    columns: 4,
    rows: 2,
    animations: {
      idle: { row: 1, frames: 2 },
      working: { row: 0, frames: 4, fps: 12 },
    },
  }
  const file = new File([JSON.stringify(manifest)], 'manifest.json')
  await expect(readAvatarPackage([file])).rejects.toThrow()
  const pkg = await readAvatarPackage([file, new File(['source'], 'spritesheet.webp')])
  if (pkg.version !== 2) throw new Error('Expected animated layout')
  const layout = spriteLayout(pkg.manifest, 256, 128)
  expect(layout.clips.map(c => c.frames)).toEqual([2, 4, 2, 4, 2, 2, 2, 0])
  expect(layout.clips[3]).toEqual({ row: 0, frames: 4, fps: 12 })
  expect(() => spriteLayout(manifest, 255, 128)).toThrow()
  for (const invalid of [
    { fps: 0 },
    { fps: 31 },
    { frames: 5 },
    { row: 2 },
    { row: -1 },
    { frames: 2.1 },
  ]) {
    expect(() =>
      spriteLayout(
        {
          ...manifest,
          animations: {
            ...manifest.animations,
            working: { ...manifest.animations.working, ...invalid },
          },
        },
        256,
        128
      )
    ).toThrow()
  }
})

it('maps both Work Pets grids without reading unused cells or the look rows', () => {
  for (const height of [1872, 2288]) {
    const { clips, cellWidth, cellHeight } = spriteLayout({ layout: 'work-pets' }, 1536, height)
    expect([cellWidth, cellHeight]).toEqual([192, 208])
    expect(clips.map(c => [c.row, c.frames])).toEqual([
      [0, 6],
      [7, 6],
      [0, 6],
      [7, 6],
      [4, 5],
      [6, 6],
      [5, 8],
      [3, 4],
    ])
  }
  expect(() => spriteLayout({ layout: 'work-pets' }, 1536, 2080)).toThrow()
})

it('splits complete member variants without changing single-sheet or Work Pets layouts', () => {
  const manifest = {
    variants: 3,
    monochrome: true,
    animations: { idle: { row: 2, frames: 8 }, working: { row: 3, frames: 8 } },
  }
  expect(spriteLayout(manifest, 384, 1152)).toMatchObject({
    variants: 3,
    monochrome: true,
    cellWidth: 48,
    cellHeight: 48,
  })
  expect(() => spriteLayout(manifest, 384, 392)).toThrow()
  expect(spriteLayout({ ...manifest, variants: 4 }, 384, 1536).size).toBe(48)
  expect(spriteLayout({ ...manifest, variants: 8 }, 224, 1792)).toMatchObject({
    variants: 8,
    cellWidth: 28,
    cellHeight: 28,
  })
  expect(spriteLayout({ ...manifest, variants: 16 }, 768, 12288)).toMatchObject({
    variants: 16,
    size: 96,
  })
  expect(spriteLayout({ ...manifest, variants: 32 }, 512, 16384).size).toBe(64)
  expect(() => spriteLayout({ ...manifest, variants: 16 }, 1024, 16384)).toThrow()
  expect(() => spriteLayout({ ...manifest, variants: 32 }, 256, 16640)).toThrow()
  expect(() => spriteLayout({ ...manifest, variants: 9.5 }, 128, 1216)).toThrow()
  expect(() => spriteLayout({ ...manifest, variants: 0 }, 128, 128)).toThrow()
  expect(() => spriteLayout({ ...manifest, layout: 'work-pets' }, 1536, 2288)).toThrow()
  expect(() => spriteLayout({ ...manifest, monochrome: 'true' }, 384, 1152)).toThrow()
})

it.each([8, 9, 16, 257])(
  'deals each of %i looks once per batch across display order changes',
  count => {
    const deal = (group: string, start = 0) =>
      Array.from({ length: count }, (_, i) => memberVariant(count, start + i, group))
    const first = deal('spawn-a')
    const second = deal('spawn-a', count)
    for (const batch of [first, second]) {
      expect([...batch].sort((a, b) => a - b)).toEqual(Array.from({ length: count }, (_, i) => i))
    }
    expect(second).not.toEqual(first)
    expect(deal('spawn-b')).not.toEqual(first)
    for (const i of [count - 1, 0, 3]) expect(memberVariant(count, i, 'spawn-a')).toBe(first[i])
    expect(memberVariant(3, 5, 'spawn-a')).toBe(2)
  }
)
