import { renderHook } from '@testing-library/react'
import { expect, test } from 'vitest'
import { summarizeNotifications } from './notificationCenterSummary'
import { assignment, runtimeItem } from './standInNotifications.fixtures'
import {
  standInIndependentIssueOrigin,
  standInIssueLink,
  standInOrigin,
} from './standInNotifications'
import { useStandInNotifications } from './useStandInNotifications'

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
