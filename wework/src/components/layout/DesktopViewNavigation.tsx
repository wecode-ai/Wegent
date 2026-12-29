import { type ReactNode } from 'react'
import type { SidebarView } from '@/features/dsh-runtime/dshSidebarNavigation'
import { TabsList, TabsRoot, TabsTab } from '@wegent/collaboration/controls/Tabs'
import { useOpenPendingQueue, usePendingSummary } from '@/features/notifications/usePendingQueue'
import { INTERACTIONS_TAB_ID } from '@/features/notifications/RuntimeInteractionsContext'
import {
  primaryWorkspaceTab,
  workspaceTabForId,
  openPrimaryWorkspaceView,
} from '@/features/workspace-tabs/workspaceDisplayTabs'
import { useWorkspaceTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { WorkspaceTabText } from '@/features/workspace-tabs/CollaborationTabExposure'
import { IssueAssignmentBadge } from '@/features/workspace-tabs/WorkspaceTabStrip'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { SidebarTools } from './SidebarTools'

interface Props {
  view: SidebarView | null
  action?: ReactNode
  headerActions?: ReactNode
  menuActions?: (close: () => void) => ReactNode
  assistantBadge?: ReactNode
}

function PendingViewTab({ selected, tabId }: { selected: boolean; tabId?: string }) {
  const { t } = useTranslation('common')
  const interactions = usePendingSummary()
  const count = interactions?.count ?? 0
  const projects = interactions?.projectsSupported
  const label = t('workbench.pending_view')
  const known = interactions && (!projects || interactions.projectCount != null)
  const title = known ? t('interactions.tab_title_with_count', { count }) : t('interactions.title')
  return (
    <TabsTab
      appearance="surface"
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
      className={cn(viewClass(selected), '[anchor-name:--pending-tab]')}
      aria-label={title}
      title={title}
      data-tooltip-label={title}
    >
      <span className="whitespace-nowrap">{label}</span>
      {known && (
        <span
          data-testid={`workspace-tab-pending-count-${INTERACTIONS_TAB_ID}`}
          className={cn(
            'shrink-0 rounded-full px-1.5 text-xs tabular-nums',
            count ? 'bg-text-primary text-background' : 'bg-text-primary/[0.07] text-text-secondary'
          )}
        >
          {count}
        </span>
      )}
    </TabsTab>
  )
}

function viewClass(selected: boolean) {
  return cn(
    'flex h-8 min-w-0 items-center justify-center gap-1 rounded-[10px] px-1 text-base keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-inset keyboard:focus-visible:ring-focus',
    selected
      ? 'bg-[rgb(var(--color-sidebar-active))] font-medium text-text-primary'
      : 'text-text-secondary hover:bg-sidebar-hover hover:text-text-primary'
  )
}

export function DesktopViewNavigation({
  view,
  action,
  headerActions,
  menuActions,
  assistantBadge,
}: Props) {
  const { t } = useTranslation('common')
  const workspace = useWorkspaceTabs()
  const openQueue = useOpenPendingQueue()
  const task = primaryWorkspaceTab(workspace.tabs, 'task')
  const board = primaryWorkspaceTab(workspace.tabs, 'board')
  const select = (next: string) => {
    if (next === view) return
    if (next === 'pending') return openQueue()
    if (next === 'task' || next === 'board' || next === 'assistant')
      openPrimaryWorkspaceView(workspace, next, true)
  }
  const destinations = [
    { value: 'task', label: t('workbench.workspace_tab_task'), id: task?.id ?? 'fixed-task' },
    { value: 'assistant', label: t('workbench.assistant_view'), id: 'assistant' },
    { value: 'board', label: t('workbench.workspace_tab_board'), id: board?.id ?? 'fixed-board' },
  ]
  return (
    <div
      className="flex shrink-0 flex-col gap-1 px-1 pb-1 pt-0.5 md:gap-1.5"
      data-testid="desktop-view-navigation"
    >
      <TabsRoot
        value={view}
        activation="manual"
        onValueChange={value => {
          if (value) select(value)
        }}
        render={<div className="contents" />}
      >
        <TabsList
          appearance="surface"
          render={<div />}
          data-testid="desktop-views"
          aria-label={t('workbench.workspace_tabs')}
          className="grid grid-cols-[repeat(2,minmax(0,1fr))_minmax(min-content,1.2fr)_minmax(min-content,1.5fr)] items-center gap-0"
        >
          {destinations.map(({ value, label, id }) => (
            <TabsTab
              appearance="surface"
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
              className={viewClass(view === value)}
            >
              <WorkspaceTabText
                className="truncate"
                exposure={value === 'board' ? 'entry_visible' : undefined}
              >
                {label}
              </WorkspaceTabText>
              {value === 'board' ? (
                <IssueAssignmentBadge />
              ) : value === 'assistant' ? (
                assistantBadge
              ) : null}
            </TabsTab>
          ))}
          <PendingViewTab
            selected={view === 'pending'}
            tabId={workspaceTabForId(workspace.tabs, INTERACTIONS_TAB_ID)?.id}
          />
        </TabsList>
      </TabsRoot>
      {(action || headerActions || menuActions) && (
        <div className="flex min-h-9 min-w-0 items-center justify-end gap-1 pl-1 pr-0.5 text-text-primary [&_.sidebar-row]:gap-3 [&_.sidebar-row]:font-semibold">
          {action}
          <div
            className="flex shrink-0 items-center gap-1"
            data-testid="desktop-sidebar-header-actions"
          >
            {headerActions}
            <SidebarTools placement="shortcut" view={view ?? 'task'} />
            <SidebarTools
              placement="menu"
              view={view ?? 'task'}
              searchVisible={view === 'task' || view === null}
              menuActions={menuActions}
            />
          </div>
        </div>
      )}
    </div>
  )
}
