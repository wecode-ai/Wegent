import { useRef, type ReactNode } from 'react'
import type { SidebarView } from '@/features/dsh-runtime/dshSidebarNavigation'
import { TabsList, TabsRoot, TabsTab } from '@wegent/collaboration/controls/Tabs'
import { useOpenPendingQueue, usePendingSummary } from '@/features/notifications/usePendingQueue'
import { INTERACTIONS_TAB_ID } from '@/features/notifications/RuntimeInteractionsContext'
import {
  primaryWorkspaceTab,
  workspaceTabForId,
  openPrimaryWorkspaceView,
} from '@/features/workspace-tabs/workspaceDisplayTabs'
import { switchWorkspaceView } from '@/features/workspace-tabs/switchWorkspaceView'
import { useWorkspaceTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { WorkspaceTabText } from '@/features/workspace-tabs/CollaborationTabExposure'
import { SidebarCountBadge } from '@/features/workspace-tabs/SidebarCountBadge'
import { IssueAssignmentBadge } from '@/features/workspace-tabs/WorkspaceTabStrip'
import { StandInUnreadBadge } from '@/features/notifications/StandInUnreadBadge'
import { useWorkbenchSidebarReminders } from '@/features/workbench/runtimeTaskReminders'
import { useTranslation } from '@/hooks/useTranslation'
import { SidebarTools } from './SidebarTools'

interface Props {
  view: SidebarView | null
  action?: ReactNode
  searchAction?: ReactNode
  menuActions?: (close: () => void) => ReactNode
}

export function AssistantNavigationBadge() {
  const { standInUnreadCount } = useWorkbenchSidebarReminders()
  if (standInUnreadCount <= 0) return null
  return <StandInUnreadBadge count={standInUnreadCount} testId="personal-stand-in-unread-count" />
}

function PendingViewTab({ tabId }: { tabId?: string }) {
  const { t } = useTranslation('common')
  const interactions = usePendingSummary()
  const count = interactions?.count ?? 0
  const projects = interactions?.projectsSupported
  const label = t('workbench.pending_view')
  const known = interactions && (!projects || interactions.projectCount != null)
  const title = known ? t('interactions.tab_title_with_count', { count }) : t('interactions.title')
  return (
    <TabsTab
      value="pending"
      type="button"
      data-testid={`workspace-tab-select-${INTERACTIONS_TAB_ID}`}
      data-tab-kind="auxiliary"
      data-workspace-tab-menu={tabId}
      data-pending-question-count={interactions?.questionCount}
      data-project-pending-count={projects ? (interactions?.projectCount ?? undefined) : 0}
      data-project-count-state={
        !interactions
          ? 'loading'
          : !projects
            ? 'unsupported'
            : interactions.projectCount == null
              ? 'unknown'
              : 'known'
      }
      className={viewClass}
      aria-label={title}
      title={title}
      data-tooltip-label={title}
    >
      <span aria-hidden="true" className="workspace-view-underline" />
      <span className="truncate">{label}</span>
      {known && (
        <SidebarCountBadge data-testid={`workspace-tab-pending-count-${INTERACTIONS_TAB_ID}`}>
          {count}
        </SidebarCountBadge>
      )}
    </TabsTab>
  )
}

const viewClass =
  'flex min-w-0 items-center justify-center gap-1 px-0.5 text-base hover:bg-sidebar-hover md:min-h-8 [@container(width<260px)]:gap-0.5 [@container(width<260px)]:px-0 [@container(width<260px)]:text-sm'

export function DesktopViewNavigation({ view, action, searchAction, menuActions }: Props) {
  const { t } = useTranslation('common')
  const workspace = useWorkspaceTabs()
  const navigation = useRef<HTMLDivElement>(null)
  const openQueue = useOpenPendingQueue()
  const task = primaryWorkspaceTab(workspace.tabs, 'task')
  const board = primaryWorkspaceTab(workspace.tabs, 'board')
  const select = (next: string) => {
    if (
      next === view &&
      (!workspace.display || workspace.display.mainTabId === workspace.activeTabId)
    )
      return
    switchWorkspaceView(navigation, () => {
      if (next === 'pending') return openQueue()
      if (next === 'task' || next === 'board' || next === 'assistant')
        openPrimaryWorkspaceView(workspace, next, true)
    })
  }
  const destinations = [
    { value: 'task', label: t('workbench.workspace_tab_task'), id: task?.id ?? 'fixed-task' },
    { value: 'assistant', label: t('workbench.assistant_view'), id: 'assistant' },
    { value: 'board', label: t('workbench.workspace_tab_board'), id: board?.id ?? 'fixed-board' },
  ]
  return (
    <div
      className="workspace-view-navigation flex shrink-0 flex-col gap-1 pt-0.5 md:gap-1.5"
      ref={navigation}
      data-testid="desktop-view-navigation"
    >
      <div className="mx-1 flex min-h-8 items-center justify-between gap-2 pl-2 pr-0.5">
        <span
          data-testid="workspace-rail-brand"
          className="text-heading-sm font-semibold text-text-primary"
        >
          {t('workbench.brand')}
        </span>
        <div
          className="flex shrink-0 items-center gap-1"
          data-testid="desktop-sidebar-header-actions"
        >
          {searchAction}
          <SidebarTools placement="menu" view={view ?? 'task'} menuActions={menuActions} />
        </div>
      </div>
      <TabsRoot
        value={view}
        activation="manual"
        onValueChange={value => {
          if (value) select(value)
        }}
        render={<div className="contents" />}
      >
        <TabsList
          render={<div />}
          data-testid="desktop-views"
          aria-label={t('workbench.workspace_tabs')}
          className="mx-1 grid grid-cols-[minmax(0,0.65fr)_repeat(2,minmax(0,1fr))_minmax(0,1.2fr)] items-center gap-0 [container-type:inline-size]"
        >
          {destinations.map(({ value, label, id }) => (
            <TabsTab
              key={value}
              value={value}
              type="button"
              data-testid={
                value === 'assistant' ? 'personal-stand-in-button' : `workspace-tab-select-${id}`
              }
              data-workspace-tab-menu={
                value === 'board'
                  ? board?.id
                  : (task?.contentRoute.split('?')[0] === '/stand-in' ? 'assistant' : 'task') ===
                      value
                    ? task?.id
                    : undefined
              }
              data-tab-kind={value}
              data-tab-id={id}
              title={label}
              className={viewClass}
            >
              <span aria-hidden="true" className="workspace-view-underline" />
              <WorkspaceTabText
                className="truncate"
                exposure={value === 'board' ? 'entry_visible' : undefined}
              >
                {label}
              </WorkspaceTabText>
              {value === 'board' ? (
                <IssueAssignmentBadge />
              ) : value === 'assistant' ? (
                <AssistantNavigationBadge />
              ) : null}
            </TabsTab>
          ))}
          <PendingViewTab tabId={workspaceTabForId(workspace.tabs, INTERACTIONS_TAB_ID)?.id} />
        </TabsList>
      </TabsRoot>
      {action && <div className="sidebar-action-row">{action}</div>}
    </div>
  )
}
