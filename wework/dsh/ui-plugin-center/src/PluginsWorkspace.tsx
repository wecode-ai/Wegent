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

type Props = Parameters<typeof usePluginsWorkspaceController>[0] & { initialSkills?: boolean }
export function PluginsWorkspace(props: Props) {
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

function PluginsWorkspaceContent({ initialSkills, ...props }: Props) {
  const state = usePluginsWorkspaceController(props)
  const view = { ...state, ...renderPluginWorkspaceDialogs(state) }
  if (state.selectedPlugin) return renderInstalledPluginWorkspace(view)
  if (state.selectedMarketplacePlugin) return renderMarketplacePluginWorkspace(view)
  return (
    <CapabilityWorkspace
      key={String(initialSkills)}
      initialSkills={initialSkills}
      sidebarCollapsed={props.sidebarCollapsed}
      topBarLeftActions={props.topBarLeftActions}
    >
      {renderPluginCatalogWorkspace({ ...view, topBarLeftActions: undefined })}
    </CapabilityWorkspace>
  )
}
