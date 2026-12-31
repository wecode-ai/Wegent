import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { RendererStorageStore } from './renderer-storage-store.js'

let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'wework-renderer-storage-'))
})

afterEach(() => rm(directory, { recursive: true, force: true }))

test('preserves imported entries when a read-modify-write follows an initial save failure', async () => {
  const store = new RendererStorageStore(directory)
  const blocked = join(directory, `renderer-local-storage.json.${process.pid}.tmp`)
  await mkdir(blocked)
  await store.initialize({ pins: 'old' })
  await rm(blocked, { recursive: true })
  const pins = await store.readValue('pins')
  await store.update({ clear: false, changes: { pins: `new,${pins}` } })
  await store.close()
  await expect(new RendererStorageStore(directory).read()).resolves.toEqual({ pins: 'new,old' })
})

test('single-key reads follow queued commits and never expose a failed write', async () => {
  const store = new RendererStorageStore(directory, undefined, async (_, next) => {
    if (next.archive === 'rejected') throw new Error('Write failed')
  })
  await store.initialize({ archive: 'initial' })
  expect(await store.readValue('archive')).toBe('initial')
  expect(await store.readValue('constructor')).toBeNull()
  const commit = store.update({ clear: false, changes: { archive: 'saved' } })
  const read = store.readValue('archive')
  await commit
  expect(await read).toBe('saved')
  await expect(store.update({ clear: false, changes: { archive: 'rejected' } })).rejects.toThrow(
    'Write failed'
  )
  expect(await store.readValue('archive')).toBe('saved')
  await store.clear()
  expect(await store.readValue('archive')).toBeNull()
  await store.close()
})

test('removes only the entries with the given prefix', async () => {
  const store = new RendererStorageStore(directory)
  await store.initialize({ 'queue:window-1:a': '1', 'queue:window-10:a': '2', theme: 'dark' })
  await store.removeByPrefix('queue:window-1:')
  await store.close()
  await expect(new RendererStorageStore(directory).read()).resolves.toEqual({
    'queue:window-10:a': '2',
    theme: 'dark',
  })
})

test('finishes a cleanup that is still running when the store closes', async () => {
  const store = new RendererStorageStore(directory)
  await store.initialize({ 'queue:window-1:a': '1', theme: 'dark' })
  const cleanup = store.removeByPrefix('queue:window-1:')
  await store.close()
  await cleanup
  await expect(new RendererStorageStore(directory).read()).resolves.toEqual({ theme: 'dark' })
})
