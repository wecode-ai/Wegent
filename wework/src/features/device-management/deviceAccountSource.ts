import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { createHttpClient } from '@/api/http'
import { createPluginApi } from '@/api/plugins'
import { receiptState } from './deviceManagement'
import {
  createLocalDevicePluginApi,
  resolveLocalPluginDeviceRouteId,
} from '@/features/plugins/pluginDeviceApi'

import { createContext } from 'react'
import type { createDeviceInventory } from './deviceInventorySource'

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
