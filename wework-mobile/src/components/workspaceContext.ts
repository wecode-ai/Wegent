import { createContext, useContext } from 'react'
import type { PanResponderInstance } from 'react-native'

export const WorkspaceContext = createContext<{
  collaboration: boolean
  select: (collaboration: boolean) => void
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
