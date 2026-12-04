const time = new Intl.DateTimeFormat(undefined, {
  timeZone: 'UTC',
  hour: '2-digit',
  minute: '2-digit',
})
const monthDay = new Intl.DateTimeFormat(undefined, {
  timeZone: 'UTC',
  month: 'numeric',
  day: 'numeric',
})
const fullDate = new Intl.DateTimeFormat(undefined, {
  timeZone: 'UTC',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
})
const dateTime = new Intl.DateTimeFormat(undefined, {
  timeZone: 'UTC',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
})
const maxDateTimestamp = 8.64e15

function localWallTime(date: Date): number {
  // Read the local offset at this timestamp so existing formatters also follow time-zone changes.
  return date.getTime() - date.getTimezoneOffset() * 60_000
}

export function formatNotificationTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return ''
  const date = new Date(timestamp)
  const today = new Date()
  const local = localWallTime(date)
  if (!(Math.abs(local) <= maxDateTimestamp)) return ''
  if (date.toDateString() === today.toDateString()) {
    return time.format(local)
  }
  return (date.getFullYear() === today.getFullYear() ? monthDay : fullDate).format(local)
}

export function formatNotificationDateTime(date: Date): string {
  const local = localWallTime(date)
  return Math.abs(local) <= maxDateTimestamp ? dateTime.format(local) : ''
}
