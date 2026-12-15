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
    <span
      data-testid={testId}
      aria-label={t('notifications.total_unread', { count })}
      className={`ml-auto shrink-0 min-w-5 rounded-full px-1.5 text-center text-xs tabular-nums ${selected ? 'bg-background text-text-primary' : 'bg-text-primary text-background'}`}
    >
      {count > 99 ? '99+' : count}
    </span>
  )
}
