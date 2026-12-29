import { openWorkspaceTool } from '@/features/workspace-tabs/workspaceTools'
import { useMemo, useState } from 'react'
import { Ellipsis, Search } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@wegent/collaboration/controls/Popover'
import { controlPopup } from '@wegent/collaboration/controls/recipes'
import { useCollaborationPortalTheme } from '@wegent/collaboration/theme'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useOptionalWorkspaceTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import { cn } from '@/lib/utils'
import { DesktopSidebarAccount } from './DesktopSidebarAccount'
import { DesktopSidebarNavItem } from './DesktopSidebarPrimitives'
import { SIDEBAR_HEADER_ICON_BUTTON_CLASS } from './paneHeaderStyles'
import { DshIcon } from '@/features/dsh-runtime/DshIcon'
import {
  prefetchDshSidebarNavigation,
  type WeworkDshSidebarNavigationItem,
} from '@/features/dsh-runtime/dshSidebarNavigation'
import { DshSidebarNavigationSurface } from '@/features/dsh-runtime/DshSidebarNavigationSurface'
import { rightWorkspaceDshSidebar } from './workspace-panels/rightWorkspaceDshSidebar'
import { useSidebarServices } from './sidebarToolContext'
import type { OpenSettingsOptions } from './desktopSidebarTypes'

type Placement = 'list' | 'menu' | 'account' | 'shortcut'

function SidebarTool({
  item,
  placement,
  close,
}: {
  item: WeworkDshSidebarNavigationItem
  placement: Placement
  close?: () => void
}) {
  const { t } = useTranslation('common')
  const tabs = useOptionalWorkspaceTabs()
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
    if (placement === 'list' || !tabs) navigateTo(path)
    else openWorkspaceTool(tabs, path, title)
  }

  if (item.surface === 'module') {
    return (
      <DshSidebarNavigationSurface
        item={item}
        presentation={placement === 'account' ? 'account' : 'menu'}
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

  const activate = () => {
    if (item.workspaceSidebarTab) {
      close?.()
      rightWorkspaceDshSidebar.openTab({ type: item.workspaceSidebarTab })
    } else if (item.path) go(item.path)
  }
  const prefetch = item.prefetch ? () => prefetchDshSidebarNavigation(item) : undefined
  const icon = <DshIcon name={item.icon} aria-hidden="true" className="size-4 text-current" />
  if (placement === 'shortcut' || placement === 'account') {
    return (
      <Button
        type="button"
        variant="unstyled"
        className={SIDEBAR_HEADER_ICON_BUTTON_CLASS}
        data-testid={item.testId ?? item.id}
        aria-label={title}
        tooltip={title}
        onClick={activate}
        onPointerEnter={prefetch}
      >
        {icon}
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
      onPointerEnter={prefetch}
    />
  )
}

export function SidebarTools({ placement }: { placement: Placement }) {
  const { sidebarNavigation, onOpenSearch } = useSidebarServices()
  const { t } = useTranslation('common')
  const [open, setOpen] = useState(false)
  const theme = useCollaborationPortalTheme()
  const entries = useMemo(() => {
    if (placement === 'menu' || placement === 'list') return sidebarNavigation
    const pinned = sidebarNavigation.filter(item => item.placement === placement)
    if (placement === 'account')
      pinned.sort((a, b) => (a.accountOrder ?? 100) - (b.accountOrder ?? 100))
    return pinned
  }, [sidebarNavigation, placement])
  const menu = placement === 'menu'
  const close = () => setOpen(false)
  const actions =
    (!menu || open) &&
    entries.map(item => (
      <SidebarTool
        key={item.id}
        item={item}
        placement={placement}
        close={menu ? close : undefined}
      />
    ))
  if (!menu) return placement === 'list' ? <nav>{actions}</nav> : actions
  if (!entries.length && !onOpenSearch) return null
  const label = t('workbench.more_tools')
  return (
    <Popover open={open} onOpenChange={setOpen}>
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
        <nav>
          {onOpenSearch && (
            <DesktopSidebarNavItem
              icon={Search}
              label={t('workbench.search')}
              testId="sidebar-more-search"
              onClick={() => {
                close()
                onOpenSearch()
              }}
            />
          )}
          {actions}
        </nav>
      </PopoverContent>
    </Popover>
  )
}

export function WorkspaceSidebarAccount() {
  const { user, onOpenSettings, onLogout } = useSidebarServices()
  return (
    <DesktopSidebarAccount
      user={user}
      onOpenSettings={onOpenSettings}
      onLogout={onLogout}
      trailingActions={<SidebarTools placement="account" />}
    />
  )
}
