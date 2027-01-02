import { catalogRecord, catalogString } from './codex-composer-catalog'
import type { InstalledPlugin } from './installed-plugin-types'
import {
  decodeRuntimeComposerSnapshot,
  type RuntimeComposerCatalogTarget,
} from './runtime-composer-snapshot'
import type { CloudRuntimeIpcClient } from './runtime-ipc'
import type { RuntimeWorkspaceSearchResponse } from './runtime-workspace-search'

export { decodeRuntimeSkills } from './runtime-composer-catalog'

export interface RuntimeComposerPluginImage {
  mimeType: string
  bytesBase64: string
}

export interface AcpSessionOption {
  id: string
  mode: boolean
  name?: string
  description?: string | null
  current: string | boolean
  choices: Record<
    string,
    {
      value: string
      name: string
      description?: string | null
      group?: string | null
    }
  >
}

export type AcpConfigValues = Record<string, string | boolean>
export type AcpConfigChange = { revision: string; changes: AcpConfigValues }

export interface AcpSessionConfig {
  revision: string | null
  options: Record<string, AcpSessionOption> | null
  pending: AcpConfigValues | null
}

export function createRuntimeComposerApi(
  ipc: Pick<CloudRuntimeIpcClient, 'request'>,
  listCloudInstalledPlugins: (deviceId: string) => Promise<InstalledPlugin[]>
) {
  return {
    sessionConfig: (
      deviceId: string,
      taskId: string,
      change?: AcpConfigChange,
      routeDeviceId = deviceId
    ) =>
      ipc.request<AcpSessionConfig>(
        'runtime.tasks.acp_config',
        { deviceId, taskId, ...change },
        routeDeviceId
      ),
    readCatalog: async (
      address: RuntimeComposerCatalogTarget,
      forceRefresh = false,
      options?: { deviceOnly?: boolean }
    ) => {
      if (!address.deviceId.trim() || (!('scope' in address) && !address.taskId.trim()))
        throw new Error('Composer device and task are required')
      const readCloudInventory = () =>
        listCloudInstalledPlugins(address.deviceId).then(
          plugins => ({ plugins }),
          (error: unknown) => ({ error })
        )
      const concurrentCloudInventory =
        !options?.deviceOnly && address.runtime === 'codex' ? readCloudInventory() : null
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
      if (options?.deviceOnly || (snapshot.runtime !== undefined && snapshot.runtime !== 'codex'))
        return snapshot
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
    readPluginImage: async (
      deviceId: string,
      path: string
    ): Promise<RuntimeComposerPluginImage> => {
      if (!deviceId.trim() || !path.trim())
        throw new Error('Plugin image device and path are required')
      const response = await ipc.request<unknown>(
        'runtime.composer.plugin_image.read',
        { path },
        deviceId
      )
      const image = catalogRecord(response)
      return {
        mimeType: catalogString(image.mimeType),
        bytesBase64: catalogString(image.bytesBase64),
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
