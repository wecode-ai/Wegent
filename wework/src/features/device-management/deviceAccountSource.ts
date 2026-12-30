import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { createContext, useMemo } from 'react'
import { createHttpClient } from '@/api/http'
import { createPluginApi } from '@/api/plugins'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { pluginMarketplaceCacheKey } from '@/features/plugins/pluginMarketplaceCache'
import { receiptState } from './deviceManagement'
import {
  createLocalDevicePluginApi,
  resolveLocalPluginDeviceRouteId,
} from '@/features/plugins/pluginDeviceApi'

import type { createDeviceInventory, DeviceAccess } from './deviceInventorySource'

// The menu, tabs and data readers use the same account capability. Build the
// per-device client only when a reader actually needs it.
export function useDeviceAccountScope() {
  const { apiBaseUrl, token, isConnected } = useOptionalCloudConnection()
  return useMemo(
    () => ({
      cacheKey: pluginMarketplaceCacheKey(apiBaseUrl, token),
      createAccount:
        isConnected && apiBaseUrl && token
          ? (deviceId: string, access: DeviceAccess) =>
              createDeviceAccount(apiBaseUrl, token, deviceId, access === 'local')
          : undefined,
    }),
    [apiBaseUrl, token, isConnected]
  )
}

export function createDeviceAccount(
  apiBaseUrl: string,
  token: string,
  deviceId: string,
  local: boolean
) {
  const api = createPluginApi(
    createHttpClient({
      baseUrl: apiBaseUrl,
      getToken: () => token,
      redirectOnUnauthorized: false,
    }),
    apiBaseUrl
  )
  const profile = { apiBaseUrl, token }
  const resolve = (id: string) => resolveLocalPluginDeviceRouteId(id, profile)
  const target = local ? createLocalDevicePluginApi(api, resolve, profile) : api
  return {
    receipts: createAsyncResource(deviceId, async signal => {
      const route = local ? await resolve(deviceId) : deviceId
      signal.throwIfAborted()
      const { items } = await api.listInstalledPlugins(route, signal)
      return {
        items: items.map(plugin => ({ plugin, state: receiptState(plugin, route) }) as const),
      }
    }),
    sync: () => target.syncInstalledPluginsToDevice(deviceId),
  }
}

export const ActiveDeviceResources = createContext<
  | {
      deviceId: string
      inventory: ReturnType<typeof createDeviceInventory>
      account?: ReturnType<typeof createDeviceAccount>
    }
  | undefined
>(undefined)
