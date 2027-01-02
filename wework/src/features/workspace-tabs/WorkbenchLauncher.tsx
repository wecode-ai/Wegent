import { memo, useCallback, useId, useState } from 'react'
import { createPortal } from 'react-dom'
import { Boxes, Check, ChevronDown, LayoutGrid, RotateCw, Settings } from 'lucide-react'
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from '@wegent/collaboration/controls/MenuParts'
import { controlMenuTriggerDensity, controlPopup } from '@wegent/collaboration/controls/recipes'
import { useInstalledWorkbenches } from '@/features/harness-apps/useInstalledWorkbenches'
import {
  PANE_MENU_ITEM_CLASS,
  SIDEBAR_HEADER_ICON_BUTTON_CLASS,
} from '@/components/layout/paneHeaderStyles'
import { Tooltip } from '@/components/ui/tooltip'
import { harnessAppRoute } from '@/features/harness-apps/harnessAppTabs'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { useWorkspaceTabs } from './workspaceTabsContextValue'
import { openWorkspaceTool } from './workspaceTools'

export const WorkbenchLauncher = memo(function WorkbenchLauncher({
  triggerTarget,
  compact,
}: {
  triggerTarget: HTMLElement | null
  compact: boolean
}) {
  const { t } = useTranslation('common')
  const label = t('workbench.workspace_tab_workbenches')
  // Keep one menu and trigger identity while the sidebar mounts or changes ownership.
  const triggerId = useId()
  // React installs delegated events on each portal container. Move the container
  // between slots so a sidebar replacement doesn't remount the trigger.
  const [container] = useState(() => {
    const element = document.createElement('span')
    element.className = 'contents'
    return element
  })
  const placeTrigger = useCallback(
    (titlebar: HTMLSpanElement | null) => {
      if (!titlebar) return
      const slot = triggerTarget ?? titlebar
      slot.appendChild(container)
      return () => container.remove()
    },
    [container, triggerTarget]
  )
  const trigger = (
    <MenuTrigger
      id={triggerId}
      data-testid="workbench-launcher"
      aria-label={label}
      className={
        compact
          ? SIDEBAR_HEADER_ICON_BUTTON_CLASS
          : cn(
              controlMenuTriggerDensity.dense,
              'electron-titlebar-interactive-region group inline-flex shrink-0 items-center justify-center gap-1 rounded-lg px-2 text-base font-medium whitespace-nowrap text-text-secondary outline-none hover:bg-sidebar-hover hover:text-text-primary aria-expanded:bg-[rgb(var(--color-sidebar-active))] aria-expanded:text-text-primary keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus',
              'max-md:px-1 max-md:text-sm [@container(width<256px)]:px-0 [@container(width<256px)]:text-sm [@container(256px<=width<288px)]:px-1'
            )
      }
    >
      <LayoutGrid
        className={compact ? undefined : 'size-4 max-md:hidden [@container(width<276px)]:hidden'}
        aria-hidden="true"
      />
      {!compact && (
        <>
          {label}
          <ChevronDown
            className="size-3 text-text-secondary group-aria-expanded:rotate-180 max-sm:hidden [@container(width<256px)]:hidden"
            aria-hidden="true"
          />
        </>
      )}
    </MenuTrigger>
  )
  return (
    <Menu itemShortcuts={false}>
      <span className="contents" ref={placeTrigger} />
      {createPortal(
        compact && !triggerTarget ? (
          <Tooltip label={label} testId="workbench-launcher-tooltip">
            {trigger}
          </Tooltip>
        ) : (
          trigger
        ),
        container
      )}
      <MenuContent
        data-testid="workbench-launcher-menu"
        data-embedded-browser-occlusion
        aria-label={label}
        side="bottom"
        align="center"
        className={cn(controlPopup, 'flex w-[196px] flex-col overflow-hidden')}
      >
        <WorkbenchMenuItems />
      </MenuContent>
    </Menu>
  )
})

type WorkbenchMenuVariant = 'launcher' | 'new-tab' | 'compact'

// The menu mounts this content only while open. A new subscription reads installations
// made since the last visit without watching the local registry in every retained tab.
export const WorkbenchMenuItems = memo(function WorkbenchMenuItems({
  variant = 'launcher',
}: {
  variant?: WorkbenchMenuVariant
}) {
  const { t } = useTranslation('common')
  const workspace = useWorkspaceTabs()
  const installed = useInstalledWorkbenches()
  const items = <InstalledWorkbenches installed={installed} newTab={variant !== 'launcher'} />
  if (variant === 'new-tab') {
    if (installed.status === 'ready' && !installed.data?.length) return null
    return (
      <>
        <MenuSeparator />
        {items}
      </>
    )
  }
  return (
    <>
      <div
        role="presentation"
        data-testid="workbench-launcher-list"
        className="max-h-48 min-h-0 overflow-y-auto overscroll-contain [scrollbar-width:thin]"
      >
        {items}
      </div>
      <MenuSeparator className="shrink-0" />
      <MenuItem
        value="manage-workbenches"
        data-testid="workspace-tab-add-smart-app"
        className={cn(PANE_MENU_ITEM_CLASS, 'shrink-0')}
        onSelect={() =>
          openWorkspaceTool(
            workspace,
            '/sites?app_type=smart_app',
            t('workbench.workspace_tab_sites')
          )
        }
      >
        <Settings aria-hidden="true" className="size-4 shrink-0" />
        {t('workbench.smart_apps_manage')}
      </MenuItem>
    </>
  )
})

function InstalledWorkbenches({
  installed: { data, status, reload },
  newTab,
}: {
  installed: ReturnType<typeof useInstalledWorkbenches>
  newTab: boolean
}) {
  const { t } = useTranslation('common')
  const workspace = useWorkspaceTabs()
  if (status === 'error') {
    return (
      <MenuItem
        value="retry-workbenches"
        data-testid="workbench-launcher-retry"
        closeOnSelect={false}
        onSelect={() => void reload()}
        className={PANE_MENU_ITEM_CLASS}
      >
        <RotateCw aria-hidden="true" className="size-4 shrink-0" />
        {t('workbench.workbenches_retry')}
      </MenuItem>
    )
  }
  if (!data?.length) {
    return (
      <div role="status" className="px-2 py-2 text-sm text-text-secondary">
        {data ? t('workbench.workbenches_empty') : t('workbench.smart_apps_loading')}
      </div>
    )
  }
  return data.map(({ id, displayName: label }) => {
    const route = harnessAppRoute(id)
    const selected = !newTab && workspace.activeTab.contentRoute === route
    return (
      <MenuItem
        key={id}
        value={route}
        data-testid={'workspace-tab-add-smart-app-' + id}
        aria-current={selected || undefined}
        className={PANE_MENU_ITEM_CLASS}
        onSelect={() => {
          if (newTab) workspace.openTab('auxiliary', { contentRoute: route, title: label })
          else openWorkspaceTool(workspace, route, label)
        }}
      >
        <Boxes aria-hidden="true" className="size-4 shrink-0" />
        <Tooltip label={label} onlyWhenTruncated="not-full">
          <span className="min-w-0 flex-1 truncate">{label}</span>
        </Tooltip>
        {selected && <Check aria-hidden="true" className="size-4 shrink-0" />}
      </MenuItem>
    )
  })
}
