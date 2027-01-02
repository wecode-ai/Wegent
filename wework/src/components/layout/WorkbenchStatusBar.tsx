import { memo, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  usePortalTarget,
  usePortalTargetRef,
} from '@/components/topnav/workspaceTabPortalOwnership'
import { DshMenuActions } from '@/features/dsh-runtime/DshMenuActions'
import { NotificationCenter } from '@/features/notifications/NotificationCenter'
import { useWorkspaceTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { StatusBarVisibleContext } from './sidebarToolContext'
import { STATUS_BAR_BUTTON_CLASS } from './paneHeaderStyles'
import { WorkbenchConnectionStatus } from './WorkbenchConnectionStatus'
import { WorkbenchAwayMode } from './WorkbenchAwayMode'
import { WorkbenchQuotaStatus } from './WorkbenchQuotaStatus'
import { ActivateQuotaContext, QuotaContext, useQuotaResources } from './workbenchQuotas'
import { WorkspaceSidebarAccount } from './DesktopSidebarAccount'
import { WorkspaceSidebarHost } from './WorkspaceSidebarHost'

const STATUS_TOOLS = 'workbench-status-tools'

interface LayoutProps {
  className: string
  ready: boolean
  children: ReactNode
}

export function WorkbenchStatusLayout({ enabled, ...props }: LayoutProps & { enabled: boolean }) {
  const { focusedWindow } = useWorkspaceTabs()
  return <WorkbenchFrame {...props} visible={enabled && !focusedWindow} />
}

// Tab metadata changes independently of the window's quota subscriptions.
const WorkbenchFrame = memo(function WorkbenchFrame({
  visible,
  ready,
  className,
  children,
}: LayoutProps & { visible: boolean }) {
  const resources = useQuotaResources(ready && visible)
  return (
    <ActivateQuotaContext value={resources.activate}>
      <QuotaContext value={resources}>
        <StatusBarVisibleContext value={visible}>
          <div data-testid="app-shell" data-status-bar={visible || undefined} className={className}>
            {children}
            {visible && <WorkbenchStatusBar />}
          </div>
        </StatusBarVisibleContext>
      </QuotaContext>
    </ActivateQuotaContext>
  )
})

// Only the active workbench supplies tools. Its device list stays available with the sidebar closed.
export function WorkbenchStatusTools() {
  const target = usePortalTarget(STATUS_TOOLS, true)
  return target
    ? createPortal(
        <WorkspaceSidebarHost>
          <WorkspaceSidebarAccount />
        </WorkspaceSidebarHost>,
        target
      )
    : null
}

const WorkbenchStatusBar = memo(function WorkbenchStatusBar() {
  const toolsRef = usePortalTargetRef(STATUS_TOOLS)
  return (
    <footer
      data-testid="workbench-status-bar"
      className="workbench-status-bar flex min-w-0 shrink-0 items-center gap-1 bg-surface px-2 text-xs leading-4 text-text-secondary select-none"
    >
      <div
        ref={toolsRef}
        data-testid="workbench-status-tools"
        className="flex shrink-0 items-center gap-1 empty:hidden max-md:gap-0"
      />
      <WorkbenchConnectionStatus />
      <WorkbenchQuotaStatus />
      <WorkbenchAwayMode />
      <div data-testid="titlebar-notifications" className="flex shrink-0 items-center">
        <NotificationCenter />
      </div>
      <div
        data-testid="titlebar-feedback"
        className="flex shrink-0 items-center gap-1 empty:hidden"
      >
        <DshMenuActions location="statusbar.actions" buttonClassName={STATUS_BAR_BUTTON_CLASS} />
      </div>
    </footer>
  )
})
