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

test('hidden task discovery shares capacity fairly across live changes, backlog and retries', async () => {
  vi.useFakeTimers()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const requests = Array.from({ length: 6 }, () => Promise.withResolvers<{ success: boolean }>())
  const started: string[] = []
  const source = createUnlistedStandInTasksSource({
    readTask: (_device, taskId) => requests[started.push(taskId) - 1].promise,
  })
  const candidates = ['a', 'b', 'c', 'd', 'e', 'f'].map(key => ({
    key,
    address: { deviceId: 'device', taskId: key },
    signature: 'initial',
    directIdentity: true,
  }))
  let stop = source.subscribe(() => {}, candidates)
  try {
    expect(started).toEqual(['a', 'b'])
    source.discover([
      { ...candidates[4], live: true, signature: 'updated' },
      { ...candidates[5], live: true },
    ])
    source.remove('d')
    stop()
    stop = source.subscribe(() => {}, [])
    requests[0].reject(new Error('offline'))
    await vi.advanceTimersByTimeAsync(500)
    expect(started).toEqual(['a', 'b', 'e'])
    requests[1].resolve({ success: false })
    requests[2].resolve({ success: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(started).toEqual(['a', 'b', 'e', 'c', 'f'])
    expect([...source.getSnapshot().pendingIdentityKeys.keys()]).toEqual(['a', 'c', 'f'])
    requests[3].resolve({ success: false })
    requests[4].resolve({ success: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(started).toEqual(['a', 'b', 'e', 'c', 'f', 'a'])
    requests[5].resolve({ success: false })
    await vi.advanceTimersByTimeAsync(0)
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
