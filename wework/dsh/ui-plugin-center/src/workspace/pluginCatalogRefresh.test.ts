import { afterEach, expect, test, vi } from 'vitest'
import {
  clearPluginMarketplaceCache,
  getPluginMarketplaceCache,
  setPluginMarketplaceCache,
} from '@/features/plugins/pluginMarketplaceCache'
import { installedItem, item } from '@/features/plugins/pluginMarketplaceCache.test-fixtures'
import { createPluginCatalogState, type PluginCatalogInput } from './pluginCatalogState'
import { reconcileMissingInstallations } from './pluginCatalogRefresh'

vi.mock('@/desktop/localExecutor', async importOriginal => ({
  ...(await importOriginal<typeof import('@/desktop/localExecutor')>()),
  getKnownLocalExecutorDeviceId: () => 'device',
}))
vi.mock('./pluginCatalogRead', () => ({ loadPluginCatalog: () => undefined }))
vi.mock('./pluginCatalogLocalReconcile', () => ({ reconcileLocalPluginCatalog: () => undefined }))

afterEach(clearPluginMarketplaceCache)

test('regrant before refresh restores visibility without restoring an old account install', async () => {
  const shared = installedItem('4819', 'wegent', 'shared').raw
  shared.spec.source.type = 'marketplace'
  shared.spec.pluginId = 43
  const local = installedItem('original', 'wework-personal', 'shared').raw
  const cached = [shared, local]
  const listing = item({ id: 43, name: 'shared', accessRole: 'recipient', installed: false })
  const read = vi.fn().mockResolvedValue({ items: [] })
  const refresh = (response: Parameters<typeof reconcileMissingInstallations>[1]) =>
    reconcileMissingInstallations(cached, response, read)
  const items = [listing]
  expect(await refresh({ items, accountInstallations: [shared] })).toBe(cached)
  expect(await refresh({ items, accountInstallations: null })).toBe(cached)
  expect(await refresh({ items, accountInstallations: [] })).toEqual([local])
  expect(read).not.toHaveBeenCalled()
  expect(await refresh({ items })).toEqual([local])
  expect(read).toHaveBeenCalledTimes(1)
  const fresh = installedItem('4820', 'wegent', 'shared').raw
  fresh.spec = shared.spec
  read.mockResolvedValueOnce({ items: [fresh] })
  const reinstalled = { items: [{ ...listing, installedPluginId: 4820 }] }
  const updated = await refresh(reinstalled)
  expect(updated).toEqual([fresh, local])
  expect(await reconcileMissingInstallations(updated, reinstalled, read)).toBe(updated)
  expect(read).toHaveBeenCalledTimes(2)
})

test('late or failed account reads cannot retire a newer installation, and the next refresh retries', async () => {
  const key = 'recipient'
  const local = installedItem('original', 'wework-personal', 'shared').raw
  const shared = installedItem('4819', 'wegent', 'shared').raw
  shared.spec.source.type = 'marketplace'
  shared.spec.pluginId = 0
  shared.spec.source.catalogItemId = '43'
  const listing = item({
    id: 43,
    name: 'shared',
    latestReleaseId: 7,
    accessRole: 'recipient',
    installedPluginId: 4819,
  })
  setPluginMarketplaceCache({
    cacheKey: key,
    deviceId: 'device',
    marketplaceItems: [listing],
    installedPlugins: [shared, local],
    marketplaces: [],
    selectedMarketplaceKey: '',
    fetchedAt: Date.now(),
  })
  const pending = Promise.withResolvers<{ items: [] }>()
  const started = Promise.withResolvers<void>()
  const listInstalledPlugins = vi
    .fn()
    .mockImplementationOnce(() => {
      started.resolve()
      return pending.promise
    })
    .mockRejectedValueOnce(new Error('unavailable'))
  const listMarketplacePlugins = vi.fn().mockResolvedValue({ items: [] })
  const input = {
    knownExecutorDeviceId: 'device',
    cloudMarketplaceAvailable: true,
    pluginApi: { listInstalledPlugins, listMarketplacePlugins },
    t: (key: string) => key,
  } as unknown as PluginCatalogInput
  const catalog = createPluginCatalogState(key, input)
  const detach = catalog.subscribe(input, () => {})
  const ids = () => catalog.getSnapshot().installedPlugins.map(plugin => String(plugin.id))
  try {
    const stale = catalog.revalidateCloud()
    await started.promise
    listMarketplacePlugins.mockResolvedValueOnce({ items: [listing] })
    await catalog.revalidateCloud()
    pending.resolve({ items: [] })
    await stale
    expect(ids()).toEqual(['4819', 'original'])
    expect(catalog.getSnapshot().pluginMarketplaceState.items.map(row => row.id)).toContain(43)

    await catalog.revalidateCloud()
    expect(ids()).toEqual(['4819', 'original'])
    expect(catalog.getSnapshot().pluginMarketplaceState.items).toHaveLength(0)
    const upload = installedItem('upload', 'external', 'upload').raw
    upload.spec.source.type = 'upload'
    const legacy = {
      ...shared,
      spec: {
        ...shared.spec,
        pluginId: null,
      },
    }
    listMarketplacePlugins
      .mockResolvedValueOnce({ items: [], accountInstallations: [upload, legacy] })
      .mockResolvedValueOnce({ items: [], accountInstallations: [upload] })
    await catalog.revalidateCloud()
    expect(ids()).toEqual(['4819', 'original'])
    await catalog.revalidateCloud()
    expect(ids()).toEqual(['original'])
    expect(getPluginMarketplaceCache(key)?.installedPlugins).toEqual([local])
    expect(listInstalledPlugins).toHaveBeenCalledTimes(2)
  } finally {
    detach()
  }
})
