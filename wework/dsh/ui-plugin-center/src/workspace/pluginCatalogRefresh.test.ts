import { afterEach, expect, test, vi } from 'vitest'
import { mergeInstalledPluginSummaries } from '@wegent/chat-core/codex-installed-plugins'
import {
  clearPluginMarketplaceCache,
  getPluginMarketplaceCache,
  setPluginMarketplaceCache,
} from '@/features/plugins/pluginMarketplaceCache'
import { installedItem, item } from '@/features/plugins/pluginMarketplaceCache.test-fixtures'
import * as connectorAuth from '@/api/local/localConnectorAuth'
import { createPluginConnectorHealthState } from './pluginConnectorHealthState'
import { createPluginCatalogState, type PluginCatalogInput } from './pluginCatalogState'
import { reconcileMissingInstallations } from './pluginCatalogRefresh'

vi.mock('@/desktop/localExecutor', async importOriginal => ({
  ...(await importOriginal<typeof import('@/desktop/localExecutor')>()),
  getKnownLocalExecutorDeviceId: () => 'device',
}))
vi.mock('./pluginCatalogRead', () => ({ loadPluginCatalog: () => undefined }))
vi.mock('./pluginCatalogLocalReconcile', () => ({ reconcileLocalPluginCatalog: () => undefined }))

afterEach(clearPluginMarketplaceCache)

test('a focused retry prepares only the failed tool and survives a passive focus probe', async () => {
  const detail = installedItem('4819', 'wegent', 'gitlab')
  detail.raw.spec.pluginId = 43
  detail.raw.spec.components.connectors = ['gitlab', 'other'].map(slug => ({
    slug,
    authPolicy: 'on_use',
    accountAuth: { protocolVersion: 1, credentialType: 'oauth2', adapter: 'adapter.py' },
    localAuth: {
      health: ['health'],
      start: ['login'],
      poll: ['poll'],
      tool: { id: 'glab', source: 'managed', version: '1.111.0' },
    },
  }))
  const calls: string[] = []
  const ready = Promise.withResolvers<void>()
  const probe = vi
    .spyOn(connectorAuth, 'localConnectorAuthHealth')
    .mockImplementation(async (target, options) => {
      calls.push(target.connectorSlug)
      if (target.connectorSlug === 'other') return { status: 'ok', accountId: 'existing' }
      if (!options?.prepareRuntime)
        throw Object.assign(new Error('missing'), { code: 'local_auth_tool_missing' })
      await ready.promise
      return { status: 'need_login' }
    })
  const source = createPluginConnectorHealthState('detail')
  const displayed = Promise.withResolvers<void>()
  const input = {
    detail,
    usableOnThisDevice: true,
    revision: 1,
    busy: false,
    t: ((key: string) => key) as PluginCatalogInput['t'],
  }
  let unsubscribe = source.subscribe(input, () => displayed.resolve())
  try {
    await displayed.promise
    const before = source.getSnapshot()
    expect(before.error).toBe('workbench.plugins_managed_tool_missing')
    const retry = source.refresh(true)
    unsubscribe()
    unsubscribe = source.subscribe({ ...input, detail: structuredClone(detail) }, () => {})
    const focus = source.refresh()
    ready.resolve()
    await Promise.all([retry, focus])
    const after = source.getSnapshot()
    expect(after.error).toBeNull()
    expect(before.rows.get('gitlab')?.state).toBeUndefined()
    expect(after.rows.get('gitlab')?.state).toBe('disconnected')
    expect(after.rows.get('other')).toBe(before.rows.get('other'))
    expect(after.rows.get('other')).toMatchObject({
      state: 'connected',
      binding: { accountId: 'existing' },
    })
    expect(calls).toEqual(['gitlab', 'other', 'gitlab'])
    const obsolete = source.refresh(true, 'gitlab')
    unsubscribe()
    const updated = structuredClone(detail)
    updated.raw.spec.releaseId = 44
    unsubscribe = source.subscribe({ ...input, detail: updated }, () => {})
    expect(await obsolete).toBeNull()
  } finally {
    unsubscribe()
    probe.mockRestore()
  }
})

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

test('an unlinked account row protects only its own installation during revocation', async () => {
  const market = (id: string, pluginId: number | null) => {
    const plugin = installedItem(id, 'wegent', 'same-name').raw
    plugin.spec.source.type = 'marketplace'
    plugin.spec.pluginId = pluginId
    return plugin
  }
  const revoked = market('4819', 43)
  const retained = market('local-copy', 44)
  retained.spec.sourcePayload = { cloudInstalledPluginId: 7200 }
  const active = market('7201', 45)
  const unlinked = market('7200', null)
  unlinked.spec.sourcePayload = { localId: '4819' }
  const cached = [revoked, retained, active]
  const account = [unlinked, active]
  const read = vi.fn().mockResolvedValue({ items: account })
  const refreshed = await reconcileMissingInstallations(cached, { items: [] }, read)
  expect(refreshed).toEqual([retained, active])
  expect(read).toHaveBeenCalledTimes(1)
  const response = { items: [], accountInstallations: [active, unlinked] }
  expect(await reconcileMissingInstallations(cached, response, read)).toEqual([retained, active])
  // Legacy JSON can contain non-string provider keys and non-numeric plugin IDs.
  const badProvider = market('7200', null)
  badProvider.spec.sourceProvider = 'user'
  Object.assign(badProvider.spec.source, { providerKey: 42 })
  const badIds = [true, false].map(pluginId => {
    const row = market('7200', null)
    Object.assign(row.spec, { pluginId })
    row.spec.source.catalogItemId = '43'
    return row
  })
  for (const row of [badProvider, ...badIds]) {
    const mixed = { items: [], accountInstallations: [row, active] }
    expect(await reconcileMissingInstallations(cached, mixed, read)).toEqual([retained, active])
  }
  const old = market('7199', 44)
  expect(await reconcileMissingInstallations([retained, old], response, read)).toEqual([retained])
  expect(await reconcileMissingInstallations(refreshed, response, read)).toBe(refreshed)
  expect(read).toHaveBeenCalledTimes(1)

  // Different releases can coexist in the device cache under the same plugin ID.
  old.spec.releaseId = 1
  retained.spec.releaseId = 2
  const fresh = market('7300', 44)
  fresh.spec.releaseId = 3
  const newer = market('7301', 44)
  newer.spec.releaseId = 4
  for (const pair of [
    [old, retained],
    [retained, old],
  ]) {
    const rows = [revoked, ...pair]
    const mixed = { items: [], accountInstallations: [unlinked, old] }
    expect(await reconcileMissingInstallations(rows, mixed, read)).toEqual(pair)
    read.mockResolvedValueOnce({ items: [old, unlinked] })
    expect(await reconcileMissingInstallations(rows, { items: [] }, read)).toEqual(pair)
    const reinstalled = { items: [], accountInstallations: [fresh] }
    expect(await reconcileMissingInstallations(rows, reinstalled, read)).toEqual([fresh])
    const releases = { items: [], accountInstallations: [fresh, newer] }
    expect(await reconcileMissingInstallations(rows, releases, read)).toEqual([fresh, newer])
    const listing = item({ id: 44, name: 'same-name', installedPluginId: 7199 })
    read.mockResolvedValueOnce({ items: [old] })
    expect(await reconcileMissingInstallations(rows, { items: [listing] }, read)).toEqual([old])
    // No unrelated missing plugin should be needed to trigger account verification.
    const other = { ...listing, installedPluginId: 7200 }
    expect(await reconcileMissingInstallations(pair, { items: [listing, other] }, read)).toBe(pair)
    read.mockResolvedValueOnce({ items: [old] })
    expect(await reconcileMissingInstallations(pair, { items: [listing, listing] }, read)).toEqual([
      old,
    ])
  }
  expect(read).toHaveBeenCalledTimes(7)
})

test('stale device aliases cannot confirm or retire a different cached cloud installation', async () => {
  const cloud = (id: string, releaseId: number) => {
    const plugin = installedItem(id, 'wegent', 'shared').raw
    plugin.spec.source.type = 'marketplace'
    plugin.spec.pluginId = 44
    plugin.spec.releaseId = releaseId
    return plugin
  }
  const old = cloud('7199', 1)
  const current = cloud('7200', 2)
  const unlinked = cloud('7200', 2)
  unlinked.spec.pluginId = null
  const listing = item({ id: 44, name: 'shared', installedPluginId: 7199 })
  const read = vi.fn().mockResolvedValue({ items: [old] })
  for (const sourcePayload of [{ localId: '7199' }, { cloudInstalledPluginId: 7199 }]) {
    current.spec.sourcePayload = sourcePayload
    for (const rows of [
      [current, old],
      [old, current],
    ]) {
      expect(await reconcileMissingInstallations(rows, { items: [listing] }, read)).toEqual([old])
      const response = { items: [], accountInstallations: [unlinked] }
      expect(await reconcileMissingInstallations(rows, response, read)).toEqual([current])
    }
  }
  expect(read).toHaveBeenCalledTimes(4)
  current.spec.pluginId = 45
  const invalid = cloud('missing', 3)
  const local = cloud('7199', 4)
  local.spec.sourcePayload = { managedByWegent: true, cloudInstalledPluginId: 7201 }
  const response = { items: [], accountInstallations: [old] }
  expect(
    await reconcileMissingInstallations([current, invalid, local, old], response, read)
  ).toEqual([invalid, old])
  expect(read).toHaveBeenCalledTimes(4)

  // A stale managed copy can point at an installation owned by a different plugin.
  const copy = (cloudPluginId: number) => {
    const plugin = cloud(`package-${cloudPluginId}`, 1)
    plugin.spec.pluginId = null
    plugin.spec.sourcePayload = {
      managedByWegent: true,
      cloudPluginId,
      cloudInstalledPluginId: 7199,
    }
    return plugin
  }
  const keep = copy(44)
  const remove = copy(45)
  for (const rows of [
    [remove, keep],
    [keep, remove],
  ]) {
    expect(await reconcileMissingInstallations(rows, response, read)).toEqual([keep])
    expect(await reconcileMissingInstallations(rows, { items: [listing] }, read)).toEqual([keep])
  }
  expect(read).toHaveBeenCalledTimes(6)
})

test('numeric third-party catalog IDs cannot revoke or replace independent local installs', async () => {
  const [external] = mergeInstalledPluginSummaries(
    [
      {
        name: 'third-party',
        plugins: [
          {
            id: 'tool@third-party',
            name: 'tool',
            remotePluginId: '43',
            installed: true,
            enabled: true,
          },
        ],
      },
    ],
    [],
    key => key
  )
  const read = vi.fn().mockResolvedValue({ items: [] })
  const local = [external]
  expect(await reconcileMissingInstallations(local, { items: [] }, read)).toBe(local)
  expect(read).not.toHaveBeenCalled()
  const cloud = installedItem('4819', 'wegent-market', 'tool').raw
  cloud.spec.sourceProvider = 'user'
  cloud.spec.source.type = 'marketplace'
  cloud.spec.source.marketplace = 'wework-personal'
  cloud.spec.source.catalogItemId = '43'
  cloud.spec.pluginId = null
  const cached = [cloud, external]
  const active = { items: [], accountInstallations: [cloud] }
  expect(await reconcileMissingInstallations(cached, active, read)).toBe(cached)
  expect(await reconcileMissingInstallations(cached, { items: [] }, read)).toEqual(local)
  expect(read).toHaveBeenCalledTimes(1)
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
