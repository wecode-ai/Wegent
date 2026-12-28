import { createContext, useContext } from 'react'
import type { createWorkspaceTabsSession } from './workspaceTabsSession'
import type { WorkspaceTab, WorkspaceTabKind } from './workspaceTabs'

export interface WorkspaceTabsContextValue {
  tabs: WorkspaceTab[]
  activeTabId: string
  activeTab: WorkspaceTab
  focusedWindow?: { tab: WorkspaceTab; expand(): void }
  openTab: (kind: WorkspaceTabKind, overrides?: Partial<WorkspaceTab>) => WorkspaceTab
  selectTab: (
    tabId: string,
    updates?: Partial<Pick<WorkspaceTab, 'title' | 'contentRoute'>>
  ) => void
  closeTab: (tabId: string) => void
  detachTab?: (tabId: string) => void
  closeOtherTabs: (tabId: string) => void
  restoreClosedTab: () => void
  moveTab: (sourceId: string, targetId: string) => void
  updateTab: (tabId: string, updates: Partial<Pick<WorkspaceTab, 'title' | 'contentRoute'>>) => void
  updateActiveTab: (updates: Partial<Pick<WorkspaceTab, 'title' | 'contentRoute'>>) => void
}

export const WorkspaceTabsSessionContext = createContext<ReturnType<
  typeof createWorkspaceTabsSession
> | null>(null)

export function useWorkspaceTabsSession() {
  const session = useContext(WorkspaceTabsSessionContext)
  if (!session) throw new Error('useWorkspaceTabsSession must be used inside WorkspaceTabsProvider')
  return session
}

export const WorkspaceTabsContext = createContext<WorkspaceTabsContextValue | null>(null)
export type WorkspaceTabActivity = (tabId: string) => boolean
export const WorkspaceTabActivityContext = createContext<WorkspaceTabActivity | null>(null)

export function useWorkspaceTabs(): WorkspaceTabsContextValue {
  const context = useContext(WorkspaceTabsContext)
  if (!context) throw new Error('useWorkspaceTabs must be used inside WorkspaceTabsProvider')
  return context
}

export function useOptionalWorkspaceTabs(): WorkspaceTabsContextValue | null {
  return useContext(WorkspaceTabsContext)
}

export function useOptionalWorkspaceTabActivity(): WorkspaceTabActivity | null {
  return useContext(WorkspaceTabActivityContext)
}
