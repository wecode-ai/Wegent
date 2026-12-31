import { Activity, type ReactNode, type Ref } from 'react'
import { INTERACTIONS_PATH } from '@/features/notifications/RuntimeInteractionsContext'
import type { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { cn } from '@/lib/utils'
import type { User } from '@/types/api'
import type { WorkspaceTab } from './workspaceTabs'

export interface WorkspaceRouteProps {
  active: boolean
  lifecycleStore: RuntimeTaskLifecycleStore
  onOpenWeworkForAppshot?: () => void
  onWorkbenchStartupReadyChange?: (ready: boolean) => void
  services: WorkbenchServices
  settingsRoute?: string
  tab: WorkspaceTab
  user: User
}

// Activity defers updates to hidden children. Commit panel identity and
// accessibility with the selection, even when its contents are suspended.
export function WorkspacePanel({
  tab,
  active,
  backdrop = false,
  keepAlive = false,
  appLayout = false,
  panelRef,
  children,
}: {
  tab: WorkspaceTab
  active: boolean
  backdrop?: boolean
  keepAlive?: boolean
  appLayout?: boolean
  panelRef?: Ref<HTMLDivElement>
  children: ReactNode
}) {
  return (
    <div
      ref={panelRef}
      data-workspace-backdrop={backdrop || undefined}
      className={cn(
        'h-full min-h-0 min-w-0 overflow-hidden',
        backdrop ? 'pointer-events-none absolute inset-0 isolate' : 'relative',
        appLayout && 'flex',
        !active && !backdrop && 'hidden',
        active && tab.contentRoute.startsWith(INTERACTIONS_PATH) && 'z-chrome'
      )}
      data-testid={`workspace-tab-content-${tab.id}`}
      data-workspace-tab-content={tab.id}
      id={`workspace-tab-content-${tab.id}`}
      role="tabpanel"
      aria-label={tab.title}
      tabIndex={active ? 0 : -1}
      inert={!active}
      aria-hidden={!active}
    >
      <Activity mode={active || backdrop || keepAlive ? 'visible' : 'hidden'}>{children}</Activity>
    </div>
  )
}
