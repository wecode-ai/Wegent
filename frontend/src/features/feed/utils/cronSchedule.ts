// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Cron schedule helpers for the schedule picker.
 * Pure functions that convert between cron expressions and the picker
 * schedule state, validate expressions and preview upcoming runs.
 */
import { CronExpressionParser } from 'cron-parser'

export type FrequencyType = 'hourly' | 'daily' | 'weekly' | 'monthly' | 'custom'

export interface ScheduleState {
  frequency: FrequencyType
  hours: number[] // Changed from hour: number to support multi-select
  minutes: number[] // Changed from minute: number to support multi-select
  weekdays: number[]
  monthDay: number
  hourlyInterval: number
  customExpression: string
}

// A cron field made only of plain numbers, e.g. "9" or "9,12,18"
const CRON_NUMBER_LIST = /^\d+(?:,\d+)*$/

/**
 * Parse comma-separated values or single value to number array
 */
export function parseMultiValues(value: string): number[] {
  if (value === '*') return []
  return value
    .split(',')
    .map(v => parseInt(v.trim()))
    .filter(v => !isNaN(v))
}

/**
 * Parse cron expression to schedule state
 */
export function parseCronExpression(expression: string): ScheduleState {
  const defaultState: ScheduleState = {
    frequency: 'daily',
    hours: [9],
    minutes: [0],
    weekdays: [1], // Monday
    monthDay: 1,
    hourlyInterval: 2,
    customExpression: expression,
  }

  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) {
    return { ...defaultState, frequency: 'custom' }
  }

  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts

  // Presets only hold minute lists and run every month; steps, ranges or a
  // month restriction must stay custom so they are not rewritten on edit.
  if (!CRON_NUMBER_LIST.test(minute) || month !== '*') {
    return { ...defaultState, frequency: 'custom' }
  }

  // Parse minutes (support multi-value like "0,15,30")
  const minuteValues = parseMultiValues(minute)
  const parsedMinutes = minuteValues.length > 0 ? minuteValues : [0]

  // Hourly pattern: "M */N * * *" or "M * * * *"
  if (/^\*(?:\/\d+)?$/.test(hour)) {
    const interval = hour === '*' ? 1 : parseInt(hour.slice(2))
    if (!isNaN(interval) && dayOfMonth === '*' && dayOfWeek === '*') {
      return {
        ...defaultState,
        frequency: 'hourly',
        hourlyInterval: interval,
        minutes: parsedMinutes,
      }
    }
  }

  if (!CRON_NUMBER_LIST.test(hour)) {
    return { ...defaultState, frequency: 'custom' }
  }

  // Parse hours (support multi-value like "9,12,18")
  const hourValues = parseMultiValues(hour)
  const parsedHours = hourValues.length > 0 ? hourValues : [9]

  // Weekly pattern: "M H * * D" or "M H * * D,D,D"
  if (dayOfMonth === '*' && CRON_NUMBER_LIST.test(dayOfWeek)) {
    const weekdayValues = dayOfWeek
      .split(',')
      .map(d => parseInt(d))
      .filter(d => !isNaN(d))
    if (weekdayValues.length > 0) {
      return {
        ...defaultState,
        frequency: 'weekly',
        hours: parsedHours,
        minutes: parsedMinutes,
        weekdays: weekdayValues,
      }
    }
  }

  // Weekly pattern with range: "M H * * 1-5"
  if (dayOfMonth === '*' && /^\d+-\d+$/.test(dayOfWeek)) {
    const [start, end] = dayOfWeek.split('-').map(d => parseInt(d))
    if (!isNaN(start) && !isNaN(end)) {
      const weekdayValues: number[] = []
      for (let i = start; i <= end; i++) {
        weekdayValues.push(i)
      }
      return {
        ...defaultState,
        frequency: 'weekly',
        hours: parsedHours,
        minutes: parsedMinutes,
        weekdays: weekdayValues,
      }
    }
  }

  // Monthly pattern: "M H D * *" or "M H L * *" (last day)
  if (dayOfMonth !== '*' && dayOfWeek === '*') {
    // Handle 'L' for last day of month
    if (dayOfMonth.toUpperCase() === 'L') {
      return {
        ...defaultState,
        frequency: 'monthly',
        hours: parsedHours,
        minutes: parsedMinutes,
        monthDay: -1, // -1 represents last day
      }
    }
    if (/^\d+$/.test(dayOfMonth)) {
      return {
        ...defaultState,
        frequency: 'monthly',
        hours: parsedHours,
        minutes: parsedMinutes,
        monthDay: parseInt(dayOfMonth),
      }
    }
  }

  // Daily pattern: "M H * * *"
  if (dayOfMonth === '*' && dayOfWeek === '*') {
    return {
      ...defaultState,
      frequency: 'daily',
      hours: parsedHours,
      minutes: parsedMinutes,
    }
  }

  // Fallback to custom
  return { ...defaultState, frequency: 'custom', customExpression: expression }
}

/**
 * Generate cron expression from schedule state
 */
export function generateCronExpression(state: ScheduleState): string {
  // Format minutes as comma-separated string
  const minuteStr = state.minutes.length > 0 ? state.minutes.sort((a, b) => a - b).join(',') : '0'
  // Format hours as comma-separated string
  const hourStr = state.hours.length > 0 ? state.hours.sort((a, b) => a - b).join(',') : '9'

  switch (state.frequency) {
    case 'hourly':
      if (state.hourlyInterval === 1) {
        return `${minuteStr} * * * *`
      }
      return `${minuteStr} */${state.hourlyInterval} * * *`

    case 'daily':
      return `${minuteStr} ${hourStr} * * *`

    case 'weekly': {
      const weekdayStr = state.weekdays.sort((a, b) => a - b).join(',')
      return `${minuteStr} ${hourStr} * * ${weekdayStr || '1'}`
    }

    case 'monthly':
      return `${minuteStr} ${hourStr} ${state.monthDay === -1 ? 'L' : state.monthDay} * *`

    case 'custom':
      return state.customExpression

    default:
      return '0 9 * * *'
  }
}

/**
 * Validate cron expression
 */
export function isValidCronExpression(expression: string): boolean {
  try {
    CronExpressionParser.parse(expression)
    return true
  } catch {
    return false
  }
}

/**
 * Calculate next N execution times
 */
export function getNextExecutions(expression: string, timezone: string, count: number = 5): Date[] {
  try {
    const cronExpression = CronExpressionParser.parse(expression, {
      tz: timezone,
      currentDate: new Date(),
    })
    const runs: Date[] = []
    for (let i = 0; i < count; i++) {
      const next = cronExpression.next()
      if (next) {
        runs.push(next.toDate())
      }
    }
    return runs
  } catch {
    return []
  }
}

/**
 * Format date for preview display
 */
export function formatExecutionDate(date: Date, t: (key: string) => string): string {
  const weekdayKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
  const weekday = t(`weekday_short_${weekdayKeys[date.getDay()]}`)

  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')

  return `${year}-${month}-${day} (${weekday}) ${hours}:${minutes}`
}
