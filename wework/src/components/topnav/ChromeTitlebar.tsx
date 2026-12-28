import { NotificationCenter } from '@/features/notifications/NotificationCenter'
import { cn } from '@/lib/utils'
import { isDesktopRuntime, isElectronRuntime } from '@/lib/runtime-environment'
import { getPlatform } from '@/lib/platform'
import {
  WORKBENCH_MAIN_HEADER_PORTAL_ID,
  TITLEBAR_ACTIONS_PORTAL_ID,
  TITLEBAR_RIGHT_PANEL_PORTAL_ID,
} from './TitlebarActionsPortal'
import { getWorkspaceTabPortalTargetId, usePortalTargetRef } from './workspaceTabPortalOwnership'
import { TitlebarExtensionSlot } from '@extensions/titlebar'
import { MacOSTitleBarDragRegion } from '@/components/layout/MacOSTitleBarDragRegion'
import { WindowFrameControls } from '@/components/layout/WindowFrameControls'
import { ApplicationMenuButton } from './ApplicationMenuButton'
import { DshMenuActions } from '@/features/dsh-runtime/DshMenuActions'
import { PANE_HEADER_BUTTON_CLASS } from '@/components/layout/paneHeaderStyles'
import type { ReactNode } from 'react'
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
  const isElectron = isElectronRuntime()
  const isDesktop = isDesktopRuntime()
  const platform = getPlatform()
  return (
    <div
      data-testid="chrome-titlebar"
      className={cn(
        'relative z-titlebar flex h-12 shrink-0 items-center bg-[rgb(var(--color-titlebar))] pr-2 select-none sm:max-md:h-11 md:h-[38px]',
        isDesktop && platform !== 'mac' && 'max-sm:h-24 max-sm:pb-12',
        props.className
      )}
    >
      {/* macOS: traffic light spacer (left) */}
      {isDesktop && platform === 'mac' && (
        <div className="w-[92px] shrink-0 self-stretch" data-testid="macos-traffic-light-spacer">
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

      {focusedWindow ? (
        <FocusedTitlebar tab={focusedWindow.tab} onExpand={focusedWindow.expand} />
      ) : (
        <WorkspaceTitlebar {...props} />
      )}

      {/* Windows and Linux share the Electron window controls. */}
      {isElectron && (platform === 'win' || platform === 'linux') && (
        <div className="electron-titlebar-interactive-region relative z-chrome w-[138px] shrink-0 self-stretch">
          <WindowFrameControls className="h-full justify-end" />
        </div>
      )}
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
  beforeTabs,
  showWorkspacePortals = true,
  availableWorkspaceTabKinds,
}: ChromeTitlebarProps) {
  const isDesktop = isDesktopRuntime()
  const platform = getPlatform()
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

      <WorkspaceTabStrip
        availableKinds={availableWorkspaceTabKinds}
        className={tabRowClassName()}
      />
      <div
        ref={afterTabsPortalRef}
        id="titlebar-after-tabs-portal"
        data-testid="chrome-titlebar-after-tabs"
        className="electron-titlebar-interactive-region flex shrink-0 items-center"
      />

      {showWorkspacePortals && isDesktop && <TitlebarExtensionSlot />}
      {showWorkspacePortals && (
        <div
          data-testid="titlebar-right-workspace-zone"
          className="pointer-events-none absolute top-0 z-chrome flex h-12 items-center md:h-full"
          style={{
            right:
              isDesktop && platform === 'win'
                ? `calc(138px + ${fixedActionsWidth})`
                : isDesktop && platform === 'linux'
                  ? `calc(138px + ${fixedActionsWidth})`
                  : fixedActionsWidth,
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
      {
        <div
          ref={actionsRef}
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
            className="electron-titlebar-interactive-region flex h-full shrink-0 items-center justify-center"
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
      }
    </>
  )
}
