import type { RuntimeTaskSummary } from '@/types/api'
import { getRuntimeTaskTime } from './runtimeTaskSidebarHelpers'

export const SIDEBAR_TASK_RECENT_DAY_COUNT = 10

export type SidebarTaskTimeRange = 'all' | 'recent-10-days'

export function getSidebarTaskDayStart(nowMs: number): number {
  const start = new Date(nowMs)
  start.setHours(0, 0, 0, 0)
  return start.getTime()
}

export function getSidebarTaskRecentStart(nowMs: number): number {
  const start = new Date(getSidebarTaskDayStart(nowMs))
  start.setDate(start.getDate() - SIDEBAR_TASK_RECENT_DAY_COUNT + 1)
  return start.getTime()
}

export function getRuntimeTaskRecencyTimestamp(task: RuntimeTaskSummary): number | null {
  const value = getRuntimeTaskTime(task)
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const numeric = Number(trimmed)
  if (Number.isFinite(numeric)) return numeric
  const timestamp = new Date(trimmed).getTime()
  return Number.isFinite(timestamp) ? timestamp : null
}

export function isRuntimeTaskInSidebarTimeRange(
  task: RuntimeTaskSummary,
  range: SidebarTaskTimeRange,
  nowMs: number
): boolean {
  if (range === 'all') return true
  const timestamp = getRuntimeTaskRecencyTimestamp(task)
  return timestamp !== null && timestamp >= getSidebarTaskRecentStart(nowMs)
}

export function filterRuntimeSidebarTaskItemsByTimeRange<T extends { task: RuntimeTaskSummary }>(
  items: T[],
  range: SidebarTaskTimeRange,
  nowMs: number
): T[] {
  if (range === 'all') return items
  const start = getSidebarTaskRecentStart(nowMs)
  return items.filter(item => {
    const timestamp = getRuntimeTaskRecencyTimestamp(item.task)
    return timestamp !== null && timestamp >= start
  })
}
