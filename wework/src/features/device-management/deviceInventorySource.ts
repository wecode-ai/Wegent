import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { createRequestCache } from '@wegent/chat-core/request-cache'
import { installedPluginsFromRuntimeSnapshot } from '@wegent/chat-core/runtime-composer-plugin-source'
import {
  beginPluginDeviceSync,
  getPluginDeviceSyncRevision,
  hasInFlightPluginDeviceSync,
  subscribePluginDeviceSync,
} from '@/features/plugins/pluginDeviceAutoSync'
import { refreshInstalledPluginInventory } from '@/features/plugins/pluginInventory'
import { capturePluginMarketplaceScope } from '@/features/plugins/pluginMarketplaceCache'
import { devicePluginSkillsChangedEvent } from '@/features/plugins/pluginTrial'
import type { ProjectDevicePluginApi } from '@/providers'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { InstalledPlugin, LocalDeviceSkill } from '@/types/api'

export type DeviceAccess = 'local' | 'remote' | 'peer'
type List<T> = { items: T[]; partial?: boolean }

// The local manager and the mounted device view share one read after a write.
// Only expose it during the synchronous lease notification, never to later sessions.
const readbacks = new WeakMap<ProjectDevicePluginApi, Promise<InstalledPlugin[]>>()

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
  const readPeer = () =>
    catalog.get(deviceId, async () => {
      const snapshot = await services.composerCatalogApi?.readCatalog(
        { deviceId, scope: 'workspace', workspacePath: null, runtime: 'codex' },
        true,
        { deviceOnly: true }
      )
      if (!snapshot) throw new Error('Device catalog unavailable')
      return snapshot
    })
  const skills = createAsyncResource<List<LocalDeviceSkill>>(
    deviceId,
    async () => {
      if (!peer) return { items: await services.deviceApi.listSkills(deviceId) }
      const snapshot = await readPeer()
      return {
        items: snapshot.skills,
        partial: snapshot.unavailableSources?.includes('codex-skills'),
      }
    },
    { refreshOnSubscribe: true }
  )
  const plugins = createAsyncResource<List<InstalledPlugin>>(
    deviceId,
    async () => {
      if (peer) {
        const snapshot = await readPeer()
        return {
          items: installedPluginsFromRuntimeSnapshot(snapshot, translate),
          partial: snapshot.unavailableSources?.includes('codex-marketplaces'),
        }
      }
      api ??= services.projectDevicePluginApi?.(deviceId)
      if (!api) throw new Error('Device plugin inventory unavailable')
      return { items: await (readbacks.get(api) ?? api.readInstalledPlugins()) }
    },
    { refreshOnSubscribe: true }
  )

  const busy = () => hasInFlightPluginDeviceSync(deviceId)
  function observe(listener: () => void) {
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
    })
  }

  function beginWrite(operation: 'policy' | 'reconcile') {
    const release = beginPluginDeviceSync(deviceId, operation)
    if (!release) return null
    const current = capturePluginMarketplaceScope(cacheKey, deviceId)
    const revision = getPluginDeviceSyncRevision(deviceId)
    return () => {
      if (revision !== getPluginDeviceSyncRevision(deviceId)) return
      const local = access === 'local' && current() ? api : undefined
      try {
        if (!local) return
        const items = Promise.resolve().then(() => local.readInstalledPlugins())
        readbacks.set(local, items)
        void refreshInstalledPluginInventory({
          cacheKey,
          deviceId,
          isCurrent: () => current() && getPluginDeviceSyncRevision(deviceId) === revision + 1,
          readLocal: async () => ({ items: await items, deviceId }),
        }).catch(() => console.warn('[Wework] Local plugin inventory publication failed'))
      } finally {
        release()
        if (local) readbacks.delete(local)
        window.dispatchEvent(new Event(devicePluginSkillsChangedEvent(deviceId)))
      }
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

  return { plugins, skills, toggle, observe, beginWrite, refresh: () => catalog.invalidate(), busy }
}
