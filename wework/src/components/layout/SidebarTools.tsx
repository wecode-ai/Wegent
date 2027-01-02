import {
  openWorkspaceTool,
  type SidebarToolPlacement as Placement,
} from '@/features/workspace-tabs/workspaceTools'
import { memo, type MouseEvent, type ReactNode, useCallback, useContext, useState } from 'react'
import { useOpenSidebarPage } from '@/features/workspace-tabs/useOpenSidebarPage'
import { Ellipsis } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@wegent/collaboration/controls/Popover'
import { controlPopup } from '@wegent/collaboration/controls/recipes'
import { useCollaborationPortalTheme } from '@wegent/collaboration/theme'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useWorkspaceTabsReader } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import { cn } from '@/lib/utils'
import { DesktopSidebarNavItem } from './DesktopSidebarPrimitives'
import { SIDEBAR_HEADER_ICON_BUTTON_CLASS, STATUS_BAR_TEXT_BUTTON_CLASS } from './paneHeaderStyles'
import { DshIcon } from '@/features/dsh-runtime/DshIcon'
import {
  prefetchDshSidebarNavigation,
  type SidebarView,
  type WeworkDshSidebarNavigationItem,
} from '@/features/dsh-runtime/dshSidebarNavigation'
import { DshSidebarNavigationSurface } from '@/features/dsh-runtime/DshSidebarNavigationSurface'
import { rightWorkspaceDshSidebar } from './workspace-panels/rightWorkspaceDshSidebar'
import { SidebarToolActionsContext, useSidebarServices } from './sidebarToolContext'
import type { OpenSettingsOptions } from './desktopSidebarTypes'

function SidebarTool({
  item,
  placement,
  close,
  showLabel,
}: {
  item: WeworkDshSidebarNavigationItem
  placement: Placement
  close?: () => void
  showLabel?: boolean
}) {
  const { t } = useTranslation('common')
  const readTabs = useWorkspaceTabsReader()
  const openPage = useOpenSidebarPage()
  const actions = useContext(SidebarToolActionsContext)
  const {
    devices,
    cloudWorkStatus,
    onOpenSettings,
    onSelectStandaloneDevice,
    onAddRemoteDevice,
    activeItem,
    setToolDialog,
  } = useSidebarServices()
  const title = t(item.labelKey ?? item.id, item.label)
  const selected = activeItem === (item.activeItem ?? item.id)
  const go = (path: string) => {
    close?.()
    const tabs = readTabs?.()
    if (placement === 'list' || !tabs) navigateTo(path)
    else openWorkspaceTool(tabs, path, title)
  }

  if (item.surface === 'module') {
    // The module contract requires both a device inventory and an add-device action.
    if (!devices || !onAddRemoteDevice) return null
    return (
      <DshSidebarNavigationSurface
        item={item}
        presentation={placement === 'account' || placement === 'account-menu' ? placement : 'menu'}
        devices={devices}
        cloudWorkStatus={cloudWorkStatus}
        selected={selected}
        onOpenDialog={render => {
          close?.()
          setToolDialog(render(() => setToolDialog(null)))
        }}
        onNavigate={go}
        onOpenSettings={settingsPage => {
          close?.()
          onOpenSettings({ settingsPage: settingsPage as OpenSettingsOptions['settingsPage'] })
        }}
        onSelectStandaloneDevice={onSelectStandaloneDevice}
        onAddRemoteDevice={() => {
          close?.()
          onAddRemoteDevice()
        }}
      />
    )
  }

  const activate = (event: MouseEvent) => {
    const path = item.path
    if (path && openPage(event, () => ({ contentRoute: path, title }))) {
      close?.()
      return
    }
    if (event.type === 'contextmenu') return
    const localAction = actions?.get(item.id)
    if (localAction) {
      close?.()
      localAction()
    } else if (item.workspaceSidebarTab) {
      close?.()
      rightWorkspaceDshSidebar.openTab({ type: item.workspaceSidebarTab })
    } else if (item.path) go(item.path)
  }
  const prefetch = item.prefetch ? () => prefetchDshSidebarNavigation(item) : undefined
  const icon = (
    <DshIcon name={item.icon} aria-hidden="true" className="size-4 shrink-0 text-current" />
  )
  if (placement === 'shortcut' || placement === 'account') {
    const labeled = placement === 'account' || showLabel
    return (
      <Button
        type="button"
        variant="unstyled"
        className={cn(
          placement === 'account'
            ? STATUS_BAR_TEXT_BUTTON_CLASS
            : showLabel
              ? 'inline-flex h-7 w-max shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1.5 text-sm font-medium text-sidebar-text-secondary hover:bg-sidebar-hover hover:text-sidebar-text-primary focus-visible:outline-none keyboard:focus-visible:ring-1 keyboard:focus-visible:ring-focus max-md:h-11'
              : SIDEBAR_HEADER_ICON_BUTTON_CLASS,
          placement === 'shortcut' && !showLabel && 'max-md:hidden'
        )}
        data-testid={item.testId ?? item.id}
        aria-label={title}
        tooltip={labeled ? undefined : title}
        onClick={activate}
        onContextMenu={activate}
        onPointerEnter={prefetch}
      >
        {icon}
        {labeled && (
          <span className={placement === 'account' ? 'max-[480px]:sr-only' : undefined}>
            {title}
          </span>
        )}
      </Button>
    )
  }
  const testId = item.testId ?? `dsh-sidebar-navigation-${item.id}`
  const hasShortcut = item.placement === 'account' || item.placement === 'shortcut'
  return (
    <DesktopSidebarNavItem
      iconElement={icon}
      label={title}
      testId={placement === 'menu' && hasShortcut ? `sidebar-more-${testId}` : testId}
      selected={selected}
      onClick={activate}
      onContextMenu={activate}
      onPointerEnter={prefetch}
    />
  )
}

export function SidebarTools({
  placement,
  view,
  menuActions,
  showLabel,
  onSelect,
}: {
  placement: Placement
  view?: SidebarView
  showLabel?: boolean
  onSelect?: () => void
  menuActions?: (close: () => void) => ReactNode
}) {
  const { sidebarNavigation } = useSidebarServices()
  const [open, setOpen] = useState(false)
  const entries = sidebarNavigation.entries(placement, view)
  const menu = placement === 'menu'
  const close = useCallback(() => setOpen(false), [])
  const actions =
    (!menu || open) &&
    entries.map(item => (
      <SidebarTool
        showLabel={showLabel}
        key={item.id}
        item={item}
        placement={placement}
        close={menu ? close : onSelect}
      />
    ))
  if (!menu) return placement === 'list' ? <nav>{actions}</nav> : actions
  if (!entries.length && !menuActions) return null
  return (
    <SidebarToolsMenu
      open={open}
      onOpenChange={setOpen}
      menuActions={open && menuActions?.(close)}
      actions={actions}
    />
  )
}

const SidebarToolsMenu = memo(function SidebarToolsMenu({
  open,
  onOpenChange,
  menuActions,
  actions,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  menuActions: ReactNode
  actions: ReactNode
}) {
  const { t } = useTranslation('common')
  const theme = useCollaborationPortalTheme()
  const label = t('workbench.more_tools')
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          <Button
            variant="unstyled"
            type="button"
            className={SIDEBAR_HEADER_ICON_BUTTON_CLASS}
            data-testid="sidebar-more-tools"
            aria-label={label}
            tooltip={label}
          >
            <Ellipsis aria-hidden="true" />
          </Button>
        }
      />
      <PopoverContent
        {...theme}
        aria-label={label}
        side="bottom"
        align="end"
        sideOffset={4}
        collisionPadding={8}
        className={cn(theme.className, controlPopup, 'w-56 p-1')}
      >
        <nav className="[--color-sidebar-hover:var(--color-muted)]">
          {menuActions}
          {actions}
        </nav>
      </PopoverContent>
    </Popover>
  )
})
