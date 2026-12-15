import { WorkbenchRouteLayout } from '@/components/layout/WorkbenchRouteLayout'
import { createSitesPageSource } from './sitesPageSource'
import { SmartAppsMarketplacePage } from './SmartAppsMarketplacePage'
import { createHttpClient } from '@/api/http'
import { resolveRuntimeProviderExtension } from '@/providers'
import { createPluginApi } from '@/api/plugins'
import { createSitesApi } from '@/api/sites'
import { createUnavailableSitesApi } from '@/api/sites'
import { createSmartAppsApi } from '@/api/smartApps'
import { SitesWorkspace } from './SitesWorkspace'
import { getRuntimeConfig } from '@/config/runtime'
import { useCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useExperimentalFeaturesState } from '@/features/experimental-features/useExperimentalFeaturesEnabled'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { getPreferredStandaloneDeviceId } from '@/lib/device-selection'
import { isElectronRuntime } from '@/lib/runtime-environment'
import { isLocalFirstAppRuntime } from '@/lib/runtime-mode'
import { useCallback } from 'react'
import { useMemo } from 'react'
import { useState } from 'react'
import { useSyncExternalStore } from 'react'

interface SitesPageProps {
  onNavigate?: (path: string) => void
  search?: string
}

export function SitesPage({ onNavigate, search = window.location.search }: SitesPageProps) {
  const { t } = useTranslation('sites')
  const cloudConnection = useCloudConnection()
  const experimentalFeatures = useExperimentalFeaturesState()
  const isDesktop = isElectronRuntime()
  const searchParams = new URLSearchParams(search)
  const smartAppsView = searchParams.get('view')
  const requestedSmartAppId = searchParams.get('smartAppId') ?? ''
  const targetSmartAppId = /^[1-9]\d{0,15}$/.test(requestedSmartAppId)
    ? Number(requestedSmartAppId)
    : null

  const { state, openRuntimeTask } = useWorkbench()

  const apiBaseUrl = getRuntimeConfig().apiBaseUrl
  const isLocalFirst = isLocalFirstAppRuntime()
  const sitesApi = useMemo(() => {
    if (!isLocalFirst) return createSitesApi(apiBaseUrl)
    if (!cloudConnection.isConnected || !cloudConnection.apiBaseUrl || !cloudConnection.token) {
      return createUnavailableSitesApi()
    }

    const token = cloudConnection.token
    return createSitesApi(cloudConnection.apiBaseUrl, {
      getToken: () => token,
      redirectOnUnauthorized: false,
    })
  }, [
    apiBaseUrl,
    cloudConnection.apiBaseUrl,
    cloudConnection.isConnected,
    cloudConnection.token,
    isLocalFirst,
  ])
  const localPluginApi = useMemo(
    () => resolveRuntimeProviderExtension('plugins').createLocalPluginApi(),
    []
  )
  const pluginApi = useMemo(() => {
    if (!isLocalFirst) {
      return createPluginApi(createHttpClient({ baseUrl: apiBaseUrl }), apiBaseUrl)
    }
    if (!cloudConnection.isConnected || !cloudConnection.apiBaseUrl || !cloudConnection.token) {
      return null
    }

    const token = cloudConnection.token
    return createPluginApi(
      createHttpClient({
        baseUrl: cloudConnection.apiBaseUrl,
        getToken: () => token,
        redirectOnUnauthorized: false,
      }),
      cloudConnection.apiBaseUrl
    )
  }, [
    apiBaseUrl,
    cloudConnection.apiBaseUrl,
    cloudConnection.isConnected,
    cloudConnection.token,
    isLocalFirst,
  ])
  const smartAppsApi = useMemo(() => {
    if (!isLocalFirst) {
      return createSmartAppsApi(createHttpClient({ baseUrl: apiBaseUrl }), apiBaseUrl)
    }
    if (!cloudConnection.isConnected || !cloudConnection.apiBaseUrl || !cloudConnection.token) {
      return null
    }
    const token = cloudConnection.token
    return createSmartAppsApi(
      createHttpClient({
        baseUrl: cloudConnection.apiBaseUrl,
        getToken: () => token,
        redirectOnUnauthorized: false,
      }),
      cloudConnection.apiBaseUrl
    )
  }, [
    apiBaseUrl,
    cloudConnection.apiBaseUrl,
    cloudConnection.isConnected,
    cloudConnection.token,
    isLocalFirst,
  ])

  const targetDeviceId = getPreferredStandaloneDeviceId(
    state.devices,
    state.standaloneDeviceId ?? state.user?.preferences?.default_execution_target
  )
  const runtimeInstance = state.devices.find(
    device => device.device_id === targetDeviceId
  )?.runtime_instance_id
  const [pageSource] = useState(createSitesPageSource)
  const owner = useMemo(
    () => ({
      sitesApi,
      pluginApi,
      localPluginApi,
      userId: state.user?.id,
      targetDeviceId,
      runtimeInstance,
      backendUrl: cloudConnection.apiBaseUrl,
      token: cloudConnection.token,
    }),
    [
      sitesApi,
      pluginApi,
      localPluginApi,
      state.user?.id,
      targetDeviceId,
      runtimeInstance,
      cloudConnection.apiBaseUrl,
      cloudConnection.token,
    ]
  )
  const pageView = useMemo(() => pageSource.observe(owner), [pageSource, owner])
  const subscribe = useCallback(
    (listener: () => void) =>
      pageView.subscribe(listener, { t, isDesktop, search, experimentalFeatures, openRuntimeTask }),
    [pageView, t, isDesktop, search, experimentalFeatures, openRuntimeTask]
  )
  const { createError, createNotice, creatingType, continuingSiteId } = useSyncExternalStore(
    subscribe,
    pageView.getSnapshot,
    pageView.getSnapshot
  )
  const handleCreate = pageView.create
  const handleContinueDevelopment = pageView.continueDevelopment
  const handleOpenRuntimeTask = pageView.openTask

  return (
    <div className="relative flex h-full overflow-hidden bg-background text-text-primary">
      <WorkbenchRouteLayout activeItem="sites" onOpenRuntimeTask={handleOpenRuntimeTask}>
        {({ sidebarCollapsed, topBarLeftActions }) => (
          <SitesWorkspace
            api={sitesApi}
            search={search}
            onCreate={handleCreate}
            onContinueDevelopment={handleContinueDevelopment}
            creatingType={creatingType}
            continuingSiteId={continuingSiteId}
            createError={createError}
            createNotice={createNotice}
            smartAppsEnabled={experimentalFeatures.enabled}
            smartAppsContent={
              smartAppsView === 'owned' ? (
                <SmartAppsMarketplacePage
                  api={smartAppsApi}
                  mode="owned"
                  onNavigate={onNavigate}
                  targetSmartAppId={targetSmartAppId}
                />
              ) : (
                <SmartAppsMarketplacePage
                  api={smartAppsApi}
                  onNavigate={onNavigate}
                  targetSmartAppId={targetSmartAppId}
                />
              )
            }
            sidebarCollapsed={sidebarCollapsed}
            topBarLeftActions={topBarLeftActions}
          />
        )}
      </WorkbenchRouteLayout>
    </div>
  )
}
