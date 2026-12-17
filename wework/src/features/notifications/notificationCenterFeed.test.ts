import { expect, test, vi } from 'vitest'
import type { WeworkInbox } from '@/api/notifications'
import { createNotificationCenterFeed } from './notificationCenterFeed'

test('refresh leaves the idle notification snapshot unchanged until the inbox changes', async () => {
  let unreadCount = 0
  const api = {
    list: vi.fn(async () => ({ items: [], unread_count: unreadCount, next_offset: null })),
    read: vi.fn(),
    readAll: vi.fn(),
    getPreferences: vi.fn(),
    updatePreferences: vi.fn(),
  }
  const feed = createNotificationCenterFeed('notification-refresh')
  const listener = vi.fn()
  const unsubscribe = feed.subscribe(listener, { api, runtimeApi: null, paused: false })
  try {
    await feed.refresh()
    const previous = feed.getSnapshot()
    listener.mockClear()

    await feed.refresh()
    expect(feed.getSnapshot()).toBe(previous)
    expect(listener).not.toHaveBeenCalled()

    unreadCount = 1
    await feed.refresh()
    expect(feed.getSnapshot().inboxes.general?.unread_count).toBe(1)
    expect(listener).toHaveBeenCalled()
  } finally {
    unsubscribe()
  }
})

test('a no-op issue read refreshes a stale or incomplete inbox, but skips a known unrelated one', async () => {
  let inbox: WeworkInbox = {
    items: [
      {
        id: 'notice',
        kind: 'mention',
        title: 'Issue',
        body: '',
        url: null,
        payload: { itemId: 'other-issue' },
        created_at: '',
        read_at: null,
      },
    ],
    unread_count: 1,
    next_offset: null,
  }
  const api = {
    list: vi.fn(async () => inbox),
    read: vi.fn(),
    readAll: vi.fn(),
    getPreferences: vi.fn(),
    updatePreferences: vi.fn(),
  }
  const feed = createNotificationCenterFeed('issue-read-refresh')
  const unsubscribe = feed.subscribe(vi.fn(), { api, runtimeApi: null, paused: false })
  try {
    await feed.refresh()
    api.list.mockClear()
    await feed.reloadAfterIssueRead('read-issue')
    expect(api.list).not.toHaveBeenCalled()

    await feed.reloadAfterIssueRead('other-issue')
    expect(api.list).toHaveBeenCalledTimes(2)

    // The server queries the page and unread total separately. A concurrent
    // read can leave an unread item in the page even when the total is zero.
    inbox = { ...inbox, unread_count: 0 }
    await feed.reload()
    api.list.mockClear()
    await feed.reloadAfterIssueRead('other-issue')
    expect(api.list).toHaveBeenCalledTimes(2)

    inbox = { ...inbox, items: [], unread_count: 1 }
    await feed.reload()
    api.list.mockClear()
    await feed.reloadAfterIssueRead('read-issue')
    expect(api.list).toHaveBeenCalledTimes(2)

    inbox = { ...inbox, next_offset: 1 }
    await feed.reload()
    api.list.mockClear()
    await feed.reloadAfterIssueRead('read-issue')
    expect(api.list).toHaveBeenCalledTimes(2)
  } finally {
    unsubscribe()
  }
})
