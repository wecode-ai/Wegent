import { WorkspaceTabCloseButton } from '@/components/common/WorkspaceTabCloseButton'
import { WorkspaceTabContextMenu } from './WorkspaceTabContextMenu'
import { useNamedWorkspaceTab } from './workspaceTabTitles'
import {
  DEFAULT_AVAILABLE_KINDS,
  showUnifiedTabStrip,
  workspaceContentTab,
} from './workspaceDisplayTabs'
import { NewTabMenu, WorkspaceConnectionDialog } from './NewTabMenu'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { DshIcon } from '@/features/dsh-runtime/DshIcon'
import { resolveDshRoute } from '@/features/dsh-runtime/dshRoutes'
import {
  INTERACTIONS_PATH,
  useRuntimeInteractions,
} from '@/features/notifications/RuntimeInteractionsContext'
import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'
import { navigationShortcutKey, requestWorkspaceClose } from '@/lib/keybindings'
import { getPlatform } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { TabsList, TabsRoot, TabsTab } from '@wegent/collaboration/controls/Tabs'
import {
  updateHorizontalScrollFade,
  useMutationEvent,
  useWindowEvent,
} from '@wegent/collaboration/dom-events'
import { Bot, Boxes, CheckSquare2, CloudOff, Columns3, Pin } from 'lucide-react'
import {
  memo,
  useContext,
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
} from 'react'
import { telemetryFeatureForLocation } from '@/telemetry/routes'
import { WorkspaceTabText } from './CollaborationTabExposure'
import { WORKSPACE_TAB_LIST_ID, type WorkspaceTab, type WorkspaceTabKind } from './workspaceTabs'
import {
  AssignmentCountContext,
  useWorkspaceTabs,
  useWorkspaceTabsSession,
} from './workspaceTabsContextValue'

interface WorkspaceTabStripProps {
  unified?: boolean
  availableKinds?: readonly WorkspaceTabKind[]
  className?: string
}

function tabKindIcon(tab: WorkspaceTab, unavailable = false) {
  const pathname = tab.contentRoute.split('?', 1)[0]
  const routeIcon = resolveDshRoute(pathname)?.icon
  if (pathname.startsWith('/app/harness-')) {
    return <Boxes aria-hidden="true" className="h-4 w-4 shrink-0 opacity-75" />
  }
  if (routeIcon !== undefined) {
    return <DshIcon name={routeIcon} aria-hidden="true" className="h-4 w-4 shrink-0 opacity-75" />
  }
  if (tab.kind === 'board') {
    return <Columns3 aria-hidden="true" className="h-4 w-4 shrink-0 opacity-75" />
  }
  if (tab.kind === 'agent' || pathname === '/stand-in') {
    if (unavailable) {
      return <CloudOff aria-hidden="true" className="h-4 w-4 shrink-0 opacity-60" />
    }
    return <Bot aria-hidden="true" className="h-4 w-4 shrink-0 opacity-75" />
  }
  return <CheckSquare2 aria-hidden="true" className="h-4 w-4 shrink-0 opacity-75" />
}

interface WorkspaceTabButtonProps {
  unified: boolean
  main: boolean
  tab: WorkspaceTab
  active: boolean
  draggedTabId: string | null
  onDragStartTab: (tabId: string) => void
  onDragEndTab: () => void
  onDragOverTab: (tabId: string) => void
  agentAvailable: boolean
  onUnavailableAgent: () => void
  issueAssignmentCount: number | string | null
}

function PendingWorkspaceTabButton(props: WorkspaceTabButtonProps) {
  const interactions = useRuntimeInteractions()
  return <WorkspaceTabButton {...props} interactions={interactions} />
}

function WorkspaceTabButton({
  unified,
  main,
  tab: sourceTab,
  active,
  draggedTabId,
  onDragStartTab,
  onDragEndTab,
  onDragOverTab,
  agentAvailable,
  onUnavailableAgent,
  issueAssignmentCount,
  interactions,
}: WorkspaceTabButtonProps & { interactions?: ReturnType<typeof useRuntimeInteractions> }) {
  const tab = useNamedWorkspaceTab(sourceTab)
  const { t } = useTranslation('common')
  const { selectTab, closeTab } = useWorkspaceTabs()
  const [path, search = ''] = tab.contentRoute.split('?', 2)
  const pendingTab = path === INTERACTIONS_PATH && !main
  const collaboration = useMemo(
    () =>
      tab.kind === 'board' &&
      path === '/todo' &&
      telemetryFeatureForLocation(path, search) === 'collaboration',
    [path, search, tab.kind]
  )
  const pendingCount =
    interactions &&
    (!interactions.projectItemsSupported || interactions.pendingProjectCount != null)
      ? interactions.pending.length + (interactions.pendingProjectCount ?? 0)
      : null
  const label = main
    ? t('workbench.workspace_tab_main')
    : pendingTab
      ? t('interactions.title', '待你处理')
      : path === '/stand-in' && tab.title === t('workbench.workspace_tab_task')
        ? t('workbench.assistant_view')
        : tab.kind === 'agent'
          ? t('workbench.workspace_tab_agent', 'Wegent')
          : tab.title
  const title =
    pendingCount !== null
      ? t('interactions.tab_title_with_count', '待你处理（{{count}}）', {
          count: pendingCount,
        })
      : issueAssignmentCount !== null
        ? t('workbench.collaboration_assignment_count', {
            title: label,
            count: issueAssignmentCount,
          })
        : label
  const closeLabel = t('workbench.workspace_tab_close', '关闭 {{title}}', { title })
  const canClose = !tab.fixed && !main
  const unavailable = tab.kind === 'agent' && !agentAvailable
  const tabTitle = unavailable ? t('workbench.app_wegent_requires_cloud', '连接云端后可用') : title

  const handleDragStart = (event: DragEvent<HTMLDivElement>) => {
    onDragStartTab(tab.id)
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', tab.id)
  }
  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    if (draggedTabId && draggedTabId !== tab.id) onDragOverTab(tab.id)
  }

  return (
    <div
      data-testid={`workspace-tab-${tab.id}`}
      draggable={!tab.fixed && !main}
      onDragStart={handleDragStart}
      onDragEnd={onDragEndTab}
      onDragOver={handleDragOver}
      onAuxClick={event => {
        if (event.button === 1 && canClose) closeTab(tab.id)
      }}
      className={cn(
        'group/tab relative flex h-12 min-w-0 max-w-[min(188px,var(--workspace-tab-viewport-width,188px))] flex-none items-center text-sm transition-[background-color,color,opacity] duration-150 md:h-7',
        unified ? 'w-max rounded-lg' : 'w-36 rounded-md border border-transparent',
        // Content-sized tabs can extend a fraction past the last scrollable pixel.
        unified && canClose && 'max-md:pr-px',
        !unified && pendingCount !== null && 'w-40',
        !unified &&
          tab.fixed &&
          'max-md:w-[clamp(7rem,calc((var(--workspace-tab-viewport-width,18rem)-0.125rem)/2),9rem)]',
        tab.contentRoute.startsWith('/app/harness-') && 'smart-app-workspace-tab-enter',
        active && unified
          ? 'bg-text-primary/[0.07] text-text-primary'
          : active
            ? 'border-border/70 bg-surface text-text-primary shadow-sm wework:bg-white wework:dark:bg-white/[0.09]'
            : 'text-text-secondary hover:bg-muted hover:text-text-primary wework:hover:bg-black/[0.045] wework:dark:hover:bg-white/[0.06]',
        draggedTabId === tab.id && 'opacity-55'
      )}
    >
      <Tooltip label={tabTitle} side="bottom" onlyWhenTruncated={!unavailable}>
        <TabsTab
          appearance="surface"
          value={tab.id}
          type="button"
          id={`workspace-tab-select-${tab.id}`}
          aria-controls={`workspace-tab-content-${tab.id}`}
          data-tab-id={tab.id}
          data-workspace-tab-menu={tab.id}
          data-testid={
            main ? 'workspace-tab-select-main-workspace' : `workspace-tab-select-${tab.id}`
          }
          data-pending-question-count={pendingTab ? interactions?.pending.length : undefined}
          data-project-pending-count={
            pendingTab
              ? interactions?.projectItemsSupported
                ? (interactions.pendingProjectCount ?? undefined)
                : 0
              : undefined
          }
          data-project-count-state={
            pendingTab
              ? !interactions
                ? 'loading'
                : !interactions.projectItemsSupported
                  ? 'unsupported'
                  : interactions.pendingProjectCount == null
                    ? 'unknown'
                    : 'known'
              : undefined
          }
          data-tab-kind={tab.kind}
          data-unavailable={unavailable || undefined}
          className={cn(
            'flex h-full min-w-11 flex-1 items-center text-left outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-inset keyboard:focus-visible:ring-focus md:min-w-0',
            unified ? 'gap-2 px-2 font-medium' : 'gap-1.5 px-2.5',
            !unified && active && 'font-medium'
          )}
          onClick={() => {
            if (!active) return
            if (unavailable) onUnavailableAgent()
            else selectTab(tab.id)
          }}
        >
          {tabKindIcon(tab, unavailable)}
          <span className="flex min-w-0 items-center">
            <WorkspaceTabText
              className="truncate"
              data-workspace-tab-title=""
              exposure={collaboration ? 'entry_visible' : undefined}
            >
              {label}
            </WorkspaceTabText>
            {(pendingCount ?? issueAssignmentCount) !== null && (
              <WorkspaceTabText
                exposure={
                  collaboration &&
                  pendingCount === null &&
                  issueAssignmentCount != null &&
                  Number.parseInt(String(issueAssignmentCount), 10) > 0
                    ? 'assignment_visible'
                    : undefined
                }
                data-testid={
                  pendingCount !== null
                    ? `workspace-tab-pending-count-${tab.id}`
                    : 'workspace-tab-issue-assignment-count'
                }
                className="ml-1.5 shrink-0 rounded-full bg-text-primary/[0.07] px-1.5 text-xs font-normal tabular-nums text-text-secondary"
              >
                {pendingCount ?? issueAssignmentCount}
              </WorkspaceTabText>
            )}
          </span>
          {tab.fixed && !main ? (
            <Pin
              aria-label={t('workbench.workspace_tab_fixed', '固定标签页')}
              className="ml-auto h-3 w-3 shrink-0 opacity-55"
            />
          ) : null}
        </TabsTab>
      </Tooltip>
      {canClose ? (
        <WorkspaceTabCloseButton
          active={active}
          testId={`workspace-tab-close-${tab.id}`}
          label={closeLabel}
          onClose={() => closeTab(tab.id)}
        />
      ) : null}
    </div>
  )
}

export const WorkspaceTabStrip = memo(function WorkspaceTabStrip({
  availableKinds = DEFAULT_AVAILABLE_KINDS,
  className,
  unified = false,
}: WorkspaceTabStripProps) {
  const { t } = useTranslation('common')
  const cloud = useOptionalCloudConnection()
  const [cloudConnectionOpen, setCloudConnectionOpen] = useState(false)
  const openCloudConnection = useCallback(() => setCloudConnectionOpen(true), [])
  const agentAvailable = Boolean(cloud.isConnected && cloud.webUrl)
  const assignmentCount = useContext(AssignmentCountContext)
  const issueAssignmentCount = unified ? null : assignmentCount
  const workspace = useWorkspaceTabs()
  const { display, selectTab, closeTab, restoreClosedTab, moveTab } = workspace
  const content = workspaceContentTab(workspace)
  const [focusedTabId, setFocusedTabId] = useState<string | null>(null)
  const [draggedTabId, setDraggedTabId] = useState<string | null>(null)
  const session = useWorkspaceTabsSession()
  const availableTabs = useMemo(
    () => session.observeAvailableTabs(availableKinds),
    [session, availableKinds]
  )
  const { tabs: allowedTabs, activeTabId: availableActiveTabId } = useSyncExternalStore(
    availableTabs.subscribe,
    availableTabs.getSnapshot,
    availableTabs.getSnapshot
  )
  const visibleTabs = useMemo(() => {
    if (!unified || !display) return allowedTabs
    if (availableKinds === DEFAULT_AVAILABLE_KINDS) return display.tabs
    return display.tabs.filter(tab => availableKinds.includes(tab.kind))
  }, [allowedTabs, display, unified, availableKinds])
  const positions = useMemo(() => {
    if (display && visibleTabs === display.tabs) return display.positions
    return new Map(visibleTabs.map((tab, index) => [tab.id, index]))
  }, [display, visibleTabs])
  const visibleActiveTabId = positions.has(content.id) ? content.id : availableActiveTabId
  const rovingTabId =
    focusedTabId && positions.has(focusedTabId) ? focusedTabId : visibleActiveTabId
  const showTabs = !unified || showUnifiedTabStrip(visibleTabs)
  const revealTabIndex = positions.get(rovingTabId) ?? -1
  const stripRef = useRef<HTMLDivElement | null>(null)
  const revealTab = useCallback(
    (strip: HTMLDivElement) => {
      const width = strip.clientWidth
      if (!width) return
      strip.style.setProperty('--workspace-tab-viewport-width', `${width}px`)
      const slot = strip.children[revealTabIndex]
      const element = slot?.querySelector<HTMLElement>('[role="tab"]')
      // Measure the full slot while the Smart app button scales into view.
      const active = unified ? slot : element?.parentElement
      if (!active || element?.dataset.tabId !== rovingTabId) return
      const viewport = strip.getBoundingClientRect()
      const tab = active.getBoundingClientRect()
      if (tab.left < viewport.left) strip.scrollLeft += tab.left - viewport.left
      else if (tab.right > viewport.right) strip.scrollLeft += tab.right - viewport.right
      updateHorizontalScrollFade(strip)
    },
    [revealTabIndex, rovingTabId, unified]
  )
  useMutationEvent(
    stripRef,
    records => {
      const strip = stripRef.current
      if (!strip) return
      // Renaming a content-sized tab can shift the selected slot without resizing the strip.
      const renamed = records.some(
        record =>
          record.type === 'characterData' &&
          record.target.parentElement?.hasAttribute('data-workspace-tab-title')
      )
      if (renamed) revealTab(strip)
      else updateHorizontalScrollFade(strip)
    },
    { childList: true, subtree: unified, characterData: unified, enabled: showTabs }
  )
  const bindTabStrip = useCallback(
    (strip: HTMLDivElement | null) => {
      stripRef.current = strip
      if (!strip) return
      revealTab(strip)
      const observer = new ResizeObserver(() => revealTab(strip))
      observer.observe(strip)
      return () => {
        observer.disconnect()
        stripRef.current = null
      }
    },
    [revealTab]
  )

  const platform = getPlatform()
  useWindowEvent(
    'keydown',
    event => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey) return
      if (navigationShortcutKey(event).toLowerCase() !== 'w') return
      event.preventDefault()
      // xterm handles Ctrl+W on its textarea and sends a delete-word control code to the shell.
      if (platform === 'win') event.stopPropagation()
      if (
        event.repeat ||
        (platform !== 'linux' && requestWorkspaceClose(content, visibleTabs.length))
      )
        return
      closeTab(visibleActiveTabId)
    },
    { capture: platform === 'win' }
  )

  useWindowEvent('keydown', event => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || !event.shiftKey) return
    if (event.key.toLowerCase() === 't') {
      event.preventDefault()
      restoreClosedTab()
      return
    }
    const key = navigationShortcutKey(event)
    let tab: WorkspaceTab | undefined
    if (key === '[' || key === ']') {
      const current = positions.get(visibleActiveTabId) ?? -1
      const direction = key === '[' ? -1 : 1
      for (let step = 1; step < visibleTabs.length; step++) {
        const candidate = visibleTabs.at((current + step * direction) % visibleTabs.length)!
        if (candidate.kind !== 'agent' || agentAvailable) {
          tab = candidate
          break
        }
      }
    } else if (/^[1-9]$/.test(key)) {
      tab = visibleTabs[Number(key) - 1]
    }
    if (!tab) return
    event.preventDefault()
    if (tab.kind === 'agent' && !agentAvailable) openCloudConnection()
    else selectTab(tab.id)
  })

  return (
    <>
      <WorkspaceTabContextMenu />
      <div
        data-testid="workspace-tab-strip-container"
        className={cn('flex h-full min-w-0 flex-1 items-center px-2', className)}
      >
        <div id={WORKSPACE_TAB_LIST_ID} className="contents">
          {showTabs && (
            <TabsRoot
              value={visibleActiveTabId}
              activation="manual"
              onValueChange={(next, details) => {
                if (!next) return
                const tab = visibleTabs[positions.get(next) ?? -1]
                if (tab?.kind === 'agent' && !agentAvailable) {
                  details.cancel()
                  openCloudConnection()
                  return
                }
                selectTab(next)
              }}
              render={<div className="contents" />}
            >
              <TabsList
                appearance="surface"
                render={<div />}
                ref={bindTabStrip}
                data-testid="workspace-tab-strip"
                aria-label={t('workbench.workspace_tabs', '工作区标签页')}
                className={cn(
                  'workspace-tab-strip-scrollbar horizontal-scroll-fade flex h-full min-w-0 max-w-[calc(100%-3rem)] flex-none items-center gap-0.5 overflow-x-auto overflow-y-hidden md:max-w-[calc(100%-2rem)]',
                  unified && 'flex-initial max-w-full md:max-w-full',
                  visibleTabs.length > 1 && 'max-md:w-full'
                )}
                onScroll={event => updateHorizontalScrollFade(event.currentTarget)}
                onFocusCapture={event => {
                  if (
                    event.target instanceof HTMLElement &&
                    event.target.getAttribute('role') === 'tab'
                  ) {
                    setFocusedTabId(event.target.dataset.tabId ?? null)
                  }
                }}
                onBlurCapture={event => {
                  if (!event.currentTarget.contains(event.relatedTarget)) setFocusedTabId(null)
                }}
              >
                {visibleTabs.map((tab, index) => {
                  const TabButton =
                    !(unified && tab.id === display?.mainTabId) &&
                    tab.contentRoute.split('?', 1)[0] === INTERACTIONS_PATH
                      ? PendingWorkspaceTabButton
                      : WorkspaceTabButton
                  return (
                    <div
                      key={tab.id}
                      className={cn(
                        'flex h-full items-center',
                        unified && 'shrink-0',
                        !unified &&
                          index > 0 &&
                          !tab.fixed &&
                          visibleTabs[index - 1]?.fixed &&
                          'ml-1 border-l border-border/70 pl-1'
                      )}
                    >
                      <TabButton
                        tab={tab}
                        unified={unified}
                        main={unified && tab.id === display?.mainTabId}
                        issueAssignmentCount={
                          !unified && tab.kind === 'board' && tab.fixed
                            ? issueAssignmentCount
                            : null
                        }
                        active={tab.id === visibleActiveTabId}
                        draggedTabId={draggedTabId}
                        onDragStartTab={setDraggedTabId}
                        onDragEndTab={() => setDraggedTabId(null)}
                        onDragOverTab={targetId => {
                          if (draggedTabId) moveTab(draggedTabId, targetId)
                        }}
                        agentAvailable={agentAvailable}
                        onUnavailableAgent={openCloudConnection}
                      />
                    </div>
                  )
                })}
              </TabsList>
            </TabsRoot>
          )}
        </div>
        <NewTabMenu
          availableKinds={availableKinds}
          unified={unified}
          agentAvailable={agentAvailable}
          onUnavailableAgent={openCloudConnection}
        />
        <div className="electron-titlebar-drag-region min-w-0 flex-1 self-stretch" />
      </div>
      {cloudConnectionOpen && (
        <WorkspaceConnectionDialog onClose={() => setCloudConnectionOpen(false)} />
      )}
    </>
  )
})
