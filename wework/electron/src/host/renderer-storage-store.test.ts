import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { RendererStorageStore } from './renderer-storage-store.js'

let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'wework-renderer-storage-'))
})

afterEach(() => rm(directory, { recursive: true, force: true }))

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
