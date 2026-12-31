import { DialogLaunch } from '@wegent/collaboration/controls/DialogSurface'
import { useContext, useMemo, useState, type ReactNode } from 'react'
import { useAuth } from '@/features/auth/useAuth'
import { useExperimentalFeaturesEnabled } from '@/features/experimental-features/useExperimentalFeaturesEnabled'
import { useWorkbench, WorkbenchContext } from '@/features/workbench/useWorkbench'
import { lazyWorkspaceView } from '@/features/workspace-tabs/lazyWorkspaceView'
import { WorkspaceStatusDialog } from '@/features/workspace-tabs/WorkspaceStatusDialog'
import { useWorkspaceTools } from '@/features/workspace-tabs/workspaceTools'
import { navigateTo } from '@/lib/navigation'
import type { OpenSettingsOptions } from './desktopSidebarTypes'
import { SidebarToolContext } from './sidebarToolContext'

function openSettings(options?: OpenSettingsOptions) {
  const page = options?.settingsPage
  navigateTo(page ? `/settings/${page}` : '/settings')
}

const StandaloneFolderProjectDialog = lazyWorkspaceView(
  'workspace-add-device',
  async () =>
    (await import('@/components/projects/StandaloneProjectDialogs')).StandaloneFolderProjectDialog,
  ({ onClose }, feedback) => (
    <WorkspaceStatusDialog
      labelKey="workbench.add_device_dialog_title"
      closeTestId="workspace-add-device-load-close"
      onClose={onClose}
    >
      {feedback}
    </WorkspaceStatusDialog>
  )
)

function AddRemoteDeviceDialog({ onClose }: { onClose: () => void }) {
  const workbench = useWorkbench()
  const { devices, standaloneDeviceId, user } = workbench.state
  return (
    <DialogLaunch>
      <StandaloneFolderProjectDialog
        open
        mode="remote"
        remoteIntent="add-device"
        devices={devices}
        preferredDeviceId={standaloneDeviceId ?? user?.preferences?.default_execution_target}
        onClose={onClose}
        onGetDeviceHomeDirectory={workbench.getDeviceHomeDirectory}
        onListDeviceDirectories={workbench.listDeviceDirectories}
        onCreateDeviceDirectory={workbench.createDeviceDirectory}
        onCloneGitRepository={workbench.cloneGitRepository}
        onRefreshDevices={workbench.refreshDevices}
      />
    </DialogLaunch>
  )
}

// Embedded apps can use the window's account without starting a workbench.
export function WorkspaceSidebarHost({ children }: { children: ReactNode }) {
  const workbench = useContext(WorkbenchContext)
  const { user: authUser, logout } = useAuth()
  const tools = useWorkspaceTools(useExperimentalFeaturesEnabled())
  const [dialog, setToolDialog] = useState<ReactNode>(null)
  const devices = workbench?.state.devices
  const cloudWorkStatus = workbench?.cloudWorkStatus
  const selectStandaloneDevice = workbench?.selectStandaloneDevice
  const user = workbench ? workbench.state.user : authUser
  const services = useMemo(
    () => ({
      sidebarNavigation: tools,
      devices,
      cloudWorkStatus,
      onSelectStandaloneDevice: selectStandaloneDevice,
      onOpenSettings: openSettings,
      onAddRemoteDevice: devices
        ? () => setToolDialog(<AddRemoteDeviceDialog onClose={() => setToolDialog(null)} />)
        : undefined,
      setToolDialog,
      user,
      onLogout: logout,
    }),
    [tools, devices, cloudWorkStatus, selectStandaloneDevice, user, logout]
  )
  return (
    <SidebarToolContext value={services}>
      {children}
      {dialog}
    </SidebarToolContext>
  )
}
