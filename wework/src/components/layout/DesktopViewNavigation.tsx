import { memo, useCallback, useContext, useRef, type ReactNode } from 'react'
import { SidebarUnreadReaderContext } from '@/features/workbench/workbenchContexts'
import { MailOpen } from 'lucide-react'
import { observeChildLayout, useMutationEvent } from '@wegent/collaboration/dom-events'
import { SIDEBAR_VIEWS, type SidebarView } from '@/features/dsh-runtime/dshSidebarNavigation'
import { TabsList, TabsRoot, TabsTab } from '@wegent/collaboration/controls/Tabs'
import { useOpenPendingQueue, usePendingSummary } from '@/features/notifications/usePendingQueue'
import {
  INTERACTIONS_PATH,
  INTERACTIONS_TAB_ID,
} from '@/features/notifications/RuntimeInteractionsContext'
import { defaultContentRoute } from '@/features/workspace-tabs/workspaceTabs'
import {
  isWorkspaceMenuKey,
  useOpenSidebarPage,
  type SidebarDestination,
} from '@/features/workspace-tabs/useOpenSidebarPage'
import {
  primaryWorkspaceTab,
  primaryWorkspacePage,
  workspaceTabForId,
  openPrimaryWorkspaceView,
} from '@/features/workspace-tabs/workspaceDisplayTabs'
import { switchWorkspaceView } from '@/features/workspace-tabs/switchWorkspaceView'
import { preloadWorkspaceView } from '@/features/workspace-tabs/workspaceViewModules'
import {
  AssignmentCountContext,
  useWorkspaceTabs,
} from '@/features/workspace-tabs/workspaceTabsContextValue'
import { WorkspaceTabText } from '@/features/workspace-tabs/CollaborationTabExposure'
import { SidebarCountBadge } from '@/features/workspace-tabs/SidebarCountBadge'
import { SidebarUnreadBadge } from '@/features/workspace-tabs/SidebarUnreadBadge'
import {
  useWorkbenchSidebarReminders,
  type SidebarUnread,
} from '@/features/workbench/runtimeTaskReminders'
import { useTranslation } from '@/hooks/useTranslation'
import { WORKBENCH_LAUNCHER_PORTAL_ID } from '@/components/topnav/TitlebarActionsPortal'
import {
  usePortalTargetRef,
  useWorkspaceTabPortalTargetId,
} from '@/components/topnav/workspaceTabPortalOwnership'
import { DesktopSidebarNavItem } from './DesktopSidebarPrimitives'
import { SidebarTools } from './SidebarTools'

interface Props {
  view: SidebarView | null
  action?: ReactNode
  searchAction?: ReactNode
  menuActions?: (close: () => void) => ReactNode
}

type UnreadView = keyof SidebarUnread

function supportsRead(view: SidebarView | null): view is UnreadView {
  return view === 'task' || view === 'assistant'
}

function readAction(view: UnreadView, unread: SidebarUnread, label: string) {
  const { count, markAllRead } = unread[view]
  return {
    label,
    testId: `sidebar-${view}-mark-all-read`,
    icon: MailOpen,
    disabled: count === 0,
    onSelect: markAllRead,
  }
}

function SidebarReadAction({ view, close }: { view: UnreadView; close: () => void }) {
  const { t } = useTranslation('common')
  const { unreadByView } = useWorkbenchSidebarReminders()
  const { onSelect, ...item } = readAction(view, unreadByView, t('notifications.read_all'))
  return (
    <DesktopSidebarNavItem
      {...item}
      onClick={() => {
        close()
        onSelect()
      }}
    />
  )
}

function TaskNavigationBadge() {
  const { count } = useWorkbenchSidebarReminders().unreadByView.task
  if (count <= 0) return null
  return (
    <SidebarUnreadBadge
      count={count}
      unit="tasks"
      testId="workspace-tab-task-unread-count"
      showTitle
    />
  )
}

export function AssistantNavigationBadge() {
  const { count } = useWorkbenchSidebarReminders().unreadByView.assistant
  if (count <= 0) return null
  return <SidebarUnreadBadge count={count} testId="personal-stand-in-unread-count" showTitle />
}

const CollaborationTabLabel = memo(function CollaborationTabLabel({ label }: { label: string }) {
  const count = useContext(AssignmentCountContext)
  const { t } = useTranslation('common')
  const title = count
    ? t('workbench.collaboration_assignment_count', { title: label, count })
    : undefined
  return (
    <>
      <WorkspaceTabText
        className="workspace-view-label truncate"
        exposure="entry_visible"
        data-issue-assignment-count={count}
      >
        {label}
      </WorkspaceTabText>
      <SidebarCountBadge
        count={count}
        exposure="assignment_visible"
        title={title}
        aria-label={title}
        data-testid="workspace-tab-issue-assignment-count"
      />
    </>
  )
})

function useViewPage() {
  const openPage = useOpenSidebarPage()
  const readUnread = useContext(SidebarUnreadReaderContext)
  const { t } = useTranslation('common')
  return (destination: SidebarDestination, view?: SidebarView) => {
    const showMenu = (event: React.MouseEvent | React.KeyboardEvent) => {
      const items =
        readUnread && view && supportsRead(view)
          ? [readAction(view, readUnread(), t('notifications.read_all'))]
          : undefined
      openPage(event, destination, items)
    }
    return {
      onClickCapture: (event: React.MouseEvent) => openPage(event, destination),
      onContextMenu: showMenu,
      onKeyDown: (event: React.KeyboardEvent) => {
        if (isWorkspaceMenuKey(event)) showMenu(event)
      },
    }
  }
}

const PendingViewTab = memo(function PendingViewTab({ tabId }: { tabId?: string }) {
  const { t } = useTranslation('common')
  const viewPage = useViewPage()
  const interactions = usePendingSummary()
  const projects = interactions?.projectsSupported
  const label = t('workbench.pending_view')
  const count =
    interactions && (!projects || interactions.projectCount != null) ? interactions.count : null
  const title = count ? t('interactions.tab_title_with_count', { count }) : t('interactions.title')
  return (
    <TabsTab
      appearance="surface"
      value="pending"
      {...viewPage(() => ({
        kind: 'auxiliary',
        contentRoute: INTERACTIONS_PATH,
        title: t('interactions.title'),
      }))}
      onPointerEnter={() => preloadWorkspaceView('pending')}
      onFocus={() => preloadWorkspaceView('pending')}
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
      <span className="workspace-view-label truncate">{label}</span>
      <SidebarCountBadge
        count={count}
        data-testid={`workspace-tab-pending-count-${INTERACTIONS_TAB_ID}`}
      />
    </TabsTab>
  )
})

// Measure the text even when the badge is clipped to a dot. Using its visible
// width would make the strip alternate between dots and numbers.
function fitNavigationCounts(strip: HTMLElement) {
  const available = strip.clientWidth
  if (!available) return
  const range = document.createRange()
  let required = 0
  for (const tab of strip.querySelectorAll<HTMLElement>('.workspace-view-tab')) {
    const style = getComputedStyle(tab)
    required += parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
    for (const item of tab.querySelectorAll('.workspace-view-label, .sidebar-count-badge')) {
      range.selectNodeContents(item)
      required += range.getBoundingClientRect().width
      if (item.classList.contains('sidebar-count-badge')) {
        const badge = getComputedStyle(item)
        required +=
          parseFloat(style.columnGap) +
          parseFloat(badge.paddingLeft) +
          parseFloat(badge.paddingRight)
      }
    }
  }
  strip.toggleAttribute('data-compact-counts', required > available)
}

const viewClass =
  'workspace-view-tab relative flex min-h-11 min-w-0 items-center justify-center gap-0.5 px-0.5 text-base font-medium md:min-h-10'

export function DesktopViewNavigation({ view, action, searchAction, menuActions }: Props) {
  const { t } = useTranslation('common')
  const workspace = useWorkspaceTabs()
  const launcherRef = usePortalTargetRef(
    useWorkspaceTabPortalTargetId(WORKBENCH_LAUNCHER_PORTAL_ID)
  )
  const navigation = useRef<HTMLDivElement>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  const observeNavigation = useCallback((strip: HTMLDivElement | null) => {
    stripRef.current = strip
    if (!strip) return
    const stop = observeChildLayout(strip, () => fitNavigationCounts(strip))
    return () => {
      stripRef.current = null
      stop?.()
    }
  }, [])
  useMutationEvent(
    stripRef,
    () => {
      if (stripRef.current) fitNavigationCounts(stripRef.current)
    },
    { childList: true, characterData: true, subtree: true }
  )
  const openQueue = useOpenPendingQueue()
  const viewPage = useViewPage()
  const task = primaryWorkspaceTab(workspace.tabs, 'task')
  const board = primaryWorkspaceTab(workspace.tabs, 'board')
  const select = (next: string) => {
    const destination = SIDEBAR_VIEWS.find(value => value === next)
    if (!destination) return
    switchWorkspaceView(navigation, view, destination, () => {
      if (
        next === view &&
        (!workspace.display || workspace.display.mainTabId === workspace.activeTabId)
      )
        return
      if (destination === 'pending') return openQueue()
      openPrimaryWorkspaceView(workspace, destination, true)
    })
  }
  const destinations = [
    {
      value: 'task',
      label: t('workbench.workspace_tab_task'),
      id: task?.id ?? 'fixed-task',
    },
    { value: 'assistant', label: t('workbench.assistant_view'), id: 'assistant' },
    {
      value: 'board',
      label: t('workbench.workspace_tab_board'),
      id: board?.id ?? 'fixed-board',
    },
  ] as const
  return (
    <div
      className="workspace-view-navigation flex shrink-0 flex-col gap-1 pt-0.5 md:gap-1.5 [container-type:inline-size]"
      ref={navigation}
      data-testid="desktop-view-navigation"
    >
      <div className="mx-1 flex min-h-8 items-center gap-1 pl-2 pr-0.5 [container-type:inline-size]">
        <span
          data-testid="workspace-rail-brand"
          className="truncate text-heading-sm font-semibold text-text-primary [@container(width<232px)]:text-base"
        >
          {t('workbench.brand')}
        </span>
        <span ref={launcherRef} className="contents" />
        <div
          className="ml-auto flex shrink-0 items-center gap-1"
          data-testid="desktop-sidebar-header-actions"
        >
          {searchAction}
          <SidebarTools
            placement="menu"
            view={view ?? 'task'}
            menuActions={
              supportsRead(view)
                ? close => (
                    <>
                      <SidebarReadAction view={view} close={close} />
                      {menuActions?.(close)}
                    </>
                  )
                : menuActions
            }
          />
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
          appearance="surface"
          render={<div ref={observeNavigation} />}
          data-testid="desktop-views"
          aria-label={t('workbench.workspace_tabs')}
          className="workspace-view-strip mx-1 isolate flex gap-0 text-base"
        >
          {destinations.map(({ value, label, id }) => (
            <TabsTab
              appearance="surface"
              key={value}
              value={value}
              {...viewPage(() => {
                const kind = value === 'assistant' ? 'task' : value
                return (
                  primaryWorkspacePage(workspace, value) ?? {
                    kind,
                    contentRoute: value === 'assistant' ? '/stand-in' : defaultContentRoute(kind),
                    title: label,
                  }
                )
              }, value)}
              onPointerEnter={() => preloadWorkspaceView(value)}
              onFocus={() => preloadWorkspaceView(value)}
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
              {value === 'board' ? (
                <CollaborationTabLabel label={label} />
              ) : (
                <span className="workspace-view-label truncate">{label}</span>
              )}
              {value === 'task' && <TaskNavigationBadge />}
              {value === 'assistant' && <AssistantNavigationBadge />}
            </TabsTab>
          ))}
          <PendingViewTab tabId={workspaceTabForId(workspace.tabs, INTERACTIONS_TAB_ID)?.id} />
        </TabsList>
      </TabsRoot>
      {action && <div className="sidebar-action-row">{action}</div>}
    </div>
  )
}
