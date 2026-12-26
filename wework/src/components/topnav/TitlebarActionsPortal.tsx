import { useCallback, useContext, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  getActiveWorkspaceTabPortalOwner,
  getPortalTargetElement,
  getWorkspaceTabPortalTargetId,
  registerWorkspaceTabPortalOwnerElement,
  subscribeToPortalTargetIds,
  WorkspaceTabPortalOwnerContext,
} from './workspaceTabPortalOwnership'

export const TITLEBAR_ACTIONS_PORTAL_ID = 'titlebar-actions-portal'
export const TITLEBAR_RIGHT_PANEL_PORTAL_ID = 'titlebar-right-panel-portal'
export const WORKBENCH_MAIN_HEADER_PORTAL_ID = 'workbench-main-header-portal'
export const WORKBENCH_SPLIT_ACTIONS_PORTAL_ID = 'workbench-split-actions-portal'

interface TitlebarActionsPortalProps {
  children: ReactNode
}

const ACTIVE_PORTAL_STYLE = { display: 'contents' } as const
const INACTIVE_PORTAL_STYLE = { display: 'none' } as const

export function WorkspaceTabPortalOwner({
  children,
  ownerId,
}: {
  children: ReactNode
  ownerId: string
}) {
  return (
    <WorkspaceTabPortalOwnerContext.Provider value={ownerId}>
      {children}
    </WorkspaceTabPortalOwnerContext.Provider>
  )
}

export function TitlebarActionsPortal({ children }: TitlebarActionsPortalProps) {
  const portalTarget = usePortalTarget(TITLEBAR_ACTIONS_PORTAL_ID, true)

  return portalTarget ? createOwnedPortal(children, portalTarget) : null
}

export function TitlebarRightPanelPortal({ children }: TitlebarActionsPortalProps) {
  const portalTarget = usePortalTarget(TITLEBAR_RIGHT_PANEL_PORTAL_ID, true)

  return portalTarget ? createOwnedPortal(children, portalTarget) : null
}

export function WorkbenchMainHeaderPortal({ children }: TitlebarActionsPortalProps) {
  const portalTarget = usePortalTarget(WORKBENCH_MAIN_HEADER_PORTAL_ID, false)

  return portalTarget ? createOwnedPortal(children, portalTarget) : null
}

export function WorkbenchSplitActionsPortal({ children }: TitlebarActionsPortalProps) {
  const portalTarget = usePortalTarget(WORKBENCH_SPLIT_ACTIONS_PORTAL_ID, false)

  return portalTarget ? createOwnedPortal(children, portalTarget) : null
}

export function WorkbenchPaneHeaderActionsPortal({
  children,
  targetId,
}: TitlebarActionsPortalProps & { targetId: string | null }) {
  const portalTarget = usePortalTarget(targetId, true)

  return portalTarget ? createOwnedPortal(children, portalTarget) : null
}

function usePortalTarget(baseId: string | null, fallbackToGlobal: boolean) {
  const ownerId = useContext(WorkspaceTabPortalOwnerContext)
  const scopedId = baseId && ownerId ? getWorkspaceTabPortalTargetId(baseId, ownerId) : null
  const globalId = baseId && (!scopedId || fallbackToGlobal) ? baseId : null

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const ids: string[] = []
      if (scopedId) ids.push(scopedId)
      if (globalId) ids.push(globalId)
      return ids.length > 0 ? subscribeToPortalTargetIds(ids, onStoreChange) : () => {}
    },
    [scopedId, globalId]
  )

  const getSnapshot = useCallback(() => {
    if (scopedId) {
      const scopedTarget = getPortalTargetElement(scopedId)
      if (scopedTarget || !globalId) return scopedTarget
    }
    return globalId ? getPortalTargetElement(globalId) : null
  }, [scopedId, globalId])

  return useSyncExternalStore(subscribe, getSnapshot, () => null)
}

function createOwnedPortal(children: ReactNode, portalTarget: HTMLElement) {
  return createPortal(<WorkspaceTabOwnedPortal>{children}</WorkspaceTabOwnedPortal>, portalTarget)
}

function WorkspaceTabOwnedPortal({ children }: { children: ReactNode }) {
  const ownerId = useContext(WorkspaceTabPortalOwnerContext)
  const syncVisibility = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element || !ownerId) return
      return registerWorkspaceTabPortalOwnerElement(element, ownerId)
    },
    [ownerId]
  )

  if (!ownerId) return children

  const active = ownerId === getActiveWorkspaceTabPortalOwner()
  return (
    <div
      ref={syncVisibility}
      data-workspace-tab-portal-owner={ownerId}
      hidden={!active}
      style={active ? ACTIVE_PORTAL_STYLE : INACTIVE_PORTAL_STYLE}
    >
      {children}
    </div>
  )
}
