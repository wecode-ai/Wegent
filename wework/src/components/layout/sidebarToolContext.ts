import { createContext, useContext, type ReactNode } from 'react'
import type { useWorkspaceTools } from '@/features/workspace-tabs/workspaceTools'
import type { DesktopSidebarProps } from './desktopSidebarTypes'

type SidebarServices = Pick<
  DesktopSidebarProps,
  | 'activeItem'
  | 'cloudWorkStatus'
  | 'onOpenSettings'
  | 'onSelectStandaloneDevice'
  | 'user'
  | 'onLogout'
> & {
  sidebarNavigation: ReturnType<typeof useWorkspaceTools>
  devices?: DesktopSidebarProps['devices']
  onAddRemoteDevice?: () => void
  setToolDialog: (dialog: ReactNode) => void
}

// Views can handle a registered tool locally without changing its global route.
export const SidebarToolActionsContext = createContext<ReadonlyMap<string, () => void> | null>(null)

export const StatusBarVisibleContext = createContext(false)
export const SidebarToolContext = createContext<SidebarServices | null>(null)

export function useSidebarServices() {
  const services = useContext(SidebarToolContext)
  if (!services) throw new Error('Sidebar tools require a sidebar host')
  return services
}
