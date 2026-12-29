import type { Automation, AutomationSchedule } from '@/types/automation'
import type { useTranslation } from '@/hooks/useTranslation'

type Translate = ReturnType<typeof useTranslation>['t']

export function createScheduleFormatter(locale: string) {
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' })
  const weekday = new Intl.DateTimeFormat(locale, {
    weekday: locale.startsWith('zh') ? 'short' : 'long',
    timeZone: 'UTC',
  })
  const times = new Map<string | undefined, Intl.DateTimeFormat>()
  return {
    nextRun(item: Automation) {
      if (!item.nextRunAt) return null
      const timeZone = item.schedule.type === 'one_time' ? undefined : item.timezone
      let formatter = times.get(timeZone)
      if (!formatter) {
        formatter = new Intl.DateTimeFormat(locale, {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          timeZone,
          timeZoneName: 'short',
        })
        times.set(timeZone, formatter)
      }
      return formatter.format(new Date(item.nextRunAt))
    },
    summary(schedule: AutomationSchedule, t: Translate) {
      const summary = baseScheduleSummary(schedule, locale, t, dates, weekday)
      return schedule.type === 'cron' && schedule.workdayOnly
        ? `${summary} · ${t('todo.automation_workday_only_summary')}`
        : summary
    },
  }
}

function baseScheduleSummary(
  schedule: AutomationSchedule,
  locale: string,
  t: Translate,
  dates: Intl.DateTimeFormat,
  weekday: Intl.DateTimeFormat
): string {
  if (schedule.type === 'interval') {
    return locale.startsWith('zh')
      ? `每 ${schedule.value} ${schedule.unit === 'minutes' ? '分钟' : schedule.unit === 'hours' ? '小时' : '天'}`
      : `Every ${schedule.value} ${schedule.unit}`
  }
  if (schedule.type === 'one_time') {
    return dates.format(new Date(schedule.executeAt))
  }
  const parts = schedule.expression.trim().split(/\s+/)
  if (
    parts.length === 5 &&
    /^\d+$/.test(parts[0]) &&
    /^\d+$/.test(parts[1]) &&
    parts[2] === '*' &&
    parts[3] === '*'
  ) {
    const time = `${String(Number(parts[1])).padStart(2, '0')}:${String(Number(parts[0])).padStart(2, '0')}`
    if (parts[4] === '1-5')
      return locale.startsWith('zh') ? `周一至周五 ${time}` : `Monday–Friday ${time}`
    if (parts[4] === '*') return locale.startsWith('zh') ? `每天 ${time}` : `Daily ${time}`
    if (/^[0-7]$/.test(parts[4])) {
      const day = weekday.format(new Date(Date.UTC(2023, 0, 1 + (Number(parts[4]) % 7))))
      return t('todo.automation_weekly_at', { day, time })
    }
  }
  return t('todo.automation_custom_schedule')
}
