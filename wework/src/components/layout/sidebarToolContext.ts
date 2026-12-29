import { createContext, useContext, type ReactNode } from 'react'
import type { useWorkspaceTools } from '@/features/workspace-tabs/workspaceTools'
import type { DesktopSidebarProps } from './desktopSidebarTypes'

type SidebarServices = Pick<
  DesktopSidebarProps,
  | 'activeItem'
  | 'devices'
  | 'cloudWorkStatus'
  | 'onOpenSettings'
  | 'onSelectStandaloneDevice'
  | 'onOpenSearch'
  | 'user'
  | 'onLogout'
> & {
  sidebarNavigation: ReturnType<typeof useWorkspaceTools>
  onAddRemoteDevice: () => void
  setToolDialog: (dialog: ReactNode) => void
}

export const SidebarToolContext = createContext<SidebarServices | null>(null)

export function useSidebarServices() {
  const services = useContext(SidebarToolContext)
  if (!services) throw new Error('Sidebar tools require a sidebar host')
  return services
}
