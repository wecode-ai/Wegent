import { createContext, useContext } from 'react'
import type { PanResponderInstance } from 'react-native'
import type { Collaboration, createCollaboration } from '@/services/collaboration'
import type { DevicePickerAnchor } from './ConversationDeviceStrip'

// Both navigation stacks share the account's service without loading it on startup.
export const CollaborationServiceContext = createContext<
  ((create: typeof createCollaboration) => Collaboration) | null
>(null)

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

export interface DevicePickerRequest {
  anchor: DevicePickerAnchor | null
  onSelected: () => void
}

export const WorkbenchDockCoveredContext = createContext(false)

export const DrawerContext = createContext<{
  open: () => void
  openDevicePicker?: (request: DevicePickerRequest) => void
  showAllDevices: boolean
  toggleOfflineDevices: () => void
  refreshingDevices: boolean
  refreshDevices?: () => Promise<void>
  panHandlers: PanResponderInstance['panHandlers']
} | null>(null)
export function useDrawer() {
  return useContext(DrawerContext)
}
