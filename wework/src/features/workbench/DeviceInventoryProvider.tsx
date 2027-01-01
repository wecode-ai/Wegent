import { WorkbenchProvider } from './WorkbenchProvider'
import type { WorkbenchProviderProps } from './workbenchContextTypes'

// Keep device discovery independent of the tab's task session and its composer catalogs.
type DeviceInventoryProps = Pick<
  WorkbenchProviderProps,
  'lifecycleStore' | 'services' | 'user' | 'children' | 'composerAppsSourceActive'
>

export function DeviceInventoryProvider(props: DeviceInventoryProps) {
  return (
    <WorkbenchProvider
      {...props}
      devicesOnly
      debugSnapshotEnabled={false}
      consumePluginTrials={false}
      loadTaskComposerCatalogs={false}
      publishDebugSnapshots={false}
      syncCoreDshModels={false}
      syncRemoteProjects={false}
      syncRuntimeTaskLifecycle={false}
      syncStreams={false}
    />
  )
}
