import { openWorkspaceTool } from '@/features/workspace-tabs/workspaceTools'
import { useState, type ReactNode } from 'react'
import { Ellipsis } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@wegent/collaboration/controls/Popover'
import { controlPopup } from '@wegent/collaboration/controls/recipes'
import { useCollaborationPortalTheme } from '@wegent/collaboration/theme'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useOptionalWorkspaceTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { navigateTo } from '@/lib/navigation'
import { cn } from '@/lib/utils'
import type { useDesktopSidebarModel } from './useDesktopSidebarModel'
import { DesktopSidebarNavItem } from './DesktopSidebarPrimitives'
import { SIDEBAR_HEADER_ICON_BUTTON_CLASS } from './paneHeaderStyles'
import { DshIcon } from '@/features/dsh-runtime/DshIcon'
import { prefetchDshSidebarNavigation } from '@/features/dsh-runtime/dshSidebarNavigation'
import { DshSidebarNavigationSurface } from '@/features/dsh-runtime/DshSidebarNavigationSurface'
import { rightWorkspaceDshSidebar } from './workspace-panels/rightWorkspaceDshSidebar'
import type { OpenSettingsOptions } from './desktopSidebarTypes'

type Tools = Pick<
  ReturnType<typeof useDesktopSidebarModel>,
  | 'sidebarNavigation'
  | 'devices'
  | 'cloudWorkStatus'
  | 'onOpenSettings'
  | 'onSelectStandaloneDevice'
  | 'onOpenStandaloneFolderProject'
  | 'setStandaloneRemoteDialogIntent'
  | 'setStandaloneWorkspaceDialogMode'
  | 'activeItem'
  | 't'
>
type Entries = Tools['sidebarNavigation']
type Entry = Entries[number] & { path: string }
const snapshots = new WeakMap<Entries, { shortcut?: Entry; account?: Entry; menu: Entries }>()
function toolGroups(entries: Entries) {
  const cached = snapshots.get(entries)
  if (cached) return cached
  const find = (placement: 'shortcut' | 'account') =>
    entries.find(
      (item): item is Entry =>
        item.placement === placement && item.surface !== 'module' && !!item.path
    )
  const shortcut = find('shortcut')
  const account = find('account')
  const groups = {
    shortcut,
    account,
    menu: entries.filter(item => item !== shortcut && item !== account),
  }
  snapshots.set(entries, groups)
  return groups
}

function ToolShortcut({ item, model }: { item: Entry; model: Tools }) {
  const tabs = useOptionalWorkspaceTabs()
  const name = model.t(item.labelKey ?? item.id, item.label)
  return (
    <Button
      type="button"
      variant="unstyled"
      className={SIDEBAR_HEADER_ICON_BUTTON_CLASS}
      data-testid={item.testId ?? item.id}
      aria-label={name}
      tooltip={name}
      onClick={() => (tabs ? openWorkspaceTool(tabs, item.path, name) : navigateTo(item.path))}
      onPointerEnter={item.prefetch ? () => prefetchDshSidebarNavigation(item) : undefined}
    >
      <DshIcon name={item.icon} aria-hidden="true" className="size-4" />
    </Button>
  )
}
export function SidebarAccountTools({ model }: { model: Tools }) {
  const { account } = toolGroups(model.sidebarNavigation)
  return account ? <ToolShortcut item={account} model={model} /> : null
}

export function SidebarTools({ model, compact = false }: { model: Tools; compact?: boolean }) {
  const {
    sidebarNavigation,
    devices,
    cloudWorkStatus,
    onOpenSettings,
    onSelectStandaloneDevice,
    onOpenStandaloneFolderProject,
    setStandaloneRemoteDialogIntent,
    setStandaloneWorkspaceDialogMode,
    activeItem,
    t,
  } = model
  const tabs = useOptionalWorkspaceTabs()
  const [dialog, setDialog] = useState<ReactNode>(null)
  const [open, setOpen] = useState(false)
  const theme = useCollaborationPortalTheme()
  const label = t('workbench.more_tools')
  const { shortcut, menu: overflow } = toolGroups(sidebarNavigation)
  const go = (path: string, title: string) => {
    setOpen(false)
    if (!compact || !tabs) {
      navigateTo(path)
      return
    }
    openWorkspaceTool(tabs, path, title)
  }
  const menu = (!compact || open) && (
    <nav>
      {(compact ? overflow : sidebarNavigation).map(item => {
        const title = t(item.labelKey ?? item.id, item.label)
        if (item.surface === 'module') {
          return (
            <DshSidebarNavigationSurface
              key={item.id}
              item={item}
              devices={devices}
              cloudWorkStatus={cloudWorkStatus}
              selected={activeItem === (item.activeItem ?? item.id)}
              onOpenDialog={render => {
                // A dialog must outlive the menu that transfers focus to it.
                setOpen(false)
                setDialog(render(() => setDialog(null)))
              }}
              onNavigate={path => go(path, title)}
              onOpenSettings={settingsPage =>
                onOpenSettings({
                  settingsPage: settingsPage as OpenSettingsOptions['settingsPage'],
                })
              }
              onSelectStandaloneDevice={onSelectStandaloneDevice}
              onAddRemoteDevice={() => {
                if (onOpenStandaloneFolderProject) {
                  onOpenStandaloneFolderProject('remote', 'add-device')
                } else {
                  setStandaloneRemoteDialogIntent('add-device')
                  setStandaloneWorkspaceDialogMode('remote')
                }
              }}
            />
          )
        }

        return (
          <DesktopSidebarNavItem
            key={item.id}
            iconElement={
              <DshIcon name={item.icon} aria-hidden="true" className="h-4 w-4 text-current" />
            }
            label={title}
            testId={item.testId ?? `dsh-sidebar-navigation-${item.id}`}
            selected={activeItem === (item.activeItem ?? item.id)}
            onClick={() => {
              if (item.workspaceSidebarTab) {
                setOpen(false)
                rightWorkspaceDshSidebar.openTab({ type: item.workspaceSidebarTab })
                return
              }
              if (item.path) go(item.path, title)
            }}
            onPointerEnter={item.prefetch ? () => prefetchDshSidebarNavigation(item) : undefined}
          />
        )
      })}
    </nav>
  )
  if (!compact)
    return (
      <>
        {menu}
        {dialog}
      </>
    )
  return (
    <>
      {shortcut && <ToolShortcut item={shortcut} model={model} />}
      {overflow.length > 0 && (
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
            {menu}
          </PopoverContent>
        </Popover>
      )}
      {dialog}
    </>
  )
}
