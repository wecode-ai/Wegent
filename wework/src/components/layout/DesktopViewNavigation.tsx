import { memo, useCallback, useContext, useRef, useState, type ReactNode } from 'react'
import { ActionMenu, type MenuPosition } from '@wegent/collaboration/controls/ActionMenu'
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
  workspaceMenuPosition,
  type SidebarDestination,
} from '@/features/workspace-tabs/useOpenSidebarPage'
import {
  primaryWorkspaceTab,
  primaryWorkspacePage,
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
import { useWorkbenchSidebarReminders } from '@/features/workbench/runtimeTaskReminders'
import { useTranslation } from '@/hooks/useTranslation'
import { WORKBENCH_LAUNCHER_PORTAL_ID } from '@/components/topnav/TitlebarActionsPortal'
import {
  usePortalTargetRef,
  useWorkspaceTabPortalTargetId,
} from '@/components/topnav/workspaceTabPortalOwnership'
import { SidebarTools } from './SidebarTools'

interface Props {
  view: SidebarView | null
  titleAction?: ReactNode
  action?: ReactNode
  searchAction?: ReactNode
  menuActions?: (close: () => void) => ReactNode
}

type ViewMenu = MenuPosition & { view: SidebarView; label: string }

function SidebarViewMenu({ menu, close }: { menu: ViewMenu; close: () => void }) {
  const { t } = useTranslation('common')
  const { unreadByView } = useWorkbenchSidebarReminders()
  const board = useContext(AssignmentCountContext)
  const pending = usePendingSummary()?.unread
  const unread = { ...unreadByView, board, pending }[menu.view]
  return (
    <ActionMenu
      hideTrigger
      ariaLabel={menu.label}
      menuTestId="sidebar-view-context-menu"
      contextMenuPosition={menu}
      onContextMenuClose={close}
      items={[
        {
          label: t('notifications.read_all'),
          testId: 'sidebar-' + menu.view + '-mark-all-read',
          icon: MailOpen,
          disabled: !unread?.count,
          onSelect: () => void unread?.markAllRead(),
        },
      ]}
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
  const count = useContext(AssignmentCountContext)?.count ?? null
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

function useViewPage(setMenu: (menu: ViewMenu) => void) {
  const openPage = useOpenSidebarPage()
  return (view: SidebarView, label: string, destination: SidebarDestination) => {
    const showMenu = (event: React.MouseEvent | React.KeyboardEvent) => {
      event.preventDefault()
      event.stopPropagation()
      setMenu({ view, label, ...workspaceMenuPosition(event.nativeEvent, event.currentTarget) })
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

const PendingViewTab = memo(function PendingViewTab({
  setMenu,
}: {
  setMenu: (menu: ViewMenu) => void
}) {
  const { t } = useTranslation('common')
  const viewPage = useViewPage(setMenu)
  const interactions = usePendingSummary()
  const projects = interactions?.projectsSupported
  const label = t('workbench.pending_view')
  const count =
    projects && interactions.projectCount == null ? null : (interactions?.unread.count ?? null)
  const title = count ? t('interactions.tab_title_with_count', { count }) : t('interactions.title')
  return (
    <TabsTab
      appearance="surface"
      value="pending"
      {...viewPage('pending', label, () => ({
        kind: 'auxiliary',
        contentRoute: INTERACTIONS_PATH,
        title: t('interactions.title'),
      }))}
      onPointerEnter={() => preloadWorkspaceView('pending')}
      onFocus={() => preloadWorkspaceView('pending')}
      type="button"
      data-testid={`workspace-tab-select-${INTERACTIONS_TAB_ID}`}
      data-tab-kind="auxiliary"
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

export function DesktopViewNavigation({
  view,
  titleAction,
  action,
  searchAction,
  menuActions,
}: Props) {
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
  const [menu, setMenu] = useState<ViewMenu | null>(null)
  const viewPage = useViewPage(setMenu)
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
        {titleAction ?? (
          <span
            data-testid="workspace-rail-brand"
            className="truncate text-heading-sm font-semibold text-text-primary [@container(width<232px)]:text-base"
          >
            {t('workbench.brand')}
          </span>
        )}
        <span ref={launcherRef} className="contents" />
        <div
          className="ml-auto flex shrink-0 items-center gap-1"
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
              {...viewPage(value, label, () => {
                const kind = value === 'assistant' ? 'task' : value
                return (
                  primaryWorkspacePage(workspace, value) ?? {
                    kind,
                    contentRoute: value === 'assistant' ? '/stand-in' : defaultContentRoute(kind),
                    title: label,
                  }
                )
              })}
              onPointerEnter={() => preloadWorkspaceView(value)}
              onFocus={() => preloadWorkspaceView(value)}
              type="button"
              data-testid={
                value === 'assistant' ? 'personal-stand-in-button' : `workspace-tab-select-${id}`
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
          <PendingViewTab setMenu={setMenu} />
        </TabsList>
      </TabsRoot>
      {menu && <SidebarViewMenu menu={menu} close={() => setMenu(null)} />}
      {action && <div className="sidebar-action-row">{action}</div>}
    </div>
  )
}
