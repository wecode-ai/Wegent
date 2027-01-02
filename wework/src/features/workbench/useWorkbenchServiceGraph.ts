import { useMemo } from 'react'
import type { User } from '@/types/api'
import type { WorkbenchState } from '@/types/workbench'
import type { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import {
  createDefaultWorkbenchServices,
  createExecutorClientForWorkbenchServices,
  type WorkbenchServices,
} from './workbenchServices'
import { resolveRuntimeProviderExtension } from '@/providers'
import { getRuntimeConfig } from '@/config/runtime'
import {
  createLocalDevicePluginApi,
  resolveLocalPluginDeviceRouteId,
} from '@/features/plugins/pluginDeviceApi'
import { createPluginApi } from '@/api/plugins'
import { createHttpClient } from '@/api/http'

// A token refresh must not replace the API objects that own an open project or its draft.
export function useResolvedWorkbenchServices(
  identity: User | null | undefined,
  connection: ReturnType<typeof useOptionalCloudConnection>,
  services?: WorkbenchServices
) {
  const {
    isConnected,
    backendUrl,
    apiBaseUrl,
    socketBaseUrl,
    socketPath,
    getTokenForAccount,
    accountSession,
  } = connection
  const userId = identity?.id
  const impersonating = Boolean(connection.impersonation)
  const name = identity?.user_name
  const email = identity?.email
  const fixedToken = getTokenForAccount ? null : connection.token
  return useMemo(() => {
    if (services) return services
    return createDefaultWorkbenchServices({
      isConnected,
      impersonating,
      backendUrl,
      apiBaseUrl,
      socketBaseUrl,
      socketPath,
      account: accountSession,
      getToken: () => {
        if (accountSession?.signal.aborted) return null
        return getTokenForAccount ? getTokenForAccount(apiBaseUrl, userId) : fixedToken
      },
      user:
        userId === undefined
          ? undefined
          : { id: userId, user_name: name ?? '', email: email ?? '' },
    })
  }, [
    services,
    isConnected,
    impersonating,
    backendUrl,
    apiBaseUrl,
    socketBaseUrl,
    socketPath,
    accountSession,
    getTokenForAccount,
    fixedToken,
    userId,
    name,
    email,
  ])
}

export function useWorkbenchServiceGraph(
  workbenchIdentity: User,
  cloudConnection: ReturnType<typeof useOptionalCloudConnection>,
  services?: WorkbenchServices
) {
  const resolvedServices = useResolvedWorkbenchServices(
    workbenchIdentity,
    cloudConnection,
    services
  )
  const executorClient = useMemo(() => {
    return createExecutorClientForWorkbenchServices(resolvedServices)
  }, [resolvedServices])
  return { resolvedServices, executorClient }
}
export function useWorkbenchPluginApis(
  cloudConnection: ReturnType<typeof useOptionalCloudConnection>
) {
  const localPluginApi = useMemo(
    () => resolveRuntimeProviderExtension('plugins').createLocalPluginApi(),
    []
  )
  const cloudPluginApi = useMemo(() => {
    const runtime = getRuntimeConfig()
    const profile = {
      apiBaseUrl: cloudConnection.apiBaseUrl || runtime.apiBaseUrl,
      token: cloudConnection.token,
    }
    return createLocalDevicePluginApi(
      createPluginApi(
        createHttpClient({
          baseUrl: profile.apiBaseUrl,
          getToken: () => profile.token,
          redirectOnUnauthorized: false,
        }),
        profile.apiBaseUrl
      ),
      deviceId => resolveLocalPluginDeviceRouteId(deviceId, profile)
    )
  }, [cloudConnection.apiBaseUrl, cloudConnection.token])
  return { localPluginApi, cloudPluginApi }
}
export function useWorkbenchPaneState(state: WorkbenchState, projectSelectionSettled: boolean) {
  // Preserve the pane snapshot across refreshes once startup has a result.
  const initialWorkLoadSettled =
    state.runtimeWork !== null || state.runtimeWorkLoad.phase === 'error'
  const paneState = useMemo(
    () => ({
      isBootstrapping: state.isBootstrapping,
      projects: state.projects,
      devices: state.devices,
      runtimeWork: state.runtimeWork,
      initialWorkLoadSettled,
      projectSelectionSettled,
      standaloneDeviceId: state.standaloneDeviceId,
      standaloneWorkspacePath: state.standaloneWorkspacePath,
      selectedDeviceWorkspaceId: state.selectedDeviceWorkspaceId,
      pendingProjectWorkspaceProjectId: state.pendingProjectWorkspaceProjectId,
      user: state.user,
      error: state.error,
    }),
    [
      state.devices,
      state.error,
      state.isBootstrapping,
      state.pendingProjectWorkspaceProjectId,
      state.projects,
      state.runtimeWork,
      initialWorkLoadSettled,
      projectSelectionSettled,
      state.selectedDeviceWorkspaceId,
      state.standaloneDeviceId,
      state.standaloneWorkspacePath,
      state.user,
    ]
  )
  return paneState
}
