import { createContext, useContext } from 'react'
import type { PanResponderInstance } from 'react-native'

export type WorkspaceName = 'home' | 'collaboration' | 'pending'

export const WorkspaceContext = createContext<{
  active: WorkspaceName
  select: (workspace: WorkspaceName) => void
  pendingCount: string
  count: string
  setCount: (count: string) => void
} | null>(null)
export function useWorkspace() {
  return useContext(WorkspaceContext)
}

export const DrawerContext = createContext<{
  open: () => void
  showAllDevices: boolean
  toggleOfflineDevices: () => void
  refreshingDevices: boolean
  refreshDevices?: () => Promise<void>
  panHandlers: PanResponderInstance['panHandlers']
} | null>(null)
export function useDrawer() {
  return useContext(DrawerContext)
}
