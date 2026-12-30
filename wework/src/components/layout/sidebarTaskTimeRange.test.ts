import { describe, expect, test } from 'vitest'
import type { RuntimeTaskSummary } from '@/types/api'
import {
  filterRuntimeSidebarTaskItemsByTimeRange,
  getRuntimeTaskRecencyTimestamp,
  isRuntimeTaskInSidebarTimeRange,
} from './sidebarTaskTimeRange'

const NOW = new Date(2026, 11, 29, 12, 0, 0, 0).getTime()

function taskWithTimes(
  taskId: string,
  times: Partial<Pick<RuntimeTaskSummary, 'recencyAt' | 'updatedAt' | 'createdAt'>> = {}
) {
  return {
    workspace: {
      deviceId: 'local-device',
      available: true,
      workspacePath: '/workspace/chats',
      tasks: [],
    },
    task: {
      taskId,
      title: taskId,
      workspacePath: '/workspace/chats',
      runtime: 'codex',
      ...times,
    } as RuntimeTaskSummary,
  }
}

describe('sidebar task recency filter', () => {
  test('uses a local calendar window containing today and the previous nine days', () => {
    const todayStart = new Date(2026, 11, 29, 0, 0, 0, 0).getTime()
    const day9Start = new Date(2026, 11, 20, 0, 0, 0, 0).getTime()
    const day9End = new Date(2026, 11, 20, 23, 59, 59, 999).getTime()
    const day10Start = new Date(2026, 11, 19, 0, 0, 0, 0).getTime()
    const day10End = new Date(2026, 11, 19, 23, 59, 59, 999).getTime()
    const day11Start = new Date(2026, 11, 18, 0, 0, 0, 0).getTime()

    for (const [taskId, timestamp] of [
      ['today', todayStart],
      ['day-9-start', day9Start],
      ['day-9-end', day9End],
      ['day-10-start', day10Start],
      ['day-10-end', day10End],
      ['day-11', day11Start],
    ] as const) {
      expect(
        isRuntimeTaskInSidebarTimeRange(
          taskWithTimes(taskId, { recencyAt: timestamp }).task,
          'recent-10-days',
          NOW
        ),
        taskId
      ).toBe(!taskId.startsWith('day-10') && taskId !== 'day-11')
    }
  })

  test('falls back from recencyAt to updatedAt and createdAt and rejects missing or invalid times', () => {
    const recent = new Date(2026, 11, 28, 10, 0, 0, 0).getTime()
    expect(
      isRuntimeTaskInSidebarTimeRange(
        taskWithTimes('updated', { updatedAt: recent }).task,
        'recent-10-days',
        NOW
      )
    ).toBe(true)
    expect(
      isRuntimeTaskInSidebarTimeRange(
        taskWithTimes('created', { createdAt: recent }).task,
        'recent-10-days',
        NOW
      )
    ).toBe(true)
    expect(
      isRuntimeTaskInSidebarTimeRange(
        taskWithTimes('invalid-recency', {
          recencyAt: 'not-a-timestamp',
          updatedAt: recent,
        }).task,
        'recent-10-days',
        NOW
      )
    ).toBe(false)
    expect(
      isRuntimeTaskInSidebarTimeRange(taskWithTimes('missing').task, 'recent-10-days', NOW)
    ).toBe(false)
    expect(
      isRuntimeTaskInSidebarTimeRange(
        taskWithTimes('invalid-updated', {
          recencyAt: null,
          updatedAt: '  ',
          createdAt: recent,
        }).task,
        'recent-10-days',
        NOW
      )
    ).toBe(false)
  })

  test('keeps all tasks for all-time and preserves input order without mutating task data', () => {
    const items = [
      taskWithTimes('old', { recencyAt: new Date(2026, 11, 1).getTime(), pinned: true }),
      taskWithTimes('missing'),
      taskWithTimes('invalid', { recencyAt: 'invalid' }),
      taskWithTimes('recent', { recencyAt: new Date(2026, 11, 29, 9).getTime() }),
    ]
    const snapshot = JSON.stringify(items)

    expect(filterRuntimeSidebarTaskItemsByTimeRange(items, 'all', NOW)).toBe(items)
    expect(filterRuntimeSidebarTaskItemsByTimeRange(items, 'recent-10-days', NOW)).toEqual([
      items[3],
    ])
    expect(JSON.stringify(items)).toBe(snapshot)
    expect(items[0].task.pinned).toBe(true)
  })

  test('accepts numeric timestamps and rejects non-finite values', () => {
    const recent = new Date(2026, 11, 29, 8).getTime()
    expect(
      getRuntimeTaskRecencyTimestamp(taskWithTimes('numeric', { recencyAt: recent }).task)
    ).toBe(recent)
    expect(
      getRuntimeTaskRecencyTimestamp(taskWithTimes('nan', { recencyAt: Number.NaN }).task)
    ).toBeNull()
    expect(
      getRuntimeTaskRecencyTimestamp(taskWithTimes('infinity', { recencyAt: Infinity }).task)
    ).toBeNull()
  })
})
