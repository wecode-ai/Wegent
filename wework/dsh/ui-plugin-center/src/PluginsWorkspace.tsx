import { useActivePaneDiagnostics } from '@/components/layout/activePaneDiagnostics'
import { getKnownLocalExecutorDeviceId } from '@/desktop/localExecutor'
import { pluginMarketplaceCacheKey } from '@/features/plugins/pluginMarketplaceCache'
import { isDesktopRuntime } from '@/lib/runtime-environment'
import { useMemo } from 'react'
import { renderInstalledPluginWorkspace } from './workspace/renderInstalledPluginWorkspace'
import { renderMarketplacePluginWorkspace } from './workspace/renderMarketplacePluginWorkspace'
import { renderPluginCatalogWorkspace } from './workspace/renderPluginCatalogWorkspace'
import { renderPluginWorkspaceDialogs } from './workspace/renderPluginWorkspaceDialogs'
import { usePluginsWorkspaceController } from './workspace/usePluginsWorkspaceController'

export function PluginsWorkspace(props: Parameters<typeof usePluginsWorkspaceController>[0]) {
  const key = JSON.stringify([
    pluginMarketplaceCacheKey(props.cloudApiBaseUrl, props.cloudToken),
    isDesktopRuntime() ? getKnownLocalExecutorDeviceId() : '',
  ])
  return <PluginsWorkspaceContent key={key} {...props} />
}
function PluginsWorkspaceContent(props: Parameters<typeof usePluginsWorkspaceController>[0]) {
  const state = usePluginsWorkspaceController(props)
  const currentDeviceId = state.catalog.getSnapshot().currentDeviceId ?? null
  const feedbackDiagnostics = useMemo(
    () => ({
      hasActiveTask: false,
      deviceId: currentDeviceId,
      taskId: null,
      getTaskContext: () => Promise.resolve({}),
    }),
    [currentDeviceId]
  )
  useActivePaneDiagnostics(true, feedbackDiagnostics)
  const view = { ...state, ...renderPluginWorkspaceDialogs(state) }
  if (state.selectedPlugin) return renderInstalledPluginWorkspace(view)
  if (state.selectedMarketplacePlugin) return renderMarketplacePluginWorkspace(view)
  return renderPluginCatalogWorkspace(view)
}
