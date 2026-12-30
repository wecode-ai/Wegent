import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { createRequestCache, getClientRequestCache } from '@wegent/chat-core/request-cache'
import { installedPluginsFromRuntimeSnapshot } from '@wegent/chat-core/runtime-composer-plugin-source'
import {
  beginPluginDeviceSync,
  getPluginDeviceSyncRevision,
  hasInFlightPluginDeviceSync,
  subscribePluginDeviceSync,
} from '@/features/plugins/pluginDeviceAutoSync'
import { refreshInstalledPluginInventory } from '@/features/plugins/pluginInventory'
import {
  capturePluginMarketplaceScope,
  getPluginInventoryMutationVersion,
  getPluginMarketplaceAccountEpoch,
} from '@/features/plugins/pluginMarketplaceCache'
import { devicePluginSkillsChangedEvent } from '@/features/plugins/pluginTrial'
import type { ProjectDevicePluginApi } from '@/providers'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { InstalledPlugin, LocalDeviceSkill } from '@/types/api'

export type DeviceAccess = 'local' | 'remote' | 'peer'
type List<T> = { items: T[]; partial?: boolean }

export async function readRuntimeDeviceCatalog(services: WorkbenchServices, deviceId: string) {
  const snapshot = await services.composerCatalogApi?.readCatalog(
    { deviceId, scope: 'workspace', workspacePath: null, runtime: 'codex' },
    true,
    { deviceOnly: true }
  )
  if (!snapshot) throw new Error('Device catalog unavailable')
  return snapshot
}

export function createDeviceInventory(
  services: WorkbenchServices,
  deviceId: string,
  access: DeviceAccess,
  cacheKey: string,
  translate: (key: string) => string
) {
  const peer = access === 'peer'
  let api: ProjectDevicePluginApi | undefined
  const catalog = createRequestCache()
  const readDeviceCatalog = () =>
    catalog.get(deviceId, () => readRuntimeDeviceCatalog(services, deviceId))
  const skills = createAsyncResource<List<LocalDeviceSkill>>(
    deviceId,
    async () => {
      // ls_skills is a local command. Remote runtimes publish their own skills in the catalog.
      if (access === 'local') return { items: await services.deviceApi.listSkills(deviceId) }
      const snapshot = await readDeviceCatalog()
      return {
        items: snapshot.skills,
        partial: snapshot.unavailableSources?.includes('codex-skills'),
      }
    },
    { refreshOnSubscribe: true }
  )
  // Share pending reads across readers of this runtime. A settled local list
  // belongs only to this dialog, including a read made while its sync tab is open.
  const inventoryRevision = () =>
    `${getPluginMarketplaceAccountEpoch()}:${getPluginInventoryMutationVersion()}:${getPluginDeviceSyncRevision(deviceId)}`
  let localList: Awaited<ReturnType<ProjectDevicePluginApi['readInstalledPlugins']>> | undefined
  const readPlugins = async () => {
    if (localList?.isCurrent()) return localList
    const client = (api ??= services.projectDevicePluginApi?.(deviceId))
    if (!client) throw new Error('Device plugin inventory unavailable')
    const revision = inventoryRevision()
    const snapshot = await getClientRequestCache(client).get(
      `installed:${cacheKey}:${deviceId}:${revision}`,
      () => client.readInstalledPlugins(),
      'in-flight'
    )
    const list = {
      ...snapshot,
      isCurrent: () => revision === inventoryRevision() && snapshot.isCurrent(),
    }
    if (access === 'local' && list.isCurrent()) localList = list
    return list
  }
  const plugins = createAsyncResource<List<InstalledPlugin>>(
    deviceId,
    async () => {
      if (peer) {
        const snapshot = await readDeviceCatalog()
        return {
          items: installedPluginsFromRuntimeSnapshot(snapshot, translate),
          partial: snapshot.unavailableSources?.includes('codex-marketplaces'),
        }
      }
      return readPlugins()
    },
    { refreshOnSubscribe: true }
  )

  const busy = () => hasInFlightPluginDeviceSync(deviceId)
  function observe(
    listener: () => void,
    receipts?: Pick<ReturnType<typeof createAsyncResource>, 'reload' | 'hasSubscribers'>
  ) {
    let writing = busy()
    return subscribePluginDeviceSync(() => {
      const next = busy()
      if (writing === next) return
      writing = next
      listener()
      if (next) return
      catalog.invalidate()
      if (skills.hasSubscribers()) void skills.reload()
      if (plugins.hasSubscribers()) void plugins.reload()
      // Refresh the current reader even if the tab initiating the write has closed.
      if (receipts?.hasSubscribers()) void receipts.reload()
    })
  }

  function beginWrite(operation: 'policy' | 'reconcile') {
    const release = beginPluginDeviceSync(deviceId, operation)
    if (!release) return null
    const current = capturePluginMarketplaceScope(cacheKey, deviceId)
    const revision = getPluginDeviceSyncRevision(deviceId)
    return () => {
      if (revision !== getPluginDeviceSyncRevision(deviceId)) return
      release()
      window.dispatchEvent(new Event(devicePluginSkillsChangedEvent(deviceId)))
      const isCurrent = () => current() && getPluginDeviceSyncRevision(deviceId) === revision + 1
      if (access !== 'local' || !isCurrent()) return
      void refreshInstalledPluginInventory({
        cacheKey,
        deviceId,
        isCurrent,
        readLocal: async () => ({ items: (await readPlugins()).items, deviceId }),
      }).catch(() => console.warn('[Wework] Local plugin inventory publication failed'))
    }
  }

  async function toggle(plugin: InstalledPlugin) {
    if (!api || plugins.getSnapshot().status !== 'ready') return
    const release = beginWrite('policy')
    if (!release) return
    try {
      await api.setPluginEnabled(plugin, !plugin.spec.enabled)
    } finally {
      release()
    }
  }

  const refresh = () => {
    localList = undefined
    catalog.invalidate()
  }
  return { plugins, skills, readDeviceCatalog, toggle, observe, beginWrite, refresh, busy }
}
