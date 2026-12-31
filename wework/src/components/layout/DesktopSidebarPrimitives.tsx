import {
  ActionMenu,
  type ActionMenuItem,
  type MenuPosition,
} from '@wegent/collaboration/controls/ActionMenu'
import { useState } from 'react'
import { cn } from '@/lib/utils'
import {
  useOpenSidebarPage,
  type SidebarDestination,
} from '@/features/workspace-tabs/useOpenSidebarPage'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import type { LucideProps } from 'lucide-react'
import { ChevronRight } from 'lucide-react'
import type { ComponentType, MouseEventHandler, ReactNode } from 'react'

interface DesktopSidebarHeaderProps {
  actions?: ReactNode
  actionsTestId?: string
  title?: string
}

export function DesktopSidebarHeader({
  actions,
  actionsTestId,
  title = 'Wework',
}: DesktopSidebarHeaderProps) {
  return (
    <div className="mb-1 flex h-9 shrink-0 items-center justify-between gap-4 pl-2">
      <span className="min-w-0 truncate text-lg font-medium leading-6 text-[rgb(var(--color-sidebar-text-primary))]">
        {title}
      </span>
      {actions && (
        <div data-testid={actionsTestId} className="sidebar-actions">
          {actions}
        </div>
      )}
    </div>
  )
}

interface DesktopSidebarNavItemProps {
  page?: string | SidebarDestination
  menuItems?: ActionMenuItem[]
  onContextMenu?: MouseEventHandler<HTMLButtonElement>
  icon?: ComponentType<LucideProps>
  iconElement?: ReactNode
  label: string
  tooltip?: string
  badge?: ReactNode
  onClick: MouseEventHandler<HTMLButtonElement>
  disabled?: boolean
  selected?: boolean
  testId?: string
  onPointerEnter?: () => void
}

/** Renders a sidebar destination with an optional non-interactive status badge. */
export function DesktopSidebarNavItem({
  page,
  menuItems,
  onContextMenu,
  icon: Icon,
  iconElement,
  label,
  tooltip,
  badge,
  onClick,
  disabled,
  selected,
  testId,
  onPointerEnter,
}: DesktopSidebarNavItemProps) {
  const openPage = useOpenSidebarPage()
  const activate: MouseEventHandler<HTMLButtonElement> = event => {
    if (page) {
      const destination =
        typeof page === 'string' ? () => ({ contentRoute: page, title: label }) : page
      if (
        openPage(event, destination, menuItems, menuItems && testId ? testId + '-menu' : undefined)
      )
        return
    }
    if (event.type === 'contextmenu') onContextMenu?.(event)
    else onClick(event)
  }
  return (
    <ControlButton
      variant="unstyled"
      size="sm"
      type="button"
      {...(tooltip && { tooltip })}
      data-testid={testId}
      disabled={disabled}
      aria-current={selected ? 'page' : undefined}
      onClick={activate}
      onContextMenu={activate}
      onPointerEnter={onPointerEnter}
      className={cn(
        'sidebar-row workbench-icon-label w-full rounded-[10px] px-2 text-left text-base leading-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary max-md:h-11',
        selected
          ? 'bg-[rgb(var(--color-sidebar-active))] text-text-primary'
          : 'text-[rgb(var(--color-sidebar-text-primary))] hover:bg-[rgb(var(--color-sidebar-hover))]'
      )}
    >
      {iconElement ?? (Icon ? <Icon className="h-4 w-4 shrink-0 text-current" /> : null)}
      <span className="truncate" title={tooltip ? undefined : label}>
        {label}
      </span>
      {badge}
    </ControlButton>
  )
}

export function DesktopSidebarActionItem({
  action,
  menuItems: extraActions = [],
  ...item
}: DesktopSidebarNavItemProps & {
  testId: string
  action: {
    label: string
    icon: ComponentType<{ className?: string }>
    testId: string
    onSelect(): void
  }
}) {
  const Icon = action.icon
  const menuItems = [{ ...action, testId: action.testId + '-menu' }, ...extraActions]
  const [menu, setMenu] = useState<MenuPosition | null>(null)
  return (
    <div
      className="group/nav-item relative flex items-center rounded-[10px] hover:bg-[rgb(var(--color-sidebar-hover))] max-md:[&_.sidebar-row]:pr-12 md:hover:[&_.sidebar-row]:pr-9 md:focus-within:[&_.sidebar-row]:pr-9"
      onContextMenu={event => {
        event.preventDefault()
        setMenu({ left: event.clientX, top: event.clientY })
      }}
    >
      <DesktopSidebarNavItem {...item} menuItems={menuItems} />
      <ControlButton
        type="button"
        variant="ghost"
        size="icon"
        aria-label={action.label}
        tooltip={action.label}
        data-testid={action.testId}
        className="absolute right-1 size-7 max-md:size-11 md:pointer-events-none md:opacity-0 md:group-hover/nav-item:pointer-events-auto md:group-hover/nav-item:opacity-100 md:group-focus-within/nav-item:pointer-events-auto md:group-focus-within/nav-item:opacity-100"
        onClick={action.onSelect}
      >
        <Icon aria-hidden="true" className="size-4" />
      </ControlButton>
      {menu && (
        <ActionMenu
          hideTrigger
          ariaLabel={item.label}
          menuTestId={item.testId + '-menu'}
          contextMenuPosition={menu}
          onContextMenuClose={() => setMenu(null)}
          items={menuItems}
        />
      )}
    </div>
  )
}

interface DesktopSidebarSectionHeaderProps {
  children: ReactNode
  expanded: boolean
  hasContent: boolean
  iconTestId: string
  onToggle: () => void
  title: string
  toggleTestId: string
}

export function DesktopSidebarSectionHeader({
  children,
  expanded,
  hasContent,
  iconTestId,
  onToggle,
  title,
  toggleTestId,
}: DesktopSidebarSectionHeaderProps) {
  const iconVisibilityClass =
    hasContent && !expanded ? 'opacity-100' : 'opacity-0 group-hover/section:opacity-100'

  return (
    <div className="sidebar-section-heading group/section">
      <ControlButton
        variant="unstyled"
        size="sm"
        type="button"
        data-testid={toggleTestId}
        onClick={onToggle}
        aria-expanded={expanded}
        className="flex h-full min-w-0 flex-1 items-center gap-1 rounded-md text-left"
      >
        <span className="truncate">{title}</span>
        <ChevronRight
          data-testid={iconTestId}
          className={cn(
            'h-4 w-4 shrink-0 text-[rgb(var(--color-sidebar-text-muted))] transition-[opacity,transform]',
            expanded ? 'rotate-90' : 'rotate-0',
            iconVisibilityClass
          )}
        />
      </ControlButton>
      <div
        data-testid={`${toggleTestId}-actions`}
        className="sidebar-actions relative z-[70] -mr-2"
      >
        {children}
      </div>
    </div>
  )
}
