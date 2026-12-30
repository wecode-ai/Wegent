import { createLocalAppServices } from '@/api/local/localServices'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { devicePluginIndex, pluginIndex, resolveDeviceState } from './pluginDeviceStatus'
import { installedItem, item } from '@/features/plugins/pluginMarketplaceCache.test-fixtures'
import {
  clearPluginMarketplaceCache,
  removePluginMarketplaceInstallation,
  subscribePluginInventoryMutations,
  getPluginMarketplaceCache,
  setPluginMarketplaceCache,
} from '@/features/plugins/pluginMarketplaceCache'
import {
  commitPluginInventoryInstallation,
  writePluginInventory,
} from '@/features/plugins/pluginInventory'
import { createDeviceInventory } from './deviceInventorySource'
import { expect, it, vi } from 'vitest'
import { qualifyLocalRuntimeSource } from '@/lib/local-runtime-sidebar-identity'
import type { DeviceInfo, InstalledPlugin } from '@/types/api'
import { managementDirectory, receiptState } from './deviceManagement'

const remote: DeviceInfo = {
  device_type: 'remote',
  device_id: 'remote',
  runtime_instance_id: 'remote-instance',
  id: 12,
  name: 'Worker',
  status: 'busy',
  is_default: false,
}

it('resolves a computer registration to its native IPC identity while pinning other device selections', () => {
  const local = qualifyLocalRuntimeSource(
    { ...remote, id: 0, device_type: 'local', device_id: 'native', runtime_instance_id: 'here' },
    { deviceId: 'native', runtimeInstanceId: 'here', provenance: 'local-ipc' }
  )
  const record = {
    ...remote,
    id: 34,
    device_type: 'app',
    device_id: 'app-record-34',
    runtime_instance_id: 'here',
  }
  const directory = managementDirectory([remote, local])
  expect(directory.registrationTarget(record)).toBe(local)
  expect(directory.access(local)).toBe('local')
  expect(directory.access(remote)).toBe('remote')
  expect(managementDirectory([local]).access(remote)).toBe('unavailable')
  expect(managementDirectory([local, { ...remote, id: 14 }]).access(remote)).toBe('unavailable')
  expect(managementDirectory([{ ...remote, status: 'offline' }]).access(remote)).toBe('offline')
  const peer = { ...record, runtime_instance_id: 'other', execution_target_id: 'app-record-34' }
  expect(managementDirectory([local]).access(peer)).toBe('restricted')
  const enabled = { ...peer, runtime_features: { remoteTaskAccess: { version: 1, enabled: true } } }
  expect(managementDirectory([local, enabled]).access(enabled)).toBe('peer')
})

it('does not use a sibling receipt or an old installed release to confirm a target version', () => {
  const plugin = {
    spec: { releaseId: 7 },
    status: {
      devices: [
        { deviceId: 'a', state: 'installed', actualReleaseId: 7, desiredReleaseId: 7 },
        { deviceId: 'b', state: 'installed', actualReleaseId: 5, desiredReleaseId: 7 },
        { deviceId: 'c', state: 'failed', actualReleaseId: 5, desiredReleaseId: 7 },
      ],
    },
  } as InstalledPlugin
  expect(receiptState(plugin, 'a')).toBe('installed')
  expect(receiptState(plugin, 'b')).toBe('outdated')
  expect(receiptState(plugin, 'c')).toBe('failed')
  expect(receiptState(plugin, 'd')).toBe('unknown')
})

it('keeps a partial remote skill catalog distinct from a complete local inventory', async () => {
  const remoteSkill = { name: 'cloud', path: '/cloud/SKILL.md' }
  const services = {
    deviceApi: { listSkills: async () => [{ name: 'local', path: '/local/SKILL.md' }] },
    composerCatalogApi: {
      readCatalog: async () => ({ skills: [remoteSkill], unavailableSources: ['codex-skills'] }),
    },
  } as unknown as WorkbenchServices
  const { skills } = createDeviceInventory(services, 'cloud', 'remote', 'scope', key => key)
  const stop = skills.subscribe(() => {})
  try {
    await vi.waitFor(() => expect(skills.getSnapshot().status).toBe('ready'))
    expect(skills.getSnapshot().data).toEqual({ items: [remoteSkill], partial: true })
  } finally {
    stop()
  }
})

it('does not join an outstanding read from a replaced runtime with the same device id', async () => {
  const previous = Promise.withResolvers<never>()
  let generation = 1
  const client = {
    getCacheScope: () => generation,
    readInstalledPlugins: () =>
      generation === 1 ? previous.promise : Promise.resolve({ items: [] }),
  }
  const services = { projectDevicePluginApi: () => client } as unknown as WorkbenchServices
  const open = () => createDeviceInventory(services, 'cloud', 'remote', 'scope', key => key).plugins
  const first = open()
  const stop = first.subscribe(() => {})
  await Promise.resolve()
  stop()
  generation++
  const next = open()
  const close = next.subscribe(() => {})
  try {
    await vi.waitFor(() => expect(next.getSnapshot().status).toBe('ready'))
  } finally {
    previous.reject(new Error('Expired runtime'))
    close()
  }
})

it('shares a settled local write with the reopened device and the plugin manager, without touching another device', async () => {
  const cacheKey = 'test-reopened'
  const deviceId = 'here'
  const before = installedItem('tool', 'personal', 'tool').raw
  const after = { ...before, spec: { ...before.spec, enabled: false } }
  setPluginMarketplaceCache({
    cacheKey,
    deviceId,
    installedPlugins: [before],
    marketplaceItems: [],
    marketplaces: [],
    selectedMarketplaceKey: '',
    fetchedAt: Date.now(),
  })
  const native = createLocalAppServices({ subscribe: vi.fn() })
  const local = vi
    .spyOn(native.projectDevicePluginApi!(deviceId), 'readInstalledPlugins')
    .mockResolvedValue({ items: [before], isCurrent: () => true })
  const remote = {
    readInstalledPlugins: vi.fn().mockResolvedValue({ items: [], isCurrent: () => true }),
  }
  const services = {
    projectDevicePluginApi: (id: string) =>
      id === deviceId ? native.projectDevicePluginApi!(id) : remote,
  } as unknown as WorkbenchServices
  const open = (id: string) => {
    const source = createDeviceInventory(
      services,
      id,
      id === deviceId ? 'local' : 'remote',
      cacheKey,
      key => key
    )
    const detach = source.observe(() => {})
    const stop = source.plugins.subscribe(() => {})
    return {
      source,
      close() {
        stop()
        detach()
      },
    }
  }
  const first = open(deviceId)
  const finish = first.source.beginWrite('policy')!
  first.close()
  const other = open('other')
  const reopened = open(deviceId)
  try {
    expect(reopened.source.busy()).toBe(true)
    expect(other.source.busy()).toBe(false)
    local.mockResolvedValue({ items: [after], isCurrent: () => true })
    finish()
    await vi.waitFor(() =>
      expect(getPluginMarketplaceCache(cacheKey)?.installedPlugins[0]?.spec.enabled).toBe(false)
    )
    expect(reopened.source.plugins.getSnapshot().data?.items).toEqual([after])
    expect(local).toHaveBeenCalledTimes(3)
    expect(remote.readInstalledPlugins).toHaveBeenCalledTimes(1)
  } finally {
    reopened.close()
    other.close()
    clearPluginMarketplaceCache()
  }
})

it('reuses a local list only while its runtime and synchronization revision are current', async () => {
  const plugin = installedItem('tool', 'personal', 'tool').raw
  let current = true
  const readInstalledPlugins = vi.fn().mockResolvedValue({ items: [], isCurrent: () => current })
  const services = {
    projectDevicePluginApi: () => ({ readInstalledPlugins }),
  } as unknown as WorkbenchServices
  const source = createDeviceInventory(services, 'here', 'local', 'tab-switch', key => key)
  const visit = async () => {
    const stop = source.plugins.subscribe(() => {})
    try {
      await vi.waitFor(() => expect(source.plugins.getSnapshot().status).toBe('ready'))
      return source.plugins.getSnapshot().data?.items
    } finally {
      stop()
    }
  }
  expect(await visit()).toEqual([])
  expect(await visit()).toEqual([])
  expect(await visit()).toEqual([])
  expect(readInstalledPlugins).toHaveBeenCalledTimes(1)
  current = false
  readInstalledPlugins.mockResolvedValue({ items: [plugin], isCurrent: () => true })
  expect(await visit()).toEqual([plugin])
  expect(readInstalledPlugins).toHaveBeenCalledTimes(2)
  readInstalledPlugins.mockResolvedValue({ items: [], isCurrent: () => true })
  source.beginWrite('reconcile')!()
  expect(await visit()).toEqual([])
  const detach = source.observe(() => {})
  const stop = source.plugins.subscribe(() => {})
  try {
    readInstalledPlugins.mockResolvedValue({ items: [plugin], isCurrent: () => true })
    source.beginWrite('reconcile')!()
    await vi.waitFor(() => expect(source.plugins.getSnapshot().data?.items).toEqual([plugin]))
  } finally {
    stop()
    detach()
  }
  expect(await visit()).toEqual([plugin])
  expect(readInstalledPlugins).toHaveBeenCalledTimes(4)
})

it('shares the in-flight read after a direct sync with a newly opened installed tab', async () => {
  const cacheKey = 'direct-account-sync'
  const plugin = installedItem('tool', 'personal', 'tool').raw
  const pending = Promise.withResolvers<{ items: InstalledPlugin[]; isCurrent(): boolean }>()
  const local = { readInstalledPlugins: vi.fn(() => pending.promise) }
  const services = {
    projectDevicePluginApi: () => local,
  } as unknown as WorkbenchServices
  const source = createDeviceInventory(services, 'here', 'local', cacheKey, key => key)
  let report = 'pending'
  const receipts = createAsyncResource('here', async () => report)
  writePluginInventory(cacheKey, 'here', { installedPlugins: [] })
  const finish = source.beginWrite('reconcile')!
  const reopened = createDeviceInventory(services, 'here', 'local', cacheKey, key => key)
  const stop = reopened.observe(() => {}, receipts)
  const unsubscribe = receipts.subscribe(() => {})
  try {
    await vi.waitFor(() => expect(receipts.getSnapshot().data).toBe('pending'))
    expect(local.readInstalledPlugins).not.toHaveBeenCalled()
    report = 'installed'
    finish()
    await vi.waitFor(() => expect(receipts.getSnapshot().data).toBe('installed'))
    expect(local.readInstalledPlugins).toHaveBeenCalledTimes(1)
    const closeTab = reopened.plugins.subscribe(() => {})
    try {
      pending.resolve({ items: [plugin], isCurrent: () => true })
      await vi.waitFor(() => expect(reopened.plugins.getSnapshot().data?.items).toEqual([plugin]))
    } finally {
      closeTab()
    }
    await vi.waitFor(() =>
      expect(getPluginMarketplaceCache(cacheKey)?.installedPlugins).toEqual([plugin])
    )
    const revisit = source.plugins.subscribe(() => {})
    try {
      await vi.waitFor(() => expect(source.plugins.getSnapshot().data?.items).toEqual([plugin]))
    } finally {
      revisit()
    }
    expect(local.readInstalledPlugins).toHaveBeenCalledTimes(1)
    expect(source.busy()).toBe(false)
  } finally {
    unsubscribe()
    stop()
    finish()
    clearPluginMarketplaceCache()
  }
})

it('keeps a different cloud package with the same market key out of device membership', () => {
  const actual = installedItem('store-a', 'wegent', 'search').raw
  actual.spec.sourcePayload = { cloudPluginId: 7 }
  const desired = installedItem('21', 'wegent', 'search').raw
  desired.spec.pluginId = 8
  const lookup = devicePluginIndex(
    pluginIndex([actual], p => p),
    pluginIndex([{ plugin: desired, state: 'installed' as const }], r => r.plugin)
  )
  const listing = item({ id: 8, name: 'search', latestReleaseId: 50, installedLocally: true })
  expect(lookup(listing).plugin).toBeUndefined()
  expect(resolveDeviceState(lookup(listing))).toBe('unknown')
  expect(resolveDeviceState(lookup({ ...listing, id: 7 }))).toBe('installed')
  expect(resolveDeviceState(lookup({ ...listing, id: 7 }), 'offline')).toBe('offline')
})

it('invalidates the selected device on account installation and removal, not catalog refreshes', () => {
  const cacheKey = 'selected-account'
  const plugin = installedItem('21', 'wegent', 'search').raw
  plugin.spec.pluginId = 7
  const refresh = vi.fn()
  const stop = subscribePluginInventoryMutations(cacheKey, refresh)
  try {
    commitPluginInventoryInstallation(cacheKey, 'local', plugin)
    expect(refresh).toHaveBeenCalledTimes(1)
    setPluginMarketplaceCache({ ...getPluginMarketplaceCache(cacheKey)!, fetchedAt: Date.now() })
    expect(refresh).toHaveBeenCalledTimes(1)
    removePluginMarketplaceInstallation(cacheKey, {
      installedIds: ['21'],
      marketplaceItemIds: [7],
      pluginKeys: ['search'],
    })
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(getPluginMarketplaceCache(cacheKey)?.installedPlugins).toEqual([])
  } finally {
    stop()
    clearPluginMarketplaceCache()
  }
})
