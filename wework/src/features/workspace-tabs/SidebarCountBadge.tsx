import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'
import { WorkspaceTabText } from './CollaborationTabExposure'

type SidebarCountBadgeProps = Pick<
  ComponentProps<typeof WorkspaceTabText>,
  'exposure' | 'title' | 'aria-label'
> & {
  'data-testid': string
  count: number | `${number}+` | null
  inverted?: boolean
}

export function SidebarCountBadge({ count, inverted, ...props }: SidebarCountBadgeProps) {
  if (count == null) return null
  const value = typeof count === 'number' ? count : Number(count.slice(0, -1))
  if (value <= 0) return null
  return (
    <WorkspaceTabText
      {...props}
      className={cn(
        'sidebar-count-badge inline-flex min-w-6 shrink-0 items-center justify-center whitespace-nowrap rounded-full px-1 text-xs font-normal tabular-nums [@container(width<260px)]:px-0.5',
        inverted
          ? 'bg-background text-text-primary'
          : 'bg-sidebar-text-primary/[0.07] text-sidebar-text-secondary'
      )}
    >
      {value > 99 ? '99+' : count}
    </WorkspaceTabText>
  )
}
