import { expect, test, vi } from 'vitest'
import { formatNotificationDateTime, formatNotificationTime } from './notificationTime'

test('formats local notification dates with the current day and year rules', () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(new Date(2026, 8, 10, 12))
    const today = new Date(2026, 8, 10, 9, 5, 23)
    const earlier = new Date(2026, 2, 17, 21, 5, 22)
    const previousYear = new Date(2025, 11, 31, 23, 59, 21)
    expect(formatNotificationTime(today.getTime())).toBe(
      today.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    )
    expect(formatNotificationTime(earlier.getTime())).toBe(
      earlier.toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' })
    )
    expect(formatNotificationTime(previousYear.getTime())).toBe(
      previousYear.toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
      })
    )
    expect(formatNotificationDateTime(earlier)).toBe(earlier.toLocaleString())
    expect(formatNotificationTime(0)).toBe('')
  } finally {
    vi.useRealTimers()
  }
})

test('leaves malformed notification timestamps blank', () => {
  const outOfRange = 8.64e15 + 1
  expect(formatNotificationTime(outOfRange)).toBe('')
  expect(formatNotificationDateTime(new Date(outOfRange))).toBe('')
})
