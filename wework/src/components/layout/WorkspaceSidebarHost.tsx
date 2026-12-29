import { useMemo, useState, type ReactNode } from 'react'
import { useAuth } from '@/features/auth/useAuth'
import { useExperimentalFeaturesEnabled } from '@/features/experimental-features/useExperimentalFeaturesEnabled'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useWorkspaceTools } from '@/features/workspace-tabs/workspaceTools'
import { navigateTo } from '@/lib/navigation'
import type { OpenSettingsOptions } from './desktopSidebarTypes'
import { SidebarToolContext } from './sidebarToolContext'

function openSettings(options?: OpenSettingsOptions) {
  const page = options?.settingsPage
  navigateTo(page ? `/settings/${page}` : '/settings')
}

// Split panes without a task list still own a workspace and its device inventory.
export function WorkspaceSidebarHost({ children }: { children: ReactNode }) {
  const { state, cloudWorkStatus, selectStandaloneDevice } = useWorkbench()
  const { logout } = useAuth()
  const tools = useWorkspaceTools(useExperimentalFeaturesEnabled())
  const [dialog, setToolDialog] = useState<ReactNode>(null)
  const { devices, user } = state
  const services = useMemo(
    () => ({
      sidebarNavigation: tools,
      devices,
      cloudWorkStatus,
      onSelectStandaloneDevice: selectStandaloneDevice,
      onOpenSettings: openSettings,
      onAddRemoteDevice: () => navigateTo('/settings/connections?addDevice=1'),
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
