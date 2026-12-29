import { cn } from '@/lib/utils'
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
  return (
    <ControlButton
      variant="unstyled"
      size="sm"
      type="button"
      {...(tooltip && { tooltip })}
      data-testid={testId}
      disabled={disabled}
      aria-current={selected ? 'page' : undefined}
      onClick={onClick}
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
        <span className="truncate text-xs font-medium leading-4 text-[rgb(var(--color-sidebar-text-muted))] opacity-75">
          {title}
        </span>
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
