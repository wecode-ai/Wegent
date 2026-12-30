import { useCallback, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  getActiveWorkspaceTabPortalOwner,
  usePortalTarget,
  registerWorkspaceTabPortalOwnerElement,
  WorkspaceTabPortalOwnerContext,
} from './workspaceTabPortalOwnership'

export const TITLEBAR_ACTIONS_PORTAL_ID = 'titlebar-actions-portal'
export const WORKSPACE_RAIL_ACTIONS_PORTAL_ID = 'workspace-rail-actions'
export const TITLEBAR_RIGHT_PANEL_PORTAL_ID = 'titlebar-right-panel-portal'
export const WORKBENCH_LAUNCHER_PORTAL_ID = 'workbench-launcher-portal'
export const WORKBENCH_MAIN_HEADER_PORTAL_ID = 'workbench-main-header-portal'
export const WORKBENCH_SIDE_HEADER_PORTAL_ID = 'workbench-side-header-portal'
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

// Scoped header targets already belong to the displayed workspace. Only global
// targets need the active navigation owner to hide inactive portals.
export function WorkbenchMainHeaderPortal({ children }: TitlebarActionsPortalProps) {
  const portalTarget = usePortalTarget(WORKBENCH_MAIN_HEADER_PORTAL_ID, false)

  return portalTarget ? createPortal(children, portalTarget) : null
}

/** Keep the same tab list inline outside the main window or when its sidebar is hidden. */
export function WorkbenchSideHeaderPortal({
  active,
  children,
}: TitlebarActionsPortalProps & { active: boolean }) {
  const target = usePortalTarget(active ? WORKBENCH_SIDE_HEADER_PORTAL_ID : null, false)
  return target ? createPortal(children, target) : children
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
