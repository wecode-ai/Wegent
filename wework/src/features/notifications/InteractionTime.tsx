import { Tooltip } from '@/components/ui/tooltip'
import { formatNotificationTime } from './notificationTime'

export function InteractionTime({ timestamp, testId }: { timestamp: number; testId: string }) {
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime()) || timestamp <= 0) return null
  const formatted = formatNotificationTime(timestamp)
  const full = date.toLocaleString()
  return (
    <Tooltip label={full} onlyWhenTruncated={formatted === full}>
      <time
        data-testid={testId}
        className="block text-xs text-text-secondary"
        dateTime={date.toISOString()}
      >
        {formatted}
      </time>
    </Tooltip>
  )
}
