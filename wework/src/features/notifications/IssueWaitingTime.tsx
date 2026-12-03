import { useClock } from '@wegent/collaboration/clock'
import { useTranslation } from '@/hooks/useTranslation'
import { formatNotificationDateTime } from './notificationTime'

export function IssueWaitingTime({ since }: { since: string | null }) {
  const { t } = useTranslation('common')
  const now = useClock(Boolean(since), { resolutionMs: 60_000 })
  const start = since ? Date.parse(since) : NaN
  if (!Number.isFinite(start))
    return <span className="text-xs text-text-muted">{t('issueParticipation.wait_unknown')}</span>
  const minutes = Math.max(0, Math.floor((now - start) / 60_000))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor(minutes / 60)
  const duration = days
    ? t('issueParticipation.days', { count: days, hours: hours % 24 })
    : hours
      ? t('issueParticipation.hours', { count: hours, minutes: minutes % 60 })
      : t('issueParticipation.minutes', { count: minutes })
  return (
    <time
      dateTime={since!}
      title={t('issueParticipation.since', { time: formatNotificationDateTime(new Date(start)) })}
      className="text-xs text-text-secondary"
      data-testid="issue-waiting-time"
    >
      {t('issueParticipation.waiting_duration', { duration })}
    </time>
  )
}
