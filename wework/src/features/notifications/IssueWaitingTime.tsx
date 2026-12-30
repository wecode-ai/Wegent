import { useClock } from '@wegent/collaboration/clock'
import { useTranslation } from '@/hooks/useTranslation'
import { Tooltip } from '@/components/ui/tooltip'
import type { PendingWorkRow } from './pendingWorkRows'

export function ProjectActionLabel({
  action,
  since,
}: {
  action:
    | NonNullable<PendingWorkRow['projectAction']>
    | NonNullable<PendingWorkRow['followUp']>['kind']
  since?: string | null
}) {
  const { t } = useTranslation('common')
  return action === 'idle' ? (
    <IssueWaitingTime key={since} since={since ?? null} idle />
  ) : (
    t(`interactions.project_${action}`)
  )
}

export function IssueWaitingTime({
  since,
  idle = false,
}: {
  since: string | null
  idle?: boolean
}) {
  const { t } = useTranslation('common')
  const now = useClock(Boolean(since), { resolutionMs: 60_000 })
  const start = since ? Date.parse(since) : NaN
  if (idle && (!Number.isFinite(start) || start > now))
    return <span>{t('issueParticipation.idle_unknown')}</span>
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
      label={
        t(idle ? 'issueParticipation.last_execution' : 'issueParticipation.since', {
          time: new Date(start).toLocaleString(),
        }) ?? ''
      }
      onlyWhenTruncated="not-full"
    >
      <time
        dateTime={since!}
        className={idle ? undefined : 'text-xs text-text-secondary'}
        data-testid="issue-waiting-time"
      >
        {idle && !minutes
          ? t('issueParticipation.just_finished')
          : t(idle ? 'issueParticipation.idle_duration' : 'issueParticipation.waiting_duration', {
              duration,
            })}
      </time>
    </Tooltip>
  )
}
