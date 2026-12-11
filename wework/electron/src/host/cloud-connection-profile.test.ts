import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import {
  CLOUD_CONNECTION_INVALIDATED_AT_KEY,
  readCloudConnection,
  requireCloudCredentialOwner,
} from './cloud-connection-profile.js'
import { PreferencesStore } from './preferences-store.js'
import { RendererStorageStore } from './renderer-storage-store.js'

const apiBaseUrl = 'https://cloud.example/api'

test('reads only the configured cloud profile and preserves its owner', async () => {
  const profile = { apiBaseUrl, user: { id: 7 }, connectedAt: '2026-01-01T00:00:00.000Z' }
  const preferences = {
    readCloudProfile: async () => ({ readable: true, profile }),
  }
  const storage = { readValue: vi.fn(async (): Promise<string | null> => null) }
  const connection = await readCloudConnection(preferences, storage)
  expect(requireCloudCredentialOwner(connection, apiBaseUrl)).toBe(7)
  storage.readValue.mockResolvedValueOnce(String(Date.parse(profile.connectedAt)))
  expect(await readCloudConnection(preferences, storage)).toBeNull()
  storage.readValue.mockRejectedValueOnce(new Error('Marker unreadable'))
  await expect(readCloudConnection(preferences, storage)).rejects.toThrow('Marker unreadable')
  expect(
    await readCloudConnection(
      { readCloudProfile: async () => ({ readable: true, profile: null }) },
      storage
    )
  ).toBeNull()
})

test('reuses validated cloud fields without reparsing unrelated storage and follows durable changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wework-cloud-profile-cache-'))
  const preferences = new PreferencesStore(root)
  const storage = new RendererStorageStore(root)
  const profile = { apiBaseUrl, user: { id: 7 }, connectedAt: '2026-01-01T00:00:00.000Z' }
  const preferencesPath = join(root, 'app-preferences.json')
  const storagePath = join(root, 'renderer-local-storage.json')
  const marker = String(Date.parse(profile.connectedAt))
  const markerKey = CLOUD_CONNECTION_INVALIDATED_AT_KEY
  try {
    await preferences.update({ cloudConnection: profile, unrelatedPreferences: 'test' })
    await storage.initialize({ unrelatedStorage: 'test' })
    const parse = vi.spyOn(JSON, 'parse')
    try {
      await expect(readCloudConnection(preferences, storage)).resolves.toEqual(profile)
      await expect(readCloudConnection(preferences, storage)).resolves.toEqual(profile)
      expect(parse).not.toHaveBeenCalled()
    } finally {
      parse.mockRestore()
    }

    // A failed write must not publish a new invalidation marker.
    const blocked = storagePath + '.' + process.pid + '.tmp'
    await mkdir(blocked)
    await expect(
      storage.update({ clear: false, changes: { [markerKey]: marker } })
    ).rejects.toThrow()
    await expect(readCloudConnection(preferences, storage)).resolves.toEqual(profile)
    await rm(blocked, { recursive: true })
    await storage.update({ clear: false, changes: { [markerKey]: marker } })
    await expect(readCloudConnection(preferences, storage)).resolves.toBeNull()

    // An external change must invalidate the projection even if no host write ran.
    await writeFile(storagePath, '{broken')
    await expect(readCloudConnection(preferences, storage)).rejects.toMatchObject({
      code: 'INVALID_JSON',
    })
    await writeFile(storagePath, JSON.stringify({ version: 1, entries: {} }))
    await expect(readCloudConnection(preferences, storage)).resolves.toEqual(profile)
    await writeFile(preferencesPath, '{broken')
    await expect(readCloudConnection(preferences, storage)).rejects.toThrow(
      'preferences are unreadable'
    )
    await writeFile(preferencesPath, JSON.stringify({ cloudConnection: profile }))
    await expect(readCloudConnection(preferences, storage)).resolves.toEqual(profile)
    await preferences.clear()
    await expect(readCloudConnection(preferences, storage)).resolves.toBeNull()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('reports malformed cloud settings without echoing stored data', async () => {
  const preferences = {
    readCloudProfile: async () => ({ readable: true, profile: 'private-invalid-setting' }),
  }
  await expect(readCloudConnection(preferences, { readValue: async () => null })).rejects.toThrow(
    'Stored cloud connection is invalid'
  )
})

test('rejects a different backend even when it has the same account number', () => {
  expect(() =>
    requireCloudCredentialOwner(
      { apiBaseUrl: 'https://other.example/api', user: { id: 7 } },
      apiBaseUrl
    )
  ).toThrow('destination is not configured')
})

test.each([null, {}, { id: 0 }, { id: -1 }, { id: '7' }, { id: 1.5 }, { id: Infinity }])(
  'rejects an unavailable profile owner: %j',
  user => {
    expect(() => requireCloudCredentialOwner({ apiBaseUrl, user }, apiBaseUrl)).toThrow(
      'account is unavailable'
    )
  }
)
