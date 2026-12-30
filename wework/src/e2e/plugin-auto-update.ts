import { resolveRuntimeProviderExtension } from '@/providers'
import { runCurrentDevicePluginAutoUpdate } from '@/features/plugins/pluginAutoUpdate'
import { createPluginAutoUpdateApi } from '@/features/plugins/pluginAutoUpdatePass'

/** Exercise the same renderer pass with its real account API and local IPC. */
export async function runRealPluginAutoUpdatePass(apiBaseUrl: string, token: string | null) {
  if (!apiBaseUrl || !token) throw new Error('Plugin repair requires its real E2E account profile')
  const api = createPluginAutoUpdateApi({ apiBaseUrl, token })
  const local = resolveRuntimeProviderExtension('plugins').createLocalPluginApi()
  const localSyncAvailable = await api.supportsLocalSync()
  const result = await runCurrentDevicePluginAutoUpdate({
    localSync: localSyncAvailable,
    listLocalInstalledPlugins: () => local.listInstalledPlugins({ refresh: true }),
    listMarketplacePlugins: deviceId => api.listMarketplacePlugins({ deviceId }),
    updateBatch: () => api.autoUpdateInstalledPlugins(),
    syncPlugin: (deviceId, installedPluginId) =>
      api.syncInstalledPluginToDevice(installedPluginId, deviceId),
  })
  return { localSyncAvailable, result }
}
