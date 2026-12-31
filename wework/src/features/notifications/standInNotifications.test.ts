import { renderHook } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { summarizeNotifications } from './notificationCenterSummary'
import { assignment, runtimeItem } from './standInNotifications.fixtures'
import {
  standInIndependentIssueOrigin,
  standInIssueLink,
  standInOrigin,
} from './standInNotifications'
import { useStandInNotifications } from './useStandInNotifications'
import { createUnlistedStandInTasksSource } from './unlistedStandInTasksSource'

test('hidden task discovery bounds bursts and retries while retaining the latest queued identity', async () => {
  vi.useFakeTimers()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const pending = Array.from({ length: 400 }, (_, index) => ({
    key: String(index),
    signature: 'initial',
    address: { deviceId: 'device', taskId: String(index) },
    directIdentity: true,
  }))
  let release!: () => void
  const blocked = new Promise<void>(resolve => {
    release = resolve
  })
  const reads: string[] = []
  const source = createUnlistedStandInTasksSource({
    async readTask(_deviceId, taskId) {
      reads.push(taskId)
      if (reads.length === 1) throw new Error('temporary transport failure')
      await blocked
      return { success: true, task: { ...runtimeItem.task, taskId } }
    },
  })
  let stop = source.subscribe(() => {}, pending)
  try {
    expect(reads).toHaveLength(8)
    source.remove('398')
    source.discover([
      { ...pending[399], signature: 'updated', live: true },
      { ...pending[397], signature: 'updated', live: true },
    ])
    stop()
    stop = source.subscribe(() => {}, [])
    await vi.advanceTimersByTimeAsync(500)
    // The first failure frees one slot. Its retry must still wait for capacity.
    expect(reads).toHaveLength(9)
    expect(reads[8]).toBe('399')
    expect([...source.getSnapshot().pendingIdentityKeys.keys()]).toHaveLength(399)
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(reads).toHaveLength(400)
    expect(reads.slice(9, 11)).toEqual(['8', '397'])
    expect(reads.filter(key => key === '0')).toHaveLength(2)
    expect(reads).not.toContain('398')
    expect(source.getSnapshot().loaded.size).toBe(399)
    expect([...source.getSnapshot().pendingIdentityKeys.keys()]).toEqual([])
  } finally {
    stop()
    warn.mockRestore()
    vi.useRealTimers()
  }
})

test('independent assistant issues are recognized without a project id', () => {
  const origin = {
    type: 'issue_dispatch',
    initiatedBy: 'stand_in',
    projectStore: 'independent',
    loopItemId: 'issue-123',
    userId: 7,
    standInId: 'dispatcher',
  }
  const item = { ...runtimeItem, task: { ...runtimeItem.task, runtimeHandle: { origin } } }

  expect(standInIndependentIssueOrigin(item)).toEqual(origin)
  expect(standInOrigin(item)).toBeNull()
  expect(standInIndependentIssueOrigin(runtimeItem)).toBeNull()
  expect(standInOrigin(runtimeItem)?.cloudProjectId).toBe('12')
  expect(standInIssueLink(item)).toBe('wework://personal-issues/issue-123')
  expect(standInIssueLink(runtimeItem)).toBe('wework://boards/12/issues/ISSUE-1')

  for (const invalid of [
    { ...origin, type: 'board_task' },
    { ...origin, initiatedBy: 'user' },
    { ...origin, projectStore: 'cloud' },
    { ...origin, loopItemId: '' },
    { ...origin, loopItemId: 'invalid/path' },
  ]) {
    expect(
      standInIndependentIssueOrigin({
        ...item,
        task: { ...item.task, runtimeHandle: { origin: invalid } },
      })
    ).toBeNull()
  }
})

test('assistant replies and results do not inflate task or cloud assignment counts', () => {
  const completed = {
    ...runtimeItem,
    task: { ...runtimeItem.task, running: false, status: 'archived' as const },
  }
  const chat = {
    ...runtimeItem,
    key: 'device\0chat',
    address: { deviceId: 'device', taskId: 'chat' },
    task: {
      ...runtimeItem.task,
      taskId: 'chat',
      runtimeHandle: { origin: { type: 'stand_in_identity' } },
    },
  }
  const source = {
    items: [completed, chat],
    unreadTaskKeys: new Set([completed.key, chat.key]),
    unreadMessageCounts: new Map([[chat.key, 5]]),
    markRuntimeTaskRead: () => {},
  }
  const { result, rerender, unmount } = renderHook(
    ({ read, inApp }) => {
      const inbox = {
        items: [{ ...assignment, read_at: read ? assignment.read_at : null }],
        unread_count: read ? 0 : 1,
        next_offset: null,
      }
      const feed = useStandInNotifications(inbox, source, 'assistant-alert-test', inApp)
      const summary = summarizeNotifications({
        ...source,
        alerts: feed.alerts,
        cloudUnreadCount: inbox.unread_count,
      })
      return { feed, ...summary }
    },
    { initialProps: { read: false, inApp: true } }
  )
  expect(result.current.unreadCount).toBe(6)
  expect(result.current.local.tasks.unread).toBe(0)
  expect(result.current.local.stand_in.unread).toBe(5)
  rerender({ read: true, inApp: true })
  expect(result.current.unreadCount).toBe(6)
  expect(result.current.local.stand_in.unread).toBe(6)
  expect(result.current.feed.items[0].read_at).toBe(assignment.read_at)
  rerender({ read: true, inApp: false })
  rerender({ read: true, inApp: true })
  expect(result.current.unreadCount).toBe(5)
  expect(result.current.local.stand_in.items).toEqual([chat])
  unmount()
})
