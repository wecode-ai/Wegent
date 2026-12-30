import { memo } from 'react'
import { SidebarCountBadge } from '@/features/workspace-tabs/SidebarCountBadge'
import { useTranslation } from '@/hooks/useTranslation'

export const SidebarUnreadBadge = memo(function SidebarUnreadBadge({
  count,
  selected = false,
  unit = 'messages',
  testId,
}: {
  count: number
  selected?: boolean
  unit?: 'tasks' | 'messages'
  testId: string
}) {
  const { t } = useTranslation('common')
  return (
    <SidebarCountBadge
      count={count > 99 ? '99+' : count}
      data-testid={testId}
      aria-label={t(
        unit === 'tasks' ? 'workbench.project_hover_unread_count' : 'notifications.total_unread',
        { count }
      )}
      inverted={selected}
    />
  )
})
