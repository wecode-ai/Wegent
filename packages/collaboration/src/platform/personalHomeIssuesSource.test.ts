// @vitest-environment jsdom

import { expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { usePersonalHomeIssues } from './usePersonalHomeIssues'
import type { IssueHumanRequest } from '../issueParticipation'
import type { WorkspaceMyWorkItem } from '../ports/SharedWorkspaceApi'
import {
  createPersonalHomeIssuesSource,
  PersonalHomePageList,
  type PersonalHomeIssuesChangeNode,
  flattenPersonalHomeRowItems,
  type PersonalHomeIssueSource,
} from './personalHomeIssuesSource'
import { createPersonalIssuesApi } from './personalIssuesApi'
import { parseIssueDescriptionSummary } from './PersonalIssueList'
import { parseChangeRequestUrl } from '../changeRequestUrl'
import { PersonalHomeGroupStore, usePersonalHomeGroups } from './personalHomeGroups'
import { PersonalHomeGroupOverrides } from './personalHomeGroupLayout'
import { PersonalIssueGroupsViewport } from './PersonalIssueGroupsViewport'
import { PersonalIssueGroupRows } from './PersonalIssueGroupRows'
import { PersonalIssueBlockLayout } from './personalIssueBlockLayout'
import type { CollaborationProject } from '../types'

function issue(id: string): WorkspaceMyWorkItem {
  return {
    id,
    cloud_project_id: '',
    sequence_number: 0,
    parent_id: null,
    title: id,
    description: '',
    status: 'pending',
    priority: 'medium',
    due_at: null,
    created_by_user_id: 1,
    assignee_user_id: null,
    tags: [],
    sort_order: 0,
    version: 1,
    created_at: '2026-11-24T00:00:00Z',
    updated_at: '2026-11-24T00:00:00Z',
    completed_at: null,
    project_key: '',
    project_name: '',
    has_active_task: false,
  }
}

it('indexes mobile headers and visible rows without changing assignment counts on collapse', () => {
  const project = { id: 'p', current_user_id: 7, project_store: 'backend' } as CollaborationProject
  const store = new PersonalHomeGroupStore(
    {
      projects: [project],
      userId: 7,
      status: 'open',
      assignedOnly: true,
      showCompleted: false,
      order: 'attention',
    },
    'rows'
  )
  const row = { ...issue('a'), assignee_user_id: 7 }
  const pages = [
    [
      row,
      { ...row, id: 'b', cloud_project_id: 'p' },
      { ...row, id: 'other', assignee_user_id: 8 },
      { ...row, id: 'done', status: 'completed' },
    ],
  ]
  const log = { kind: 'reset' } as PersonalHomeIssuesChangeNode
  const { groups, visibleCount } = store.sync(pages, log)
  expect(visibleCount).toBe(2)
  const open = groups.layout.getSnapshot()
  expect(open.totalHeight).toBe(4)
  expect(open.indexAt(1)).toBe(0)
  expect(open.indexAt(2)).toBe(1)
  expect(open.offsetAt(1)).toBe(2)
  const collapsed = store.sync(
    pages,
    log,
    undefined,
    false,
    new PersonalHomeGroupOverrides().toggle('unassigned')
  )
  expect(collapsed.visibleCount).toBe(2)
  expect(collapsed.groups.layout.getSnapshot().totalHeight).toBe(3)
  expect(collapsed.groups.layout.getSnapshot().indexAt(1)).toBe(1)
  expect(open.totalHeight).toBe(4)
})

it('loads unlinked Issues and task bindings from My Work', async () => {
  const get = vi.fn().mockResolvedValue({
    items: [
      {
        ...issue('unlinked'),
        task_bindings: [{ id: 'binding', device_id: 'device', task_id: 'task' }],
      },
      { ...issue('already-in-project'), cloud_project_id: '12', task_bindings: [] },
    ],
    next_cursor: 'remaining',
  })
  const api = createPersonalIssuesApi({ get, post: vi.fn(), patch: vi.fn(), delete: vi.fn() })
  const page = await api.list('assigned', false, 'position')
  const [path, query] = get.mock.calls[0][0].split('?')
  expect(path).toBe('/v1/cloud-work-items/my-work')
  expect(Object.fromEntries(new URLSearchParams(query))).toMatchObject({
    unlinked: 'true',
    scope: 'assigned',
    include_completed: 'false',
    cursor: 'position',
  })
  expect(page.next_cursor).toBe('remaining')
  expect(page.items.map(item => item.id)).toEqual(['unlinked'])
  expect(page.items[0].task_bindings?.[0]).toMatchObject({
    projectId: '',
    deviceId: 'device',
    taskId: 'task',
  })
})

it('paginates Issues without a project while a project source is still loading', async () => {
  const projects = {
    myWork: { page: () => new Promise<never>(() => {}) },
  }
  const withoutProject = {
    myWork: {
      async page(input?: { cursor?: string }) {
        return input?.cursor
          ? { items: [issue('second')], nextCursor: null }
          : { items: [issue('first')], nextCursor: 'next' }
      },
    },
  }
  const source = createPersonalHomeIssuesSource<PersonalHomeIssueSource>(
    [projects, withoutProject],
    {
      scope: 'created',
      includeCompleted: true,
      order: 'activity',
      viewerIds: [1],
    }
  )
  const unsubscribe = source.subscribe(() => {})
  try {
    await expect.poll(() => source.getSnapshot().rows[1].nextCursor).toBe('next')
    expect(source.getSnapshot().rows[0]).toMatchObject({
      loading: true,
      loadingMore: false,
    })
    const firstPageRef = source.getSnapshot().rows[1].pages.getAt(0)

    const loadingPage = source.loadMore()
    expect(source.getSnapshot().rows[1]).toMatchObject({
      loading: true,
      loadingMore: true,
    })
    await loadingPage

    const [pending, loaded] = source.getSnapshot().rows
    expect(pending.loading).toBe(true)
    expect(loaded.pages.getAt(0)).toBe(firstPageRef)
    expect(loaded.pages).toHaveLength(2)
    expect(flattenPersonalHomeRowItems(loaded).map(item => item.id)).toEqual(['first', 'second'])
    expect(loaded.nextCursor).toBeNull()
    expect(loaded.loadingMore).toBe(false)
  } finally {
    unsubscribe()
  }
})

it('preserves loaded pages and retries failed pagination with the original cursor', async () => {
  let failSecondPage = true
  const pageCalls: Array<string | undefined> = []
  const sourceApi: PersonalHomeIssueSource = {
    myWork: {
      async page(input) {
        pageCalls.push(input?.cursor)
        if (!input?.cursor) return { items: [issue('first')], nextCursor: 'cursor-2' }
        if (failSecondPage) throw new Error('network timeout')
        return { items: [issue('second')], nextCursor: null }
      },
    },
  }
  const source = createPersonalHomeIssuesSource([sourceApi], {
    scope: 'assigned',
    includeCompleted: false,
    order: 'attention',
    viewerIds: [1],
  })
  const unsubscribe = source.subscribe(() => {})
  try {
    await expect.poll(() => source.getSnapshot().rows[0].nextCursor).toBe('cursor-2')
    const pagesBeforeLoadMore = source.getSnapshot().pages
    await source.loadMore({ retryFailed: false })
    expect(source.getSnapshot().pages).toBe(pagesBeforeLoadMore)
    expect(source.getSnapshot().rows[0]).toMatchObject({
      error: true,
      loading: false,
      nextCursor: 'cursor-2',
    })
    expect(flattenPersonalHomeRowItems(source.getSnapshot().rows[0]).map(item => item.id)).toEqual([
      'first',
    ])

    // Scroll auto-load must not retry a failed cursor in a loop.
    await source.loadMore({ retryFailed: false })
    expect(pageCalls).toEqual([undefined, 'cursor-2'])
    expect(source.getSnapshot().pages).toBe(pagesBeforeLoadMore)

    // Explicit retry resumes from the original cursor without discarding page 1.
    failSecondPage = false
    await source.retry()
    expect(pageCalls).toEqual([undefined, 'cursor-2', 'cursor-2'])
    expect(source.getSnapshot().rows[0]).toMatchObject({
      error: false,
      loading: false,
      nextCursor: null,
    })
    expect(source.getSnapshot().rows[0].pages.getAt(0)).toBe([...pagesBeforeLoadMore][0])
    expect(flattenPersonalHomeRowItems(source.getSnapshot().rows[0]).map(item => item.id)).toEqual([
      'first',
      'second',
    ])
  } finally {
    unsubscribe()
  }
})

it('keeps pending snapshots immutable and does not restore a resolved request from an older query', async () => {
  const request = {
    id: 'question',
    status: 'pending',
    version: 1,
    recipient_user_id: 1,
    updated_at: '2026-11-24T00:00:00Z',
  } as IssueHumanRequest
  const pending = { ...issue('waiting'), human_requests: [request] }
  const resolved = {
    ...pending,
    human_requests: [{ ...request, status: 'resolved' as const, version: 2 }],
  }
  const another = { ...issue('another'), human_requests: [{ ...request, id: 'another-question' }] }
  let attentionReads = 0
  let unblock: (value: { items: WorkspaceMyWorkItem[]; nextCursor: null }) => void = () => {}
  const blocked = new Promise<{ items: WorkspaceMyWorkItem[]; nextCursor: null }>(resolve => {
    unblock = resolve
  })
  let unblockActivity: () => void = () => {}
  const blockedActivity = new Promise<{ items: WorkspaceMyWorkItem[]; nextCursor: null }>(
    resolve => {
      unblockActivity = () => resolve({ items: [], nextCursor: null })
    }
  )
  const api: PersonalHomeIssueSource = {
    myWork: {
      async page(input) {
        if (input.order === 'activity') {
          return input.cursor
            ? blockedActivity
            : { items: [resolved, another], nextCursor: 'activity-2' }
        }
        if (input.cursor) return { items: [another], nextCursor: null }
        if (attentionReads++ === 0) return { items: [pending], nextCursor: 'cursor' }
        return blocked
      },
    },
  }
  const sources = [api]
  const viewerIds = [1]
  const select = vi.fn((item: WorkspaceMyWorkItem) => item)
  let home!: ReturnType<typeof usePersonalHomeIssues<PersonalHomeIssueSource>>
  function Harness({ order }: { order: 'attention' | 'activity' }) {
    home = usePersonalHomeIssues(
      sources,
      true,
      false,
      false,
      viewerIds,
      order,
      undefined,
      undefined,
      undefined,
      select
    )
    return null
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  try {
    await act(async () => root.render(createElement(Harness, { order: 'attention' })))
    expect(home.loading).toBe(false)
    const previous = home.pendingItems
    expect([...previous]).toEqual([pending])
    expect(previous.length).toBe(1)
    select.mockClear()
    await act(async () => home.loadMore())
    expect([...home.pendingItems]).toEqual([pending, another])
    expect(select).toHaveBeenCalledExactlyOnceWith(another)
    expect([...previous]).toEqual([pending])

    await act(async () => root.render(createElement(Harness, { order: 'activity' })))
    expect(home.loading).toBe(false)
    expect([...home.pendingItems]).toEqual([another])
    let activityLoad: Promise<void> | undefined
    await act(async () => {
      activityLoad = home.loadMore()
    })
    expect(home.loadingMore).toBe(true)
    await act(async () => root.render(createElement(Harness, { order: 'attention' })))
    unblockActivity()
    await activityLoad
    expect(home.loading).toBe(true)
    expect(home.loadingMore).toBe(false)
    expect([...home.pendingItems]).toEqual([])
    await act(async () => unblock({ items: [resolved, another], nextCursor: null }))
    expect([...home.pendingItems]).toEqual([another])
  } finally {
    unblockActivity()
    unblock({ items: [resolved, another], nextCursor: null })
    await act(async () => root.unmount())
    container.remove()
  }
})

it('updates only affected group views on page append and keeps earlier snapshots readable', async () => {
  const inProject = (id: string, project: string, rank: number) => ({
    ...issue(id),
    cloud_project_id: project,
    assignee_user_id: 1,
    attention_order: [rank, 0, '2026-11-24T00:00:00Z'] as [number, number, string],
  })
  const first = Array.from({ length: 29 }, (_, index) => inProject(`a-${index}`, 'a', 3))
  const second = Array.from({ length: 29 }, (_, index) => inProject(`b-${index}`, 'a', 3))
  const unchanged = inProject('only', 'b', 2)
  const incoming = inProject('a-4', 'a', 0)
  const source = createPersonalHomeIssuesSource(
    [
      {
        myWork: {
          async page(input) {
            return input?.cursor
              ? { items: [...second, incoming], nextCursor: null }
              : { items: [...first, unchanged], nextCursor: 'next' }
          },
        },
      },
    ],
    { scope: 'assigned', order: 'attention', viewerIds: [1], includeCompleted: false }
  )
  const projects = ['a', 'b'].map(id => ({ id, current_user_id: 1 }) as CollaborationProject)
  const groups = new PersonalHomeGroupStore({
    projects,
    userId: 1,
    assignedOnly: true,
    showCompleted: false,
    order: 'attention',
  })
  const read = () => {
    const snapshot = source.getSnapshot()
    return groups.sync(snapshot.pages, snapshot.changeLog)
  }
  const unsubscribe = source.subscribe(() => {})
  try {
    await expect.poll(() => source.getSnapshot().rows[0].nextCursor).toBe('next')
    const initial = read()
    const oldGroup = Array.from(initial.groups).find(group => group.key === 'a')!
    const untouched = Array.from(initial.groups).find(group => group.key === 'b')!
    const oldItems = oldGroup.slice(0, oldGroup.count)
    await source.loadMore()
    const paginated = read()
    expect(paginated.visibleCount).toBe(59)
    expect(paginated.groups.getAt(0)!.getAt(0)).toEqual(incoming)
    expect(Array.from(paginated.groups).find(group => group.key === 'b')).toBe(untouched)
    expect(paginated.groups.hasKey('b')).toBe(true)
    expect(paginated.groups.hasKey('missing')).toBe(false)
    expect(oldGroup.slice(0, oldGroup.count)).toEqual(oldItems)
    expect(read()).toBe(paginated)
    source.replaceIssue({ ...incoming, status: 'completed' })
    expect(read().visibleCount).toBe(58)
    expect(paginated.groups.getAt(0)!.getAt(0)).toEqual(incoming)
    source.reload()
    await expect.poll(() => source.getSnapshot().rows[0].nextCursor).toBe('next')
    expect(read().visibleCount).toBe(30)
  } finally {
    unsubscribe()
  }
})

it('shows only directly invited issues outside the project catalog and drops revoked access', () => {
  const store = new PersonalHomeGroupStore({
    projects: [],
    userId: 8,
    assignedOnly: false,
    showCompleted: false,
    status: 'open',
    order: 'attention',
  })
  const guest = {
    ...issue('shared'),
    cloud_project_id: 'outside',
    invited_only: true,
    can_view_detail: true,
  }
  const pages = [
    [
      guest,
      { ...guest, id: 'hidden', can_view_detail: false },
      { ...guest, id: 'other', invited_only: false },
    ],
  ]
  const reset = { kind: 'reset' } as const
  const initial = store.sync(pages, reset)
  expect(initial.visibleCount).toBe(1)
  expect(initial.groups.getAt(0)?.project).toBeNull()
  expect(initial.groups.getAt(0)?.getAt(0)).toBe(guest)
  const revoked = { ...guest, invited_only: false, can_view_detail: false }
  expect(store.sync(pages, { kind: 'upsert', prev: reset, items: [revoked] }).visibleCount).toBe(0)
})

it('partitions mixed pages and rechecks pinned items after a status change on My work', () => {
  const local = { id: 'local', project_store: 'local' } as CollaborationProject
  const cloud = { id: 'cloud', current_user_id: 8 } as CollaborationProject
  const mine = {
    ...issue('mine'),
    cloud_project_id: local.id,
    assignee_user_id: 7,
  }
  const followed = {
    ...issue('followed'),
    cloud_project_id: cloud.id,
    assignee_user_id: 7,
  }
  const unlinked = { ...issue('unlinked'), assignee_user_id: 8 }
  const done = { ...issue('done'), status: 'completed' }
  const pages = [[mine, followed, unlinked, done, { ...issue('cancelled'), status: 'cancelled' }]]
  const create = (workbenchScope: 'assigned' | 'participating' | 'completed') =>
    new PersonalHomeGroupStore({
      projects: [local, cloud],
      userId: 0,
      localUserIds: [0, '7'],
      unassignedUserId: 8,
      status: workbenchScope === 'completed' ? 'completed' : 'open',
      excludeAssigned: workbenchScope === 'participating',
      assignedOnly: workbenchScope === 'assigned',
      showCompleted: workbenchScope === 'completed',
      order: 'attention',
    })
  const reset = { kind: 'reset' } as const
  const assigned = create('assigned').sync(pages, reset)
  expect(assigned.visibleCount).toBe(2)
  expect(assigned.groups.getAt(0)?.getAt(0)).toBe(unlinked)
  expect(assigned.groups.getAt(1)?.getAt(0)).toBe(mine)
  const following = create('participating').sync(pages, reset)
  expect(following.visibleCount).toBe(1)
  expect(following.groups.getAt(0)?.getAt(0)).toBe(followed)
  const completed = create('completed')
  const first = completed.sync(pages, reset, mine)
  expect(first.visibleCount).toBe(1)
  expect(first.groups.getAt(0)?.getAt(0)).toBe(done)
  const change = {
    kind: 'upsert' as const,
    prev: reset,
    items: [
      { ...mine, status: 'completed' },
      { ...done, status: 'pending' },
    ],
  }
  const updated = completed.sync(pages, change, mine)
  expect(updated.visibleCount).toBe(1)
  expect(updated.groups.getAt(0)?.getAt(0)).toBe(change.items[0])
})

it('switches My work filters without rereading paged issues after incremental changes', async () => {
  const mine = { ...issue('mine'), assignee_user_id: 1, status: 'completed' }
  const other = issue('other')
  const completed = { ...other, status: 'completed' }
  const reset = { kind: 'reset' } as const
  let changeLog: PersonalHomeIssuesChangeNode = reset
  let pageReads = 0
  const pages = {
    *[Symbol.iterator]() {
      pageReads++
      yield [mine]
      yield [changeLog === reset ? other : completed]
    },
  }
  function Harness(props: { status: 'completed' | 'all'; excludeAssigned: boolean }) {
    return usePersonalHomeGroups({
      ...props,
      projects: [],
      userId: 1,
      assignedOnly: false,
      showCompleted: true,
      order: 'attention',
      pages,
      changeLog,
    }).visibleCount
  }
  const container = document.createElement('div')
  const root = createRoot(container)
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const show = async (status: 'completed' | 'all', excludeAssigned: boolean, count: number) => {
    await act(async () => root.render(createElement(Harness, { status, excludeAssigned })))
    expect(container.textContent).toBe(String(count))
  }
  try {
    await show('completed', false, 1)
    await show('all', false, 2)
    await show('all', true, 1)
    await show('completed', true, 0)
    changeLog = { kind: 'upsert', prev: reset, items: [completed] }
    await show('completed', true, 1)
    await show('completed', false, 2)
    expect(pageReads).toBe(1)
  } finally {
    await act(async () => root.unmount())
  }
})

it('indexes changed project pages in source order without changing earlier snapshots', () => {
  const a = { ...issue('a'), cloud_project_id: 'one' }
  const b = { ...issue('b'), cloud_project_id: 'two' }
  const c = { ...issue('c'), cloud_project_id: 'one' }
  const d = { ...issue('d'), cloud_project_id: 'one' }
  const original = new PersonalHomePageList([[a, b], [c]])
  expect([...original.projectItems('one')]).toEqual([a, c])
  const changed = original.withChanges(new Map([[0, [{ ...a, title: 'updated' }]]]), [d])
  expect([...changed.projectItems('one')]).toEqual([{ ...a, title: 'updated' }, c, d])
  expect([...changed.projectItems('two')]).toEqual([])
  expect([...original.projectItems('one')]).toEqual([a, c])
  expect([...original.projectItems('two')]).toEqual([b])
})

it('keeps weighted group ranges and collapse membership consistent across updates', () => {
  const items = Array.from({ length: 80 }, (_, index) => ({
    ...issue(String(index)),
    cloud_project_id: String(index),
    assignee_user_id: 1,
  }))
  const projects = items.map(
    item => ({ id: item.cloud_project_id, current_user_id: 1 }) as CollaborationProject
  )
  const store = new PersonalHomeGroupStore({
    projects,
    userId: 1,
    assignedOnly: true,
    showCompleted: false,
    order: 'attention',
  })
  let change: PersonalHomeIssuesChangeNode = { kind: 'reset' }
  let overrides = new PersonalHomeGroupOverrides().toggle('79')
  const read = (collapsed = false) =>
    store.sync([items.slice(0, 79)], change, undefined, collapsed, overrides)
  const first = read()
  expect(first.visibleOverrides).toBe(0)
  const layout = first.groups.layout
  const initial = layout.getSnapshot()
  expect(initial.length).toBe(79)
  expect(initial.indexAt(initial.offsetAt(40))).toBe(40)
  const measured = initial.getAt(0)!
  const previousHeight = initial.totalHeight
  layout.measure(measured.view, false, measured.height + 40)
  const resized = layout.getSnapshot()
  expect(resized.totalHeight).toBe(previousHeight + 40)
  expect(resized.offsetAt(1)).toBe(initial.offsetAt(1) + 40)
  expect(initial.totalHeight).toBe(previousHeight)

  change = { kind: 'upsert', prev: change, items: [items[79]] }
  expect(read().visibleOverrides).toBe(1)
  const added = layout.getSnapshot()
  const index = added.indexOfKey('79')
  expect(added.getAt(index)?.collapsed).toBe(true)
  expect(added.indexAt(added.offsetAt(index))).toBe(index)
  overrides = overrides.toggle('0')
  expect(read().visibleOverrides).toBe(2)
  change = {
    kind: 'upsert',
    prev: change,
    items: items.slice(0, 60).map(item => ({ ...item, status: 'completed' })),
  }
  expect(read().visibleOverrides).toBe(1)
  const removed = layout.getSnapshot()
  expect(removed.length).toBe(20)
  expect(removed.indexOfKey('0')).toBe(-1)
  expect(removed.indexAt(removed.offsetAt(10))).toBe(10)
  overrides = new PersonalHomeGroupOverrides()
  expect(read(true).visibleOverrides).toBe(0)
  const collapsed = layout.getSnapshot()
  expect(collapsed.totalHeight).toBeLessThan(removed.totalHeight)
  expect(collapsed.getAt(10)?.collapsed).toBe(true)
})

it('preserves a focused issue when independently loaded groups trigger virtualization', async () => {
  const items = Array.from({ length: 40 }, (_, index) => ({
    ...issue(String(index)),
    cloud_project_id: String(index),
    assignee_user_id: 1,
  }))
  const projects = items.map(
    item => ({ id: item.cloud_project_id, current_user_id: 1 }) as CollaborationProject
  )
  const store = new PersonalHomeGroupStore({
    projects,
    userId: 1,
    assignedOnly: true,
    showCompleted: false,
    order: 'attention',
  })
  const first = { kind: 'reset' as const }
  const container = document.body.appendChild(document.createElement('div'))
  container.style.overflowY = 'auto'
  const root = createRoot(container)
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const render = (groups: ReturnType<typeof store.sync>['groups']) =>
    root.render(
      createElement(PersonalIssueGroupsViewport, {
        groups,
        renderGroup: (group, pinFirst, pinLast) =>
          createElement(PersonalIssueGroupRows, {
            group,
            pinFirst,
            pinLast,
            virtualized: groups.visibleCount > 30,
            issueLabel: 'Issue',
            emptyLabel: 'Empty',
            statusLabel: 'Status',
            assignmentsLabel: 'Assignee',
            updatedLabel: 'Updated',
            onOpen: vi.fn(),
            selectable: false,
            showControls: false,
            getRowOptions: item => ({ buttonTestId: 'issue-' + item.id }),
          }),
      })
    )
  try {
    await act(async () => render(store.sync([items.slice(0, 20)], first).groups))
    const button = container.querySelector<HTMLButtonElement>('[data-testid="issue-15"]')!
    expect(button).not.toBeNull()
    await act(async () => button.focus())
    await act(async () =>
      render(store.sync([items], { kind: 'upsert', items: items.slice(20), prev: first }).groups)
    )
    expect(document.activeElement).toBe(button)
    expect(container.querySelector('[data-testid="issue-15"]')).toBe(button)
    expect(container.querySelectorAll('[data-personal-home-group-key]').length).toBeLessThan(40)
    expect(container.querySelector('[data-personal-home-group-key="39"]')).not.toBeNull()
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})

it('extends a measured block layout across pages and recalculates only the partial tail', () => {
  const estimated = new PersonalIssueBlockLayout(6)
  const equal = estimated.measure(0, 5, 380).measure(1, 1, 76)
  expect(equal.height).toBe(estimated.height)
  expect(equal.isMeasured(0)).toBe(true)
  expect(equal.isMeasured(1)).toBe(true)
  expect(equal.measure(0, 5, 380)).toBe(equal)

  let layout = new PersonalIssueBlockLayout(6).measure(0, 5, 410).measure(1, 1, 100)
  expect(layout.height).toBe(510)
  layout = layout.resize(10)
  expect(layout.height).toBe(790)
  const initial = layout
  for (let rows = 40; rows <= 30010; rows += 30) layout = layout.resize(rows)
  expect(layout.offsetAt(1)).toBe(410)
  expect(layout.height).toBe(410 + (layout.count - 1) * 380)
  const middle = Math.floor(layout.count / 2)
  layout = layout.measure(middle, 5, 450)
  expect(layout.indexAt(layout.offsetAt(middle))).toBe(middle)
  expect(layout.offsetAt(middle + 1) - layout.offsetAt(middle)).toBe(450)
  expect(initial.height).toBe(790)
  expect(layout.resize(7).height).toBe(410 + 2 * 76)
  expect(layout.resize(7).resize(12).height).toBe(410 + 7 * 76)

  let measured = new PersonalIssueBlockLayout(500)
  for (let index = 0; index < measured.count; index++) {
    measured = measured.measure(index, 5, 400 + index)
  }
  const prefixHeight = measured.offsetAt(41)
  const truncated = measured.resize(207)
  expect(truncated.height).toBe(prefixHeight + 2 * 76)
  expect(truncated.indexAt(prefixHeight)).toBe(41)
  expect(truncated.resize(400).height).toBe(prefixHeight + 39 * 380)
  expect(measured.count).toBe(100)
})

it('keeps the shared scroll position when an inactive issue virtualizer attaches', async () => {
  const items = Array.from({ length: 35 }, (_, index) => issue(String(index)))
  const group = {
    key: 'unassigned',
    project: null,
    count: items.length,
    slice: (start: number, end: number) => items.slice(start, end),
    getAt: (index: number) => items[index],
  }
  const container = document.body.appendChild(document.createElement('div'))
  container.style.overflowY = 'auto'
  Object.defineProperty(container, 'offsetHeight', { value: 300 })
  Object.defineProperty(container, 'clientHeight', { value: 300 })
  Object.defineProperty(container, 'scrollHeight', { value: 3000 })
  container.scrollTop = 500
  container.scrollTo = vi.fn((options: ScrollToOptions) => {
    if (options.top !== undefined) container.scrollTop = options.top
  }) as typeof container.scrollTo
  const root = createRoot(container)
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const render = (pinFirst: boolean) =>
    root.render(
      createElement(PersonalIssueGroupRows, {
        group,
        virtualized: true,
        pinFirst,
        issueLabel: 'Issue',
        emptyLabel: 'Empty',
        statusLabel: 'Status',
        assignmentsLabel: 'Assignee',
        updatedLabel: 'Updated',
        onOpen: vi.fn(),
        selectable: false,
        showControls: false,
      })
    )
  try {
    await act(async () => render(false))
    expect(container.scrollTop).toBe(500)
    await act(async () => render(true))
    expect(container.querySelector('[data-personal-home-block-index="0"]')).not.toBeNull()
    expect(container.scrollTop).toBe(500)
    await act(async () => render(false))
    container.scrollTop = 1000
    await act(async () => render(true))
    expect(container.scrollTop).toBe(1000)
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})

it('extracts PR/MR badges from Markdown named links and disambiguates colliding repositories', () => {
  const named = parseIssueDescriptionSummary(
    '标题\n\n请查看 [修复链接](https://github.com/org-a/repo/pull/42) 与 [另一个 PR](https://github.com/org-b/repo/pull/42)，已就绪',
    '标题'
  )
  expect(named.refs).toEqual([
    { key: 'github.com/org-a/repo:PR:42', label: 'org-a/repo#42' },
    { key: 'github.com/org-b/repo:PR:42', label: 'org-b/repo#42' },
  ])
  expect(named.cleaned).toBe('请查看 修复链接 与 另一个 PR，已就绪')
  expect(
    parseIssueDescriptionSummary(
      '![Status PR:](status.png)[https://github.com/a/b/pull/1](https://github.com/a/b/pull/1)',
      ''
    ).cleaned
  ).toBe('Status PR:')
  expect(
    parseIssueDescriptionSummary(
      'PR review is blocked. See [fix](https://github.com/org/repo/pull/42)',
      ''
    ).cleaned
  ).toBe('PR review is blocked. See fix')
  expect(parseIssueDescriptionSummary('PR: https://github.com/org/repo/pull/42', '').cleaned).toBe(
    ''
  )
  expect(
    parseChangeRequestUrl('https://gitlab.example/g/sub/pull/5/-/merge_requests/3')
  ).toMatchObject({
    provider: 'gitlab',
    kind: 'MR',
    number: '3',
    repoWithOwner: 'g/sub/pull/5',
  })

  const bare = parseIssueDescriptionSummary(
    '见 https://gitlab.example/group/app/-/merge_requests/7，已合并',
    '其他标题'
  )
  expect(bare.refs).toEqual([{ key: 'gitlab.example/group/app:MR:7', label: 'MR !7' }])
  expect(bare.cleaned).toBe('见 ，已合并')

  const leadingBareBeforeNamed = parseIssueDescriptionSummary(
    '见 https://github.com/org/repo/pull/1，然后看 [第二个](https://github.com/org/repo/pull/2) 和 [第三个](https://github.com/org/repo/pull/3)',
    '其他标题'
  )
  expect(leadingBareBeforeNamed.refs).toEqual([
    { key: 'github.com/org/repo:PR:1', label: 'PR #1' },
    { key: 'github.com/org/repo:PR:2', label: 'PR #2' },
  ])
  expect(leadingBareBeforeNamed.cleaned).not.toContain('https://github.com/org/repo/pull/1')

  const referenceStyle = parseIssueDescriptionSummary(
    '请核对 [参考链接][pr-ref] 的改动\n\n[pr-ref]: https://github.com/org/repo/pull/88',
    '其他标题'
  )
  expect(referenceStyle.refs).toEqual([{ key: 'github.com/org/repo:PR:88', label: 'PR #88' }])
  expect(referenceStyle.cleaned).toBe('请核对 参考链接 的改动')

  const urlInsideLinkText = parseIssueDescriptionSummary(
    '参考 [https://github.com/org/repo/pull/99](https://example.com/docs) 与 [https://github.com/org/repo/pull/77](https://github.com/org/repo/pull/42)',
    '其他标题'
  )
  expect(urlInsideLinkText.refs).toEqual([{ key: 'github.com/org/repo:PR:42', label: 'PR #42' }])

  const commitSubpageAndZero = parseIssueDescriptionSummary(
    '检查 https://github.com/example-org/example-repo/pull/5448/commits/d5addc8763，忽略 https://github.com/example-org/example-repo/pull/0 与 https://gitlab.example/group/app/-/merge_requests/0',
    '其他标题'
  )
  expect(commitSubpageAndZero.refs).toEqual([
    { key: 'github.com/example-org/example-repo:PR:5448', label: 'PR #5448' },
  ])
  expect(
    parseChangeRequestUrl(
      'https://github.com/example-org/example-repo/pull/5448/commits/d5addc8763'
    )
  ).toMatchObject({
    provider: 'github',
    kind: 'PR',
    number: '5448',
    changeRequestUrl: 'https://github.com/example-org/example-repo/pull/5448',
  })
  expect(parseChangeRequestUrl('https://github.com/example-org/example-repo/pull/0')).toBeNull()
  expect(
    parseChangeRequestUrl('https://user:pass@github.com/example-org/example-repo/pull/5448')
  ).toBeNull()
})

it('deduplicates repeated IDs within a single incoming page without throwing or poisoning index', async () => {
  let calls = 0
  const sourceApi: PersonalHomeIssueSource = {
    myWork: {
      async page(input) {
        calls += 1
        if (!input?.cursor) return { items: [issue('p1')], nextCursor: 'c2' }
        if (input.cursor === 'c2') {
          return {
            items: [
              { ...issue('dup'), title: 'v1' },
              { ...issue('dup'), title: 'v2' },
            ],
            nextCursor: 'c3',
          }
        }
        return { items: [{ ...issue('dup'), title: 'v3' }, issue('p3')], nextCursor: null }
      },
    },
  }
  const source = createPersonalHomeIssuesSource([sourceApi], {
    scope: 'assigned',
    includeCompleted: false,
    order: 'attention',
    viewerIds: [1],
  })
  const unsubscribe = source.subscribe(() => {})
  try {
    await expect.poll(() => source.getSnapshot().rows[0].nextCursor).toBe('c2')
    await source.loadMore()
    expect(source.getSnapshot().rows[0]).toMatchObject({ error: false, nextCursor: 'c3' })
    expect(
      flattenPersonalHomeRowItems(source.getSnapshot().rows[0]).map(item => [item.id, item.title])
    ).toEqual([
      ['p1', 'p1'],
      ['dup', 'v2'],
    ])
    await source.loadMore()
    expect(calls).toBe(3)
    expect(source.getSnapshot().rows[0]).toMatchObject({ error: false, nextCursor: null })
    expect(
      flattenPersonalHomeRowItems(source.getSnapshot().rows[0]).map(item => [item.id, item.title])
    ).toEqual([
      ['p1', 'p1'],
      ['dup', 'v3'],
      ['p3', 'p3'],
    ])
  } finally {
    unsubscribe()
  }
})
