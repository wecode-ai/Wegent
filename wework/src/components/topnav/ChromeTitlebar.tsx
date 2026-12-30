import { useCurrentRoute } from '@/appLocation'
import { workspaceContentTab } from '@/features/workspace-tabs/workspaceDisplayTabs'
import { useSidebarWidth } from '@/components/layout/useResizableSidebar'
import { DesktopWindowControls } from '@/components/layout/DesktopWindowControls'
import {
  requestDesktopSidebarToggle,
  useDesktopSidebarCollapsed,
} from '@/components/layout/useDesktopSidebarCollapsed'
import { SIDEBAR_HEADER_ICON_BUTTON_CLASS } from '@/components/layout/paneHeaderStyles'
import { useUnifiedWorkspace } from '@/features/workspace-tabs/useUnifiedWorkspace'
import { useWorkspaceDisplayTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { WorkbenchLauncher } from '@/features/workspace-tabs/WorkbenchLauncher'
import { PendingPreview } from '@/features/notifications/PendingPreview'
import { usePendingSummary } from '@/features/notifications/usePendingQueue'
import { INTERACTIONS_TAB_ID } from '@/features/notifications/RuntimeInteractionsContext'
import { NotificationCenter } from '@/features/notifications/NotificationCenter'
import { cn } from '@/lib/utils'
import { isSettingsRoute } from '@/lib/navigation'
import { isDesktopRuntime, isElectronRuntime } from '@/lib/runtime-environment'
import { getPlatform } from '@/lib/platform'
import {
  WORKBENCH_LAUNCHER_PORTAL_ID,
  WORKBENCH_MAIN_HEADER_PORTAL_ID,
  WORKSPACE_RAIL_ACTIONS_PORTAL_ID,
  WORKBENCH_SIDE_HEADER_PORTAL_ID,
  TITLEBAR_ACTIONS_PORTAL_ID,
  TITLEBAR_RIGHT_PANEL_PORTAL_ID,
} from './TitlebarActionsPortal'
import { rightPanelTitlebarWidth } from './useRightPanelTitlebarRef'
import {
  getWorkspaceTabPortalTargetId,
  usePortalTarget,
  usePortalTargetRef,
} from './workspaceTabPortalOwnership'
import { TitlebarExtensionSlot } from '@extensions/titlebar'
import { MacOSTitleBarDragRegion } from '@/components/layout/MacOSTitleBarDragRegion'
import { WindowFrameControls } from '@/components/layout/WindowFrameControls'
import { ApplicationMenuButton } from './ApplicationMenuButton'
import { DshMenuActions } from '@/features/dsh-runtime/DshMenuActions'
import { PANE_HEADER_BUTTON_CLASS } from '@/components/layout/paneHeaderStyles'
import type { CSSProperties, ReactNode } from 'react'
import { useElementWidth } from '@wegent/collaboration/dom-events'
import { WorkspaceTabStrip } from '@/features/workspace-tabs/WorkspaceTabStrip'
import { useWorkspaceTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { useTranslation } from '@/hooks/useTranslation'
import { Button } from '@wegent/collaboration/markdown/Button'
import { PanelsTopLeft } from 'lucide-react'
import type { WorkspaceTab, WorkspaceTabKind } from '@/features/workspace-tabs/workspaceTabs'

interface ChromeTitlebarProps {
  beforeTabs?: ReactNode
  className?: string
  showWorkspacePortals?: boolean
  availableWorkspaceTabKinds?: readonly WorkspaceTabKind[]
}

function tabRowClassName() {
  return isDesktopRuntime() && getPlatform() !== 'mac'
    ? 'max-sm:absolute max-sm:inset-x-0 max-sm:bottom-0 max-sm:h-12 max-sm:w-full'
    : undefined
}

export function ChromeTitlebar(props: ChromeTitlebarProps) {
  const { focusedWindow } = useWorkspaceTabs()
  const unified = useUnifiedWorkspace() && !focusedWindow
  const isElectron = isElectronRuntime()
  const isDesktop = isDesktopRuntime()
  const platform = getPlatform()
  const frameControls = isElectron && (platform === 'win' || platform === 'linux') && (
    <WindowFrameControls className="relative z-chrome h-full justify-end" />
  )
  const nativeControls = (
    <>
      {' '}
      {/* macOS: traffic light spacer (left) */}
      {isDesktop && platform === 'mac' && (
        <div
          className={cn('shrink-0 self-stretch', unified ? 'w-20' : 'w-[92px]')}
          data-testid="macos-traffic-light-spacer"
        >
          <MacOSTitleBarDragRegion />
        </div>
      )}
      {/* Windows/Linux: the frameless window hides the OS menu bar, so the
          application menu is exposed through a native button instead. */}
      {isDesktop && (platform === 'win' || platform === 'linux') && <ApplicationMenuButton />}
      {isDesktop && platform !== 'mac' && (
        <div
          data-testid="compact-titlebar-drag-region"
          className="min-w-0 flex-1 self-stretch sm:hidden"
        >
          <MacOSTitleBarDragRegion />
        </div>
      )}
    </>
  )
  return (
    <div
      data-testid="chrome-titlebar"
      className={cn(
        'relative z-titlebar flex h-12 shrink-0 items-center bg-[rgb(var(--color-titlebar))] pr-2 select-none sm:max-md:h-11 md:h-[38px]',
        !unified && isDesktop && platform !== 'mac' && 'max-sm:h-24 max-sm:pb-12',
        unified && 'workspace-split-header bg-background pr-0 sm:max-md:h-12 md:h-12',
        props.className
      )}
    >
      {unified ? <WorkspaceRailHeader>{nativeControls}</WorkspaceRailHeader> : nativeControls}

      <div className={unified ? 'relative flex h-full min-w-0 flex-1 items-center' : 'contents'}>
        {focusedWindow ? (
          <>
            <FocusedTitlebar tab={focusedWindow.tab} onExpand={focusedWindow.expand} />
            {frameControls}
          </>
        ) : (
          <WorkspaceTitlebar {...props} unified={unified} frameControls={frameControls} />
        )}
      </div>
    </div>
  )
}

function FocusedTitlebar({ tab, onExpand }: { tab: WorkspaceTab; onExpand(): void }) {
  const { t } = useTranslation('common')
  const id = getWorkspaceTabPortalTargetId(WORKBENCH_MAIN_HEADER_PORTAL_ID, tab.id)
  const headerRef = usePortalTargetRef(id)
  const expandLabel = t('workbench.workspace_window_expand')
  return (
    <div className={cn('flex h-full min-w-0 flex-1 items-center', tabRowClassName())}>
      <div
        id={`workspace-tab-select-${tab.id}`}
        className="flex h-full min-w-0 flex-1 items-center px-2 text-sm font-medium text-text-primary"
      >
        <div ref={headerRef} id={id} className="peer contents" />
        <span className="electron-titlebar-drag-region hidden h-full min-w-0 flex-1 items-center peer-empty:flex">
          <span className="truncate" title={tab.title}>
            {tab.title}
          </span>
        </span>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="workspace-window-expand"
        className="electron-titlebar-interactive-region min-w-11 shrink-0"
        aria-label={expandLabel}
        tooltip={expandLabel}
        onClick={onExpand}
      >
        <PanelsTopLeft aria-hidden="true" />
        <span className="max-sm:sr-only">{expandLabel}</span>
      </Button>
    </div>
  )
}

function WorkspaceTitlebar({
  unified,
  beforeTabs,
  frameControls,
  showWorkspacePortals = true,
  availableWorkspaceTabKinds,
}: ChromeTitlebarProps & { unified: boolean; frameControls: ReactNode }) {
  const isDesktop = isDesktopRuntime()
  const [actionsWidth, actionsRef] = useElementWidth<HTMLDivElement>()
  const afterTabsPortalRef = usePortalTargetRef('titlebar-after-tabs-portal')
  const rightPanelPortalRef = usePortalTargetRef(TITLEBAR_RIGHT_PANEL_PORTAL_ID)
  const actionsPortalRef = usePortalTargetRef(TITLEBAR_ACTIONS_PORTAL_ID)
  const fixedActionsWidth = `${actionsWidth}px`

  return (
    <>
      {beforeTabs && (
        <div
          data-testid="chrome-titlebar-before-tabs"
          className="electron-titlebar-interactive-region mr-1 flex shrink-0 items-center"
        >
          {beforeTabs}
        </div>
      )}

      <WorkspaceContentHeader
        unified={unified}
        availableKinds={availableWorkspaceTabKinds}
        endInset={fixedActionsWidth}
      />
      {showWorkspacePortals && (
        <div
          data-testid="titlebar-right-workspace-zone"
          className="pointer-events-none absolute top-0 z-chrome flex h-12 items-center md:h-full"
          style={{
            right: fixedActionsWidth,
            width: 'var(--right-workspace-titlebar-width, auto)',
          }}
        >
          <div
            ref={rightPanelPortalRef}
            id={TITLEBAR_RIGHT_PANEL_PORTAL_ID}
            data-testid="titlebar-right-panel"
            className="pointer-events-auto relative flex min-w-0 flex-1 self-stretch items-center"
          >
            {isDesktop ? (
              <div data-testid="titlebar-right-panel-drag-region" className="absolute inset-0 z-0">
                <MacOSTitleBarDragRegion className="h-full w-full" />
              </div>
            ) : null}
          </div>
        </div>
      )}
      {/* Measure everything after the content header, including frame controls and edge padding. */}
      <div ref={actionsRef} className={cn('flex h-full shrink-0 items-center', unified && 'pr-2')}>
        <div
          ref={afterTabsPortalRef}
          id="titlebar-after-tabs-portal"
          data-testid="chrome-titlebar-after-tabs"
          className="electron-titlebar-interactive-region flex shrink-0 items-center"
        />
        {showWorkspacePortals && isDesktop && <TitlebarExtensionSlot />}
        <div
          data-testid="titlebar-fixed-actions"
          className="relative z-chrome flex h-full shrink-0 items-center md:gap-1"
        >
          {showWorkspacePortals && (
            <div
              ref={actionsPortalRef}
              id={TITLEBAR_ACTIONS_PORTAL_ID}
              data-testid="titlebar-actions"
              className="electron-titlebar-interactive-region pointer-events-auto flex h-full shrink-0 items-center justify-end gap-1 empty:hidden"
            />
          )}
          <div
            data-testid="titlebar-notifications"
            className={cn(
              'electron-titlebar-interactive-region flex h-full shrink-0 items-center justify-center',
              unified && 'ml-1 h-5 border-l border-border pl-1 md:gap-1'
            )}
          >
            <NotificationCenter />
          </div>
          {isDesktop && (
            <div
              data-testid="titlebar-feedback"
              className="electron-titlebar-interactive-region pointer-events-auto flex h-full shrink-0 items-center justify-center gap-1 empty:hidden"
            >
              <DshMenuActions
                location="titlebar.actions"
                buttonClassName={PANE_HEADER_BUTTON_CLASS}
              />
            </div>
          )}
        </div>
        {frameControls}
      </div>
    </>
  )
}

// Reserve enough room in the fixed-width rail for both the labeled launcher and pending preview.
const RAIL_LABELED_LAUNCHER_WITH_PREVIEW_MIN_WIDTH = 320

function WorkspaceRailHeader({ children }: { children: ReactNode }) {
  const width = useSidebarWidth()
  const multiple = useWorkspaceDisplayTabs().length > 1
  const actions = usePortalTargetRef(WORKSPACE_RAIL_ACTIONS_PORTAL_ID)
  const { activeTabId } = useWorkspaceTabs()
  const pendingSummary = usePendingSummary()
  const launcherTarget = usePortalTarget(
    getWorkspaceTabPortalTargetId(WORKBENCH_LAUNCHER_PORTAL_ID, activeTabId),
    false
  )
  const { setSidebarCollapsed } = useDesktopSidebarCollapsed()
  const sidebarCollapsed = Boolean(
    usePortalTarget(
      getWorkspaceTabPortalTargetId('collapsed-workspace-sidebar', activeTabId),
      false
    )
  )
  // Keep the tab strip anchored to the split even when the selected view hides its sidebar.
  const reserveRail = multiple || !sidebarCollapsed
  const hasPendingPreview =
    reserveRail &&
    activeTabId !== INTERACTIONS_TAB_ID &&
    Boolean(pendingSummary?.request || pendingSummary?.project)
  const compactLauncher =
    (sidebarCollapsed || !launcherTarget) &&
    (multiple || (hasPendingPreview && width < RAIL_LABELED_LAUNCHER_WITH_PREVIEW_MIN_WIDTH))
  return (
    <div
      className={cn(
        'flex h-full shrink-0 items-center gap-1 overflow-hidden pr-1',
        // Below md, reserve room for the window controls and four 44px targets in either state.
        multiple && 'max-md:min-w-[18.75rem]'
      )}
      data-testid="workspace-rail-header"
      data-sidebar-collapsed={sidebarCollapsed || undefined}
      style={{ width: reserveRail ? width : 'auto' }}
    >
      {/* Animate the split independently of the space reserved for tabs and window controls. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-0 -z-10"
        style={{ width }}
      >
        <div
          className={cn(
            'workspace-rail-surface sidebar-slide relative h-full bg-[rgb(var(--color-sidebar))]',
            sidebarCollapsed ? 'invisible w-0' : 'w-full'
          )}
        />
      </div>
      {children}
      <DesktopWindowControls
        sidebarCollapsed={sidebarCollapsed}
        buttonClassName={SIDEBAR_HEADER_ICON_BUTTON_CLASS}
        onToggleSidebar={() => {
          if (!requestDesktopSidebarToggle()) setSidebarCollapsed(!sidebarCollapsed)
        }}
      />
      <WorkbenchLauncher
        triggerTarget={sidebarCollapsed ? null : launcherTarget}
        compact={compactLauncher}
      />
      <MacOSTitleBarDragRegion className="h-full min-w-2 flex-1" />
      {reserveRail && activeTabId !== INTERACTIONS_TAB_ID && (
        <PendingPreview>
          {sidebarCollapsed && (
            <div ref={actions} className="mr-1 flex min-w-0 items-center gap-1" />
          )}
        </PendingPreview>
      )}
    </div>
  )
}

// Modal dialogs retain the tab list element as an interactive region for their
// lifetime. Keep its React ancestry stable across responsive layout changes.
function WorkspaceContentHeader({
  unified,
  availableKinds,
  endInset,
}: {
  unified: boolean
  availableKinds?: readonly WorkspaceTabKind[]
  endInset: string
}) {
  const multiple = useWorkspaceDisplayTabs().length > 1
  return (
    <div
      className={unified ? 'flex h-full min-w-0 flex-1 items-center' : 'contents'}
      data-unified-header={unified ? (multiple ? 'tabs' : 'title') : undefined}
      style={unified ? ({ '--titlebar-end-inset': endInset } as CSSProperties) : undefined}
    >
      <WorkspaceTabStrip
        unified={unified}
        availableKinds={availableKinds}
        className={unified ? (multiple ? 'min-w-24' : 'flex-none pr-0') : tabRowClassName()}
      />
      {unified && <WorkspaceTitle multiple={multiple} />}
    </div>
  )
}

function WorkspaceTitle({ multiple }: { multiple: boolean }) {
  const tabs = useWorkspaceTabs()
  const content = workspaceContentTab(tabs)
  const settingsRoute =
    useCurrentRoute(pathname => (isSettingsRoute(pathname) ? 'settings' : '')) === 'settings'
  const { t } = useTranslation('common')
  const id = getWorkspaceTabPortalTargetId(WORKBENCH_MAIN_HEADER_PORTAL_ID, content.id)
  const headerRef = usePortalTargetRef(id)
  const sideId = getWorkspaceTabPortalTargetId(WORKBENCH_SIDE_HEADER_PORTAL_ID, content.id)
  const sideHeaderRef = usePortalTargetRef(sideId)
  return (
    <>
      <div
        ref={headerRef}
        inert={Boolean(tabs.backdrop)}
        id={id}
        data-testid="workbench-main-header"
        className={cn(
          'peer flex h-full min-w-0 items-center empty:hidden',
          multiple ? 'flex-initial' : 'flex-1'
        )}
      />
      {!multiple && (
        <div
          data-testid="workspace-title"
          className="electron-titlebar-drag-region hidden min-w-0 flex-1 items-center self-stretch px-1 text-base font-medium peer-empty:flex sm:px-3"
        >
          {(settingsRoute || content.kind !== 'board') && (
            <span className="truncate">
              {settingsRoute
                ? t('workbench.settings', '设置')
                : content.contentRoute.split('?')[0] === '/stand-in'
                  ? t('workbench.assistant_view')
                  : content.title}
            </span>
          )}
        </div>
      )}
      <div
        ref={sideHeaderRef}
        inert={Boolean(tabs.backdrop)}
        id={sideId}
        data-testid="workbench-side-header"
        className="electron-titlebar-drag-region flex h-full min-w-0 shrink-0 items-center overflow-hidden border-l border-border empty:hidden"
        style={{ width: rightPanelTitlebarWidth('var(--titlebar-side-panel-width, 0px)') }}
      />
    </>
  )
}
