import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { installedItem } from '@/features/plugins/pluginMarketplaceCache.test-fixtures'

const mocks = vi.hoisted(() => ({
  deviceId: 'device-a',
  failCodex: false,
  emptyCodex: false,
  personalInstalled: false,
  stalePersonal: false,
}))

vi.mock('@/api/local/runtimeAuthStatus', () => ({
  getLocalCodexAuthStatus: vi.fn().mockResolvedValue({ sha256: 'test-account' }),
}))

vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }))

vi.mock('@/lib/runtime-environment', () => ({
  isDesktopRuntime: () => true,
  isElectronRuntime: () => true,
}))
vi.mock('@/desktop/localExecutor', () => ({
  ensureLocalExecutorStarted: async () => ({ deviceId: mocks.deviceId }),
  getKnownLocalExecutorDeviceId: () => mocks.deviceId,
  getKnownLocalExecutorRuntimeInstanceId: () => 'test-runtime',
  ensureBundledPluginMarketplaceRegistered: async () => {},
  getInitializedBundledPluginMarketplace: () => null,
  requestLocalExecutor: async (method: string, params: { method?: string }) => {
    if (method === 'executor.plugins.links.list') return []
    if (method === 'executor.plugins.personal.list')
      return {
        marketplaceId: 'wework-personal',
        marketplacePath: '/personal',
        plugins: mocks.personalInstalled
          ? [{ name: 'personal-tool', pluginPath: '/personal/plugins/personal-tool' }]
          : [],
      }
    if (method === 'executor.codex_home.config.read')
      return {
        enabledPluginKeys: mocks.personalInstalled ? ['personal-tool@wework-personal'] : [],
      }
    const source = method === 'codex.app_server_request' ? params.method : method
    if (source === 'executor.plugins.store.list') return { storePath: '/store', plugins: [] }
    if (source === 'plugin/installed') {
      if (mocks.failCodex) throw new Error('Codex membership unavailable')
      return {
        marketplaces: [
          ...(mocks.emptyCodex
            ? []
            : [
                {
                  name: 'openai-curated-remote',
                  path: '/remote',
                  plugins: [{ name: 'codex-tool', installed: true, enabled: true }],
                },
              ]),
          ...(mocks.stalePersonal
            ? [
                {
                  name: 'wework-personal',
                  path: '/personal',
                  plugins: [{ name: 'personal-tool', installed: true, enabled: true }],
                },
              ]
            : []),
        ],
      }
    }
    throw new Error(`Unexpected inventory source: ${source}`)
  },
}))

async function inventorySession() {
  const { createLocalCodexPluginApi } = await import('./codexPlugins')
  const cache = await import('@/features/plugins/pluginMarketplaceCache')
  const { refreshInstalledPluginInventory } = await import('@/features/plugins/pluginInventory')
  const api = createLocalCodexPluginApi()
  return {
    ...cache,
    refresh: (cacheKey = 'account-a') =>
      refreshInstalledPluginInventory({
        cacheKey,
        deviceId: mocks.deviceId,
        readLocal: () => api.listInstalledPlugins({ refresh: true }),
        readCloud: async () => ({ items: [] }),
        isCurrent: () => true,
      }),
  }
}

beforeEach(() => {
  window.localStorage.clear()
  window.sessionStorage.clear()
  mocks.deviceId = 'device-a'
  mocks.failCodex = false
  mocks.emptyCodex = false
  mocks.personalInstalled = false
  mocks.stalePersonal = false
  vi.resetModules()
})

afterEach(async () => {
  const { clearPluginMarketplaceCache } = await import('@/features/plugins/pluginMarketplaceCache')
  clearPluginMarketplaceCache()
})

describe('persistent installed source recovery', () => {
  test('hydrates a reconciled cloud row logo from its local marketplace', async () => {
    const { hydratePluginInventoryLogos, loadPluginInventory, writePluginInventory } =
      await import('@/features/plugins/pluginInventory')
    const cacheKey = 'account-a'
    const cloud = installedItem('75', 'wegent', 'icon-tool').raw
    cloud.spec.source.type = 'marketplace'
    cloud.spec.pluginId = 42
    cloud.spec.releaseId = 1
    cloud.spec.interface = { logo: './logo.svg' }
    const local = installedItem('42-wegent-icon-tool-1.0.0', 'device-market', 'icon-tool').raw
    local.spec.source.type = 'marketplace'
    local.spec.sourcePayload = { cloudPluginId: 42, marketplacePath: '/local/device-market' }
    writePluginInventory(cacheKey, mocks.deviceId, {
      installedPlugins: [
        {
          ...cloud,
          spec: {
            ...cloud.spec,
            sourcePayload: {
              codexInstallationReceipt: { awaitingMembership: true, acceptedAt: Date.now() },
            },
          },
        },
      ],
    })
    const localMaterializations = new Map<string, typeof local>()
    const snapshot = await loadPluginInventory({
      cacheKey,
      deviceId: mocks.deviceId,
      readLocalInstalledPlugins: async () => ({ items: [local] }),
      listCloudInstalledPlugins: async () => [cloud],
      isCurrent: () => true,
      localMaterializations,
    })
    expect(
      snapshot?.installedPlugins[0].spec.sourcePayload?.codexInstallationReceipt
    ).toMatchObject({ awaitingMembership: false })
    const readDetail = vi.fn(async (source: typeof local) => ({
      ...source,
      spec: { ...source.spec, interface: { logo: '/local/device-market/icon-tool/logo.svg' } },
    }))
    await hydratePluginInventoryLogos(
      cacheKey,
      snapshot!,
      localMaterializations,
      readDetail,
      () => true
    )

    expect(readDetail).toHaveBeenCalledExactlyOnceWith(local)
    const published = (
      await import('@/features/plugins/pluginMarketplaceCache')
    ).getPluginMarketplaceCache(cacheKey)?.installedPlugins[0]
    expect(published?.spec.pluginId).toBe(42)
    expect(published?.spec.interface?.logo).toBe('/local/device-market/icon-tool/logo.svg')
  })

  test('rebuilds personal absence from disk across repeated renderer restarts', async () => {
    mocks.emptyCodex = true
    mocks.personalInstalled = true
    mocks.stalePersonal = true
    let session = await inventorySession()
    await session.refresh()
    expect(session.getPluginMarketplaceCache('account-a')?.installedPlugins).toHaveLength(1)
    session.flushPluginMarketplaceCachePersist()

    mocks.personalInstalled = false
    vi.resetModules()
    session = await inventorySession()
    mocks.failCodex = true
    await expect(session.refresh()).rejects.toThrow('incomplete')
    expect(session.getPluginMarketplaceCache('account-a')?.installedPlugins).toEqual([])
    session.flushPluginMarketplaceCachePersist()

    vi.resetModules()
    session = await inventorySession()
    mocks.failCodex = false
    await session.refresh()
    expect(session.getPluginMarketplaceCache('account-a')?.installedPlugins).toEqual([])
    expect(
      session.getPluginMarketplaceCache('account-a')?.localInstalledSourceStatus?.personal
    ).toBe('fulfilled')

    // A real disk/configuration change, rather than the runtime's old record, permits reinstall.
    mocks.personalInstalled = true
    await session.refresh()
    expect(
      session
        .getPluginMarketplaceCache('account-a')
        ?.installedPlugins.map(plugin => plugin.spec.source.pluginKey)
    ).toEqual(['personal-tool'])
  })

  test('retains failed Codex membership across restart, then clears only on successful empty reads', async () => {
    let session = await inventorySession()
    await session.refresh()
    const fetchedAt = session.getPluginMarketplaceCache('account-a')!.installedPluginsFetchedAt
    session.flushPluginMarketplaceCachePersist()

    vi.resetModules()
    session = await inventorySession()
    mocks.failCodex = true
    await expect(session.refresh()).rejects.toThrow('incomplete')
    expect(
      session
        .getPluginMarketplaceCache('account-a')
        ?.installedPlugins.map(plugin => plugin.spec.source.pluginKey)
    ).toEqual(['codex-tool'])
    expect(session.getPluginMarketplaceCache('account-a')?.installedPluginsFetchedAt).toBe(
      fetchedAt
    )
    session.flushPluginMarketplaceCachePersist()

    vi.resetModules()
    session = await inventorySession()
    await expect(session.refresh()).rejects.toThrow('incomplete')
    expect(session.getPluginMarketplaceCache('account-a')?.installedPlugins).toHaveLength(1)

    mocks.failCodex = false
    await session.refresh()
    expect(session.getPluginMarketplaceCache('account-a')?.installedPlugins).toHaveLength(1)
    mocks.emptyCodex = true
    await session.refresh()
    expect(session.getPluginMarketplaceCache('account-a')?.installedPlugins).toEqual([])
    session.flushPluginMarketplaceCachePersist()

    vi.resetModules()
    session = await inventorySession()
    mocks.failCodex = true
    await expect(session.refresh()).rejects.toThrow('incomplete')
    expect(session.getPluginMarketplaceCache('account-a')?.installedPlugins).toEqual([])
  })

  test.each(['account', 'device'] as const)(
    'never restores a failed source from another %s',
    async scope => {
      let session = await inventorySession()
      await session.refresh()
      session.flushPluginMarketplaceCachePersist()
      vi.resetModules()
      session = await inventorySession()
      mocks.failCodex = true
      if (scope === 'device') mocks.deviceId = 'device-b'
      const key = scope === 'account' ? 'account-b' : 'account-a'
      await expect(session.refresh(key)).rejects.toThrow('incomplete')
      expect(session.getPluginMarketplaceCache(key)?.installedPlugins ?? []).toEqual([])
    }
  )
})
