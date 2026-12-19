import type { InstalledPlugin } from './installed-plugin-types'
import {
  decodeRuntimeComposerSnapshot,
  type RuntimeComposerCatalogTarget,
} from './runtime-composer-snapshot'
import type { CloudRuntimeIpcClient } from './runtime-ipc'
import type { RuntimeWorkspaceSearchResponse } from './runtime-workspace-search'

export { decodeRuntimeSkills } from './runtime-composer-catalog'

export function createRuntimeComposerApi(
  ipc: Pick<CloudRuntimeIpcClient, 'request'>,
  listCloudInstalledPlugins: (deviceId: string) => Promise<InstalledPlugin[]>
) {
  return {
    readCatalog: async (address: RuntimeComposerCatalogTarget, forceRefresh = false) => {
      if (!address.deviceId.trim() || (!('scope' in address) && !address.taskId.trim()))
        throw new Error('Composer device and task are required')
      const readCloudInventory = () =>
        listCloudInstalledPlugins(address.deviceId).then(
          plugins => ({ plugins }),
          (error: unknown) => ({ error })
        )
      const concurrentCloudInventory = address.runtime === 'codex' ? readCloudInventory() : null
      const response = await ipc.request<unknown>(
        'runtime.composer.catalog.read',
        {
          ...('scope' in address
            ? {
                scope: address.scope,
                workspacePath: address.workspacePath,
                ...(address.runtime ? { runtime: address.runtime } : {}),
              }
            : { taskId: address.taskId }),
          forceRefresh,
        },
        address.deviceId
      )
      const snapshot = decodeRuntimeComposerSnapshot(address, response)
      if (snapshot.runtime !== undefined && snapshot.runtime !== 'codex') return snapshot
      const inventory = await (concurrentCloudInventory ?? readCloudInventory())
      if ('plugins' in inventory)
        return {
          ...snapshot,
          cloudInstalledPlugins: inventory.plugins,
          cloudInventoryDeviceId: address.deviceId,
        }
      console.warn(
        '[Wework] Failed to read cloud plugin membership; keeping the runtime catalog.',
        inventory.error
      )
      return {
        ...snapshot,
        partial: true,
        unavailableSources: [
          ...new Set([...(snapshot.unavailableSources ?? []), 'cloud-installed-plugins']),
        ],
      }
    },
    searchWorkspaceEntries: (
      deviceId: string,
      root: string,
      query: string,
      cancellationToken?: string
    ) =>
      ipc.request<RuntimeWorkspaceSearchResponse>(
        'runtime.workspace.search',
        { deviceId, root, query, cancellationToken },
        deviceId
      ),
  }
}
