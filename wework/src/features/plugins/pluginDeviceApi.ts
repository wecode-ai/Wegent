import type { createPluginApi } from '@/api/plugins'
import { DshExecutorTransportError } from '@/api/dsh/executorTransport'
import { requestLocalExecutor } from '@/desktop/localExecutor'
import { normalizeCloudBackendUrl } from '@/features/cloud-connection/cloudConnectionStorage'
import i18n from '@/i18n'
import { createLocalFirstPluginApi } from './pluginLocalSync'
import { acquirePluginDeviceSync } from './pluginDeviceAutoSync'
import type {
  DeviceCapabilitySyncResponse,
  InstalledPlugin,
  PluginMarketplaceInstallResponse,
} from '@/types/api'

type PluginApi = ReturnType<typeof createPluginApi>
interface DeviceScope {
  deviceId: string
  requestId: string
}

export interface PluginRuntimeProfile {
  apiBaseUrl: string
  token: string | null
}

/** Resolve the registered route only within the HTTP client's connection profile. */
export async function resolveLocalPluginDeviceRouteId(
  deviceId: string,
  profile: PluginRuntimeProfile
): Promise<string> {
  if (!profile.token) throw new Error(i18n.t('workbench.plugins_runtime_changed'))
  const { backendUrl } = normalizeCloudBackendUrl(
    new URL(profile.apiBaseUrl, window.location.origin).toString()
  )
  const registration = await requestLocalExecutor<{
    device_id: string
    device_route_id: string
  }>('executor.plugins.device_route', {
    backend_url: backendUrl,
    auth_token: profile.token,
    device_id: deviceId.trim(),
  }).catch((error: unknown) => {
    if (error instanceof DshExecutorTransportError) {
      if (error.code === 'plugin_route_profile_mismatch')
        throw new Error(i18n.t('workbench.plugins_runtime_changed'))
      if (error.code === 'plugin_route_unavailable')
        throw new Error(i18n.t('workbench.plugins_runtime_not_registered'))
    }
    throw error
  })
  if (registration.device_id?.trim() !== deviceId.trim()) {
    throw new Error(i18n.t('workbench.plugins_runtime_changed'))
  }
  const routeId = registration.device_route_id?.trim()
  if (!routeId) throw new Error(i18n.t('workbench.plugins_runtime_not_registered'))
  return routeId
}

function localDeviceId(deviceId: string, scope: DeviceScope): string {
  return deviceId === scope.requestId ? scope.deviceId : deviceId
}

function localInstallation<T extends { deviceId: string } | null | undefined>(
  installation: T,
  scope: DeviceScope
): T {
  return installation && installation.deviceId === scope.requestId
    ? { ...installation, deviceId: scope.deviceId }
    : installation
}

function localPlugin(plugin: InstalledPlugin, scope: DeviceScope): InstalledPlugin {
  if (!scope.deviceId || scope.deviceId === scope.requestId) return plugin
  return {
    ...plugin,
    status: {
      ...plugin.status,
      devices: plugin.status.devices?.map(device => localInstallation(device, scope)),
    },
  }
}

function localSync(sync: DeviceCapabilitySyncResponse, scope: DeviceScope) {
  return {
    ...sync,
    device_id: localDeviceId(sync.device_id, scope),
    results: sync.results.map(result => ({
      ...result,
      device_id: localDeviceId(result.device_id, scope),
    })),
  }
}

function localInstallResponse(response: PluginMarketplaceInstallResponse, scope: DeviceScope) {
  return {
    ...response,
    plugin: localPlugin(response.plugin, scope),
    sync: response.sync ? localSync(response.sync, scope) : response.sync,
  }
}

/** Address the Runtime record on the wire; retain stable identity in plugin state. */
export function createLocalDevicePluginApi(
  api: PluginApi,
  resolveDeviceRouteId: (deviceId: string) => Promise<string>,
  profile?: PluginRuntimeProfile
) {
  const deviceScope = async (
    deviceId = '',
    context: 'required' | 'optional' = 'required'
  ): Promise<DeviceScope> => {
    const stableDeviceId = deviceId.trim()
    if (!stableDeviceId) {
      if (context === 'required')
        throw new Error(i18n.t('workbench.plugins_device_identity_required'))
      return { deviceId: '', requestId: '' }
    }
    try {
      const requestId = (await resolveDeviceRouteId(stableDeviceId)).trim()
      if (!requestId) throw new Error(i18n.t('workbench.plugins_runtime_not_registered'))
      return { deviceId: stableDeviceId, requestId }
    } catch (error) {
      // Account reads and preferences remain available without a local Runtime.
      // Omit unavailable targeting context; never reuse a stale record route.
      if (context === 'required') throw error
      return { deviceId: stableDeviceId, requestId: '' }
    }
  }
  const installOnDevice = async (
    deviceId: string | undefined,
    install: (scope: DeviceScope) => Promise<PluginMarketplaceInstallResponse>
  ): Promise<PluginMarketplaceInstallResponse> => {
    if (!deviceId?.trim()) throw new Error(i18n.t('workbench.plugins_device_identity_required'))
    const release = await acquirePluginDeviceSync(deviceId, undefined, 'install')
    try {
      // Resolve the account-bound route after waiting, never before the lease.
      const scope = await deviceScope(deviceId)
      return localInstallResponse(await install(scope), scope)
    } finally {
      release()
    }
  }
  const legacy: PluginApi = {
    ...api,
    async listInstalledPlugins(deviceId) {
      const scope = await deviceScope(deviceId, 'optional')
      const response = await api.listInstalledPlugins(scope.requestId)
      return { ...response, items: response.items.map(plugin => localPlugin(plugin, scope)) }
    },
    async listMarketplacePlugins(params = {}) {
      const scope = await deviceScope(params.deviceId, 'optional')
      const response = await api.listMarketplacePlugins({ ...params, deviceId: scope.requestId })
      return {
        ...response,
        items: response.items.map(item => ({
          ...item,
          currentDeviceInstallation: localInstallation(item.currentDeviceInstallation, scope),
        })),
      }
    },
    async installMarketplacePlugin(id, deviceId, reportProgress, release) {
      return installOnDevice(deviceId, scope =>
        api.installMarketplacePlugin(id, scope.requestId, reportProgress, release)
      )
    },
    async ensureBuiltinPluginInstalled(pluginKey, options = {}) {
      return installOnDevice(options.deviceId, scope =>
        api.ensureBuiltinPluginInstalled(pluginKey, { ...options, deviceId: scope.requestId })
      )
    },
    async updateMarketplacePlugin(id, releaseId, deviceId, reportProgress, confirmedRelease) {
      const scope = await deviceScope(deviceId)
      return localPlugin(
        await api.updateMarketplacePlugin(
          id,
          releaseId,
          scope.requestId,
          reportProgress,
          confirmedRelease
        ),
        scope
      )
    },
    async updateInstalledPlugin(id, request, deviceId) {
      const scope = await deviceScope(
        deviceId,
        request.releaseId === undefined ? 'optional' : 'required'
      )
      return localPlugin(await api.updateInstalledPlugin(id, request, scope.requestId), scope)
    },
    async uninstallInstalledPlugin(id, deviceId) {
      if (!deviceId?.trim()) return api.uninstallInstalledPlugin(id)
      const release = await acquirePluginDeviceSync(deviceId, undefined, 'reconcile')
      try {
        const scope = await deviceScope(deviceId)
        await api.uninstallInstalledPluginWithDeviceHandoff(id, scope.requestId)
        // Account deletion is not proof that this Runtime has removed its materialization.
        const receipt = await api.syncInstalledPluginsToDevice(scope.requestId, true)
        if (
          ![scope.deviceId, scope.requestId].includes(receipt.deviceId) ||
          receipt.sync.device_id !== receipt.deviceId ||
          receipt.reconciled !== true ||
          receipt.pendingCount !== 0 ||
          !receipt.sync.success ||
          receipt.sync.failed > 0 ||
          receipt.sync.errors.length > 0 ||
          receipt.sync.results.some(
            result =>
              result.device_id !== receipt.deviceId || !result.success || result.errors.length > 0
          )
        )
          throw new Error(i18n.t('workbench.plugins_local_sync_unconfirmed'))
        if (
          receipt.sync.plugins.some(
            plugin => String(plugin.id) === String(id) && plugin.status !== 'removed'
          )
        )
          throw Object.assign(new Error(i18n.t('workbench.plugins_local_sync_superseded')), {
            code: 'INTENT_SUPERSEDED',
          })
      } finally {
        release()
      }
    },
    async syncInstalledPluginToDevice(id, deviceId) {
      const scope = await deviceScope(deviceId)
      const response = await api.syncInstalledPluginToDevice(id, scope.requestId)
      return {
        ...response,
        deviceId: localDeviceId(response.deviceId, scope),
        sync: localSync(response.sync, scope),
      }
    },
    async syncInstalledPluginsToDevice(deviceId, reconcile = false) {
      const scope = await deviceScope(deviceId)
      const response = await api.syncInstalledPluginsToDevice(scope.requestId, reconcile)
      return {
        ...response,
        deviceId: localDeviceId(response.deviceId, scope),
        sync: localSync(response.sync, scope),
      }
    },
    async reportInstalledPluginsOnDevice(deviceId, reports) {
      const scope = await deviceScope(deviceId)
      const response = await api.reportInstalledPluginsOnDevice(scope.requestId, reports)
      return { ...response, deviceId: localDeviceId(response.deviceId, scope) }
    },
  }
  return profile
    ? createLocalFirstPluginApi(api, legacy, profile)
    : { ...legacy, supportsLocalSync: async () => false }
}
