import { memo } from 'react'
import { SidebarCountBadge } from '@/features/workspace-tabs/SidebarCountBadge'
import { useTranslation } from '@/hooks/useTranslation'

export const SidebarUnreadBadge = memo(function SidebarUnreadBadge({
  count,
  selected = false,
  unit = 'messages',
  testId,
  showTitle = false,
}: {
  count: number
  selected?: boolean
  unit?: 'tasks' | 'messages'
  testId: string
  showTitle?: boolean
}) {
  const { t } = useTranslation('common')
  const label = t(
    unit === 'tasks' ? 'workbench.project_hover_unread_count' : 'notifications.total_unread',
    { count }
  )
  return (
    <SidebarCountBadge
      count={count}
      data-testid={testId}
      aria-label={label}
      title={showTitle ? label : undefined}
      inverted={selected}
    />
  )
})
