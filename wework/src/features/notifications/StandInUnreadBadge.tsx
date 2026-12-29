import { SidebarCountBadge } from '@/features/workspace-tabs/SidebarCountBadge'
import { useTranslation } from '@/hooks/useTranslation'

export function StandInUnreadBadge({
  count,
  selected = false,
  testId,
}: {
  count: number
  selected?: boolean
  testId: string
}) {
  const { t } = useTranslation('common')
  return (
    <SidebarCountBadge
      data-testid={testId}
      aria-label={t('notifications.total_unread', { count })}
      inverted={selected}
    >
      {count > 99 ? '99+' : count}
    </SidebarCountBadge>
  )
}
