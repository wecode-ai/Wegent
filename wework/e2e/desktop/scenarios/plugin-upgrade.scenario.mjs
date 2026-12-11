import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { observePluginSyncTransport } from '../modules/plugin-sync-observer.mjs'
import { TransportFaultProxy } from '../modules/transport-fault-proxy.mjs'

// Observe startup full snapshots without changing the existing upgrade flow.
export function createDesktopScenario({ resultDir }) {
  const appEnvironment = {}
  let proxy
  let observation

  return {
    appEnvironment,
    requiresCloudEnvironment: true,
    get pluginSyncObservation() {
      return observation
    },
    async prepareCloud({ backendUrl }) {
      proxy = await new TransportFaultProxy(backendUrl).start()
      observation = observePluginSyncTransport(proxy)
      appEnvironment.WEWORK_E2E_CLOUD_BACKEND_URL = proxy.url
      appEnvironment.WEWORK_BACKEND_URL = proxy.url
      appEnvironment.WEWORK_SOCKET_URL = proxy.url
    },
    async cleanup() {
      try {
        await writeFile(
          join(resultDir, 'plugin-upgrade-sync-evidence.json'),
          JSON.stringify(
            {
              capabilities: observation?.capabilities,
              acknowledgements: observation?.acknowledgements,
            },
            null,
            2
          )
        )
      } finally {
        await proxy?.stop()
      }
    },
  }
}
