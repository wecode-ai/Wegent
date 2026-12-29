import { PluginDeviceProvider } from '@/features/device-management/PluginDeviceView'
import { getKnownLocalExecutorDeviceId } from '@/desktop/localExecutor'
import { pluginMarketplaceCacheKey } from '@/features/plugins/pluginMarketplaceCache'
import { isDesktopRuntime } from '@/lib/runtime-environment'
import { CapabilityWorkspace } from './capabilities/CapabilityWorkspace'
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
  return (
    <PluginDeviceProvider key={key}>
      <PluginsWorkspaceContent {...props} />
    </PluginDeviceProvider>
  )
}

function PluginsWorkspaceContent(props: Parameters<typeof usePluginsWorkspaceController>[0]) {
  const state = usePluginsWorkspaceController(props)
  const view = { ...state, ...renderPluginWorkspaceDialogs(state) }
  if (state.selectedPlugin) return renderInstalledPluginWorkspace(view)
  if (state.selectedMarketplacePlugin) return renderMarketplacePluginWorkspace(view)
  return (
    <CapabilityWorkspace topBarLeftActions={props.topBarLeftActions}>
      {renderPluginCatalogWorkspace({ ...view, topBarLeftActions: undefined })}
    </CapabilityWorkspace>
  )
}
