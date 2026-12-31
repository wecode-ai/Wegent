// @vitest-environment node
import { expect, it, vi } from 'vitest'
import type { CloudMyWorkItem } from '@/api/deliveries'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { createPendingProjectIssuesStore } from './pendingProjectIssuesStore'

const item = (id: string) => ({ id, cloud_project_id: 'project' }) as CloudMyWorkItem

it('publishes local pages while the backend is pending and keeps them after backend failure', async () => {
  let fail!: (error: Error) => void
  let finishLocalPage!: () => void
  const completed = { ...item('completed-history'), status: 'completed' }
  const pending = (id: string) => ({
    ...item(id),
    status: 'in_review',
    assignee_user_id: 7,
    created_at: '2026-12-01T00:00:01Z',
  })
  const local = {
    listMyWork: vi.fn(
      ({ cursor, includeCompleted }: { cursor?: string; includeCompleted?: boolean }) => {
        const page = [pending(cursor ? 'local-second' : 'local-first')]
        if (includeCompleted !== false) page.unshift(completed)
        if (!cursor) return Promise.resolve({ items: page, next_cursor: 'second-page' })
        return new Promise<{ items: CloudMyWorkItem[] }>(resolve => {
          finishLocalPage = () => resolve({ items: page })
        })
      }
    ),
  }
  const cloud = {
    listMyWork: vi.fn(
      () =>
        new Promise<{ items: CloudMyWorkItem[] }>((_resolve, reject) => {
          fail = reject
        })
    ),
  }
  const store = createPendingProjectIssuesStore({
    local,
    cloud,
    userId: 7,
    localViewer: [0, 7],
  })
  const stop = store.subscribe(vi.fn())
  try {
    await Promise.resolve()
    await Promise.resolve()
    expect(store.getSnapshot().items.map(row => row.item.id)).toEqual(['local-first'])
    expect(store.getSnapshot().loading).toEqual({ local: true, backend: true })
    // Another window can acknowledge an older snapshot while a newer page is in flight.
    const firstPage = store.getSnapshot().assignments.local
    const readAt = Date.parse('2026-12-01T00:00:00Z')
    finishLocalPage()
    await Promise.resolve()
    await Promise.resolve()
    expect(store.getSnapshot().items.map(row => row.item.id)).toEqual([
      'local-first',
      'local-second',
    ])
    expect(store.getSnapshot().loading).toEqual({ local: false, backend: true })
    expect(firstPage.countAfter(readAt)).toBe(1)
    const { local: assignments } = store.getSnapshot().assignments
    expect(assignments.countAfter(readAt)).toBe(2)
    expect(assignments.latest).toBe(Date.parse('2026-12-01T00:00:01Z'))
    expect(assignments.countAfter(assignments.latest)).toBe(0)
    fail(new Error('offline'))
    await Promise.resolve()
    await Promise.resolve()
    expect(store.getSnapshot().errors.backend).toBe('offline')
    expect(store.getSnapshot().items.map(row => row.item.id)).toEqual([
      'local-first',
      'local-second',
    ])
  } finally {
    stop()
  }
})

it('counts live assignments across pages and drops closed, reassigned and missing provider rows', async () => {
  const mine = {
    ...item('mine'),
    status: 'pending',
    assignee_user_id: 7,
    created_at: '2026-12-01T00:00:00Z',
  }
  const cloud = {
    listMyWork: vi
      .fn()
      .mockResolvedValueOnce({
        items: [mine, { ...mine, id: 'closed' }, { ...mine, id: 'other' }],
        next_cursor: 'next',
      })
      .mockResolvedValueOnce({
        items: [
          mine,
          { ...mine, id: 'closed', status: 'completed' },
          { ...mine, id: 'archived', archived_at: '2026-12-01' },
          { ...mine, id: 'other', assignee_user_id: 8 },
        ],
      })
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({
        items: [
          mine,
          {
            ...mine,
            id: 'new-assignment',
            assignment_context: { created_at: '2026-12-01T00:00:01Z' },
          },
        ],
      }),
  }
  const local = { listMyWork: async () => ({ items: [{ ...mine, assignee_user_id: 0 }] }) }
  const store = createPendingProjectIssuesStore({
    cloud,
    local,
    userId: 7,
    localViewer: [0, 7],
  })
  const counts = (readAt?: number) => {
    const { local, backend } = store.getSnapshot().assignments
    return { local: local.countAfter(readAt), backend: backend.countAfter(readAt) }
  }
  const stop = store.subscribe(vi.fn())
  try {
    await vi.waitFor(() => expect(store.getSnapshot().ready.backend).toBe(true))
    expect(counts()).toEqual({ local: 1, backend: 1 })
    await store.refresh('backend')
    expect(counts()).toEqual({ local: 1, backend: 0 })
    const readAt = Date.parse(mine.created_at)
    await store.refresh()
    expect(counts()).toEqual({ local: 1, backend: 2 })
    expect(counts(readAt)).toEqual({ local: 0, backend: 1 })
    expect(store.getSnapshot().items).toHaveLength(3)
  } finally {
    stop()
  }
})

it('debounces each live source and stops timers and reads after the last subscriber', async () => {
  vi.useFakeTimers()
  try {
    let changed!: () => void
    const release = vi.fn()
    const localClient = {
      subscribeLoopItemChanges: vi.fn(async (receive: () => void) => {
        changed = receive
        return release
      }),
    } as unknown as WorkbenchServices['projectChatClient']
    const local = { listMyWork: vi.fn().mockResolvedValue({ items: [item('local')] }) }
    const cloud = { listMyWork: vi.fn().mockResolvedValue({ items: [] }) }
    const store = createPendingProjectIssuesStore({
      local,
      cloud,
      localClient,
      userId: 7,
      localViewer: 0,
    })
    const first = store.subscribe(vi.fn())
    const second = store.subscribe(vi.fn())
    await vi.advanceTimersByTimeAsync(0)
    expect(local.listMyWork).toHaveBeenCalledTimes(1)
    expect(localClient!.subscribeLoopItemChanges).toHaveBeenCalledTimes(1)
    changed()
    await vi.advanceTimersByTimeAsync(100)
    changed()
    await vi.advanceTimersByTimeAsync(199)
    expect(local.listMyWork).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(local.listMyWork).toHaveBeenCalledTimes(2)
    expect(cloud.listMyWork).toHaveBeenCalledTimes(1)
    first()
    expect(release).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(local.listMyWork).toHaveBeenCalledTimes(2)
    changed()
    second()
    expect(release).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    changed()
    await vi.advanceTimersByTimeAsync(30_000)
    await store.refresh()
    expect(local.listMyWork).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('restores failed live updates on refresh without duplicating active subscriptions', async () => {
  vi.useFakeTimers()
  try {
    const release = vi.fn()
    let changed!: () => void
    const subscribe = vi
      .fn(async (receive: () => void) => {
        changed = receive
        return release
      })
      .mockRejectedValueOnce(new Error('offline'))
    const local = { listMyWork: vi.fn().mockResolvedValue({ items: [] }) }
    const store = createPendingProjectIssuesStore({
      local,
      localViewer: 0,
      localClient: {
        subscribeLoopItemChanges: subscribe,
      } as unknown as WorkbenchServices['projectChatClient'],
    })
    const stop = store.subscribe(vi.fn())
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getSnapshot().errors['live:local']).toContain('offline')
    await Promise.all([store.refresh(), store.refresh()])
    expect(store.getSnapshot().errors['live:local']).toBeFalsy()
    local.listMyWork.mockResolvedValue({ items: [item('after-reconnect')] })
    changed()
    await vi.advanceTimersByTimeAsync(200)
    expect(store.getSnapshot().items.map(row => row.item.id)).toEqual(['after-reconnect'])
    stop()
    expect(release).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it('releases a late subscription without publishing its detached read', async () => {
  vi.useFakeTimers()
  try {
    let changed!: () => void
    let connect!: (release: () => void) => void
    let finish!: (result: { items: CloudMyWorkItem[] }) => void
    const release = vi.fn()
    const localClient = {
      subscribeLoopItemChanges: vi.fn((receive: () => void) => {
        changed = receive
        return new Promise(resolve => {
          connect = resolve
        })
      }),
    } as unknown as WorkbenchServices['projectChatClient']
    const local = {
      listMyWork: vi.fn(
        () =>
          new Promise<{ items: CloudMyWorkItem[] }>(resolve => {
            finish = resolve
          })
      ),
    }
    const store = createPendingProjectIssuesStore({ local, localClient, localViewer: 0 })
    const stop = store.subscribe(vi.fn())
    await vi.advanceTimersByTimeAsync(0)
    stop()
    connect(release)
    finish({ items: [item('detached')] })
    await vi.advanceTimersByTimeAsync(0)
    expect(release).toHaveBeenCalledOnce()
    changed()
    expect(store.getSnapshot().items).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
