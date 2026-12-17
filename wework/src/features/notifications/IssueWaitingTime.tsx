import { useClock } from '@wegent/collaboration/clock'
import { useTranslation } from '@/hooks/useTranslation'
import { Tooltip } from '@/components/ui/tooltip'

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
    <Tooltip
      label={t('issueParticipation.since', { time: new Date(start).toLocaleString() }) ?? ''}
      onlyWhenTruncated="not-full"
    >
      <time
        dateTime={since!}
        className="text-xs text-text-secondary"
        data-testid="issue-waiting-time"
      >
        {t('issueParticipation.waiting_duration', { duration })}
      </time>
    </Tooltip>
  )
}
