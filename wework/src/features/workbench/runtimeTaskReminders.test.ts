import type { RuntimeWorkListResponse } from '@/types/api'
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle/RuntimeTaskLifecycleStore'
import type { RuntimeTaskReminderItem } from './runtimeTaskReminders'
import { collectRuntimeTaskReminderItems, useRuntimeTaskReminders } from './runtimeTaskReminders'
import { createRuntimeTaskReminderSource } from './runtimeTaskReminderSource'
import { defaultAppPreferences } from '@/desktop/appPreferences'
import { defaultNotificationPreferences } from '@/features/notifications/notificationPreferences'
import { createUnlistedStandInTasksSource } from '@/features/notifications/unlistedStandInTasksSource'
import { useUnlistedStandInTasks } from '@/features/notifications/useUnlistedStandInTasks'
import { updateRuntimeWorkTask, removeRuntimeTasks } from './workbenchRuntimeHelpers'
import { createNotificationCenterSummary } from '@/features/notifications/notificationCenterSummary'
import { readCachedRemoteRuntimeWork, writeCachedRemoteRuntimeWork } from './remoteRuntimeWorkCache'
import { serializeTaskKeys } from './runtimeTaskLifecycle/taskKeyStorage'
import { sendSystemNotification } from './runtimeTaskSystemNotifications'
import { syncNotificationUnreadCount } from '@/desktop/trayNavigation'

vi.mock('@/desktop/windowFocus', () => ({
  isMainWindowFocused: () => false,
  subscribeMainWindowFocus: () => () => {},
}))
vi.mock('./runtimeTaskSystemNotifications', () => ({
  sendSystemNotification: vi.fn(),
}))
vi.mock('@/desktop/trayNavigation', () => ({ syncNotificationUnreadCount: vi.fn() }))
vi.mock('@/desktop/localExecutor', () => ({
  requestLocalExecutor: vi.fn().mockResolvedValue({ messages: [] }),
}))

function reminderItem(key: string): RuntimeTaskReminderItem {
  return {
    key,
    address: { deviceId: 'device-1', taskId: key },
    task: {
      taskId: key,
      workspacePath: '/workspace/repo',
      title: key,
      runtime: 'codex',
    },
    workspace: {
      deviceId: 'device-1',
      available: true,
      workspacePath: '/workspace/repo',
      tasks: [],
    },
    projectName: 'Project',
  }
}

describe('runtime task reminders', () => {
  test.each([10, 100, 1000])('only reads changed Issue bindings in a %i-task directory', size => {
    const { task, workspace } = reminderItem('0')
    let reads = 0
    const tasks = Array.from({ length: size }, (_, i) => ({
      ...task,
      taskId: String(i),
      running: false,
      runtimeHandle: {
        origin: {
          projectStore: 'local',
          cloudProjectId: 'space',
          get loopItemId() {
            reads++
            return String(i)
          },
        },
      },
    }))
    const initial: RuntimeWorkListResponse = {
      projects: [],
      chats: [{ ...workspace, remoteHostId: 'remote', tasks }],
      totalTasks: size,
    }
    const store = new RuntimeTaskLifecycleStore('issue-directory-' + size)
    const hook = renderHook(
      (runtimeWork: RuntimeWorkListResponse) =>
        useRuntimeTaskReminders({
          runtimeWork,
          lifecycleStore: store,
          lifecycleSnapshot: store.getSnapshot(),
        }),
      { initialProps: initial }
    )
    expect(reads).toBe(size)
    const first = { deviceId: 'remote', taskId: '0' }
    const active = updateRuntimeWorkTask(initial, first, { running: true })
    reads = 0
    hook.rerender(active)
    const observed = hook.result.current.runningProjectIssues!
    expect([...observed.keys()]).toEqual(['["local","space","0"]'])
    expect(reads).toBe(1)

    const second = { deviceId: workspace.deviceId, taskId: '1' }
    const both = updateRuntimeWorkTask(active, second, { running: true })
    const removed = removeRuntimeTasks(both, [{ deviceId: workspace.deviceId, taskId: '0' }])
    reads = 0
    hook.rerender(removed)
    expect([...hook.result.current.runningProjectIssues!.keys()]).toEqual(['["local","space","1"]'])
    expect(reads).toBe(1)
    expect([...observed.keys()]).toEqual(['["local","space","0"]'])
  })

  test('publishes only keys whose visible unread membership changes', () => {
    const store = new RuntimeTaskLifecycleStore('reminder-unread-key-changes')
    const source = createRuntimeTaskReminderSource(store)
    const changes: string[][] = []
    const stopChanges = source.subscribeKeyChanges(keys => changes.push([...keys].sort()))
    const input = {
      items: [],
      listedItems: [],
      preferences: defaultAppPreferences,
      notificationPreferences: defaultNotificationPreferences,
    }
    let stop = () => {}
    const update = (counts: [string, number][]) => {
      stop()
      stop = source.subscribe(() => {}, { ...input, unreadMessageCounts: new Map(counts) })
    }
    try {
      update([
        ['first', 1],
        ['second', 1],
      ])
      expect(changes).toEqual([['first', 'second']])
      const unread = source.getSnapshot()
      update([
        ['first', 2],
        ['second', 1],
      ])
      expect(source.getSnapshot()).toBe(unread)
      expect(changes).toHaveLength(1)
      update([
        ['second', 1],
        ['third', 1],
      ])
      expect(changes).toEqual([
        ['first', 'second'],
        ['first', 'third'],
      ])
      expect(source.getSnapshot()).toEqual(new Set(['second', 'third']))
    } finally {
      stop()
      stopChanges()
    }
  })

  test('keeps the read action stable when another task starts', () => {
    const store = new RuntimeTaskLifecycleStore('reminder-read-action-identity')
    const { result, rerender } = renderHook(
      lifecycleSnapshot =>
        useRuntimeTaskReminders({ runtimeWork: null, lifecycleStore: store, lifecycleSnapshot }),
      { initialProps: store.getSnapshot() }
    )
    const markRead = result.current.markRuntimeTaskRead

    store.executorStarted(reminderItem('other').address)
    rerender(store.getSnapshot())

    expect(result.current.hasRunningTasks).toBe(true)
    expect(result.current.markRuntimeTaskRead).toBe(markRead)
  })

  test('preserves unaffected listed and loaded rows across actual lifecycle snapshots', async () => {
    const items = ['listed', 'ordinary'].map(taskId => ({
      ...reminderItem(taskId),
      key: `device-1\0${taskId}`,
    }))
    const hidden = reminderItem('hidden-stand-in')
    const hiddenTask = { ...hidden.task, runtimeHandle: { origin: { type: 'stand_in_identity' } } }
    const readTask = vi.fn(async (_deviceId: string, taskId: string) => ({
      success: true,
      task: taskId === hidden.address.taskId ? hiddenTask : reminderItem(taskId).task,
    }))
    const reader = { readTask }
    const store = new RuntimeTaskLifecycleStore('reminder-row-identity-test')
    for (const item of items) store.syncRuntimeTask(item.address, item.task)
    store.syncRuntimeTask(hidden.address, hiddenTask)
    const { result, rerender } = renderHook(
      snapshot => useUnlistedStandInTasks(items, snapshot, store, reader).rows,
      { initialProps: store.getSnapshot() }
    )
    await waitFor(() => expect(result.current).toHaveLength(3))
    const rows = result.current
    for (const row of rows) expect(row.lifecycle).toBe(store.getTask(row.address))

    act(() => store.executorStarted(items[1].address))
    rerender(store.getSnapshot())
    expect(result.current[0]).toBe(rows[0])
    expect(result.current[1]).not.toBe(rows[1])
    expect(result.current[1].lifecycle).toBe(store.getTask(items[1].address))
    expect(result.current[2]).toBe(rows[2])
    expect(readTask).toHaveBeenCalledTimes(1)

    const updated = result.current
    act(() =>
      store.syncRuntimeTask(reminderItem('unrelated').address, reminderItem('unrelated').task)
    )
    rerender(store.getSnapshot())
    await waitFor(() => expect(readTask).toHaveBeenCalledTimes(2))
    expect(result.current).toBe(updated)
  })

  test('does not restart exhausted hidden-task retries when only listed work changes', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const listed = { ...reminderItem('listed'), key: 'device-1\0listed' }
    const hidden = reminderItem('hidden')
    const items = [listed]
    const store = new RuntimeTaskLifecycleStore('reminder-retry-budget-test')
    store.syncRuntimeTask(listed.address, listed.task)
    store.syncRuntimeTask(hidden.address, hidden.task)
    const readTask = vi.fn().mockRejectedValue(new Error('unavailable'))
    const reader = { readTask }
    const hook = renderHook(
      snapshot => useUnlistedStandInTasks(items, snapshot, store, reader).rows,
      {
        initialProps: store.getSnapshot(),
      }
    )
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500)
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(readTask).toHaveBeenCalledTimes(3)
      act(() => store.executorStarted(listed.address))
      hook.rerender(store.getSnapshot())
      expect(readTask).toHaveBeenCalledTimes(3)

      act(() => store.executorStarted(hidden.address))
      hook.rerender(store.getSnapshot())
      expect(readTask).toHaveBeenCalledTimes(4)
      hook.unmount()
      await vi.runOnlyPendingTimersAsync()
      expect(readTask).toHaveBeenCalledTimes(4)
    } finally {
      hook.unmount()
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  test('reuses unchanged listed reminder rows when one task starts a turn', () => {
    const store = new RuntimeTaskLifecycleStore('listed-reminder-update-test')
    const items = ['first-listed', 'second-listed'].map(id => {
      const item = reminderItem(id)
      store.syncRuntimeTask(item.address, item.task)
      return { ...item, key: store.getTask(item.address)!.key }
    })
    const initial = store.getSnapshot()
    const firstSnapshot = initial.tasks.get(items[0].key)
    const secondSnapshot = initial.tasks.get(items[1].key)
    const { result, rerender } = renderHook(
      snapshot => useUnlistedStandInTasks(items, snapshot, store).rows,
      { initialProps: initial }
    )
    const [firstRow, secondRow] = result.current
    expect(firstRow.lifecycle).toBe(firstSnapshot)
    expect(secondRow.lifecycle).toBe(secondSnapshot)

    store.turnStarted(items[0].address, 'turn-1')
    const updated = store.getTask(items[0].address)
    rerender(store.getSnapshot())

    expect(result.current[0]).not.toBe(firstRow)
    expect(result.current[0].lifecycle).toBe(updated)
    expect(result.current[1]).toBe(secondRow)
  })

  test('keeps the mark-read action stable across lifecycle updates for one store', async () => {
    const item = reminderItem('running-reminder')
    const runtimeWork = {
      projects: [],
      chats: [{ ...item.workspace, tasks: [item.task] }],
      totalTasks: 1,
    }
    const firstStore = new RuntimeTaskLifecycleStore('stable-reminder-action-test')
    firstStore.syncRuntimeWork(runtimeWork)
    const { result, rerender } = renderHook(
      ({ store }: { store: RuntimeTaskLifecycleStore }) =>
        useRuntimeTaskReminders({
          runtimeWork,
          lifecycleStore: store,
          lifecycleSnapshot: store.getSnapshot(),
        }),
      { initialProps: { store: firstStore } }
    )
    const initialAction = result.current.markRuntimeTaskRead

    await act(async () => {
      firstStore.turnStarted(item.address, 'turn-1')
      rerender({ store: firstStore })
    })
    expect(result.current.items[0].lifecycle?.turn.id).toBe('turn-1')
    expect(result.current.markRuntimeTaskRead).toBe(initialAction)

    const nextStore = new RuntimeTaskLifecycleStore('new-reminder-action-test')
    const markRead = vi.spyOn(nextStore, 'markRead')
    await act(async () => rerender({ store: nextStore }))
    expect(result.current.markRuntimeTaskRead).not.toBe(initialAction)
    await act(async () => result.current.markRuntimeTaskRead(item.address))
    expect(markRead).toHaveBeenCalledWith(item.address)
  })

  test('reuses unchanged lifecycle projections when another listed task starts', () => {
    const store = new RuntimeTaskLifecycleStore('reminder-lifecycle-row-identity')
    const workspace = notificationItem('device-1').workspace
    const runtimeWork = {
      projects: [],
      chats: [{ ...workspace, tasks: [reminderItem('first').task, reminderItem('second').task] }],
      totalTasks: 2,
    }
    store.syncRuntimeWork(runtimeWork)
    const items = collectRuntimeTaskReminderItems(runtimeWork)
    const { result, rerender } = renderHook(
      snapshot => useUnlistedStandInTasks(items, snapshot, store).rows,
      {
        initialProps: store.getSnapshot(),
      }
    )
    const [first, second] = result.current
    expect(second.lifecycle).toBeDefined()

    store.executorStarted(first.address)
    rerender(store.getSnapshot())

    expect(result.current[0].lifecycle?.derived.isRunning).toBe(true)
    expect(result.current[1]).toBe(second)
  })

  test('discovers hidden stand-in work from task metadata without loading its transcript', async () => {
    const hidden = reminderItem('hidden-stand-in')
    const ordinary = reminderItem('hidden-ordinary')
    const task = { ...hidden.task, runtimeHandle: { origin: { initiatedBy: 'stand_in' } } }
    const readTask = vi.fn(async (_deviceId: string, taskId: string) => ({
      success: true,
      task: taskId === hidden.address.taskId ? task : ordinary.task,
    }))
    const source = createUnlistedStandInTasksSource({ readTask })
    const stop = source.subscribe(vi.fn(), [
      { key: hidden.key, address: hidden.address, signature: '1' },
      { key: ordinary.key, address: ordinary.address, signature: '1' },
    ])
    try {
      await waitFor(() => expect(source.getSnapshot().get(hidden.key)?.task).toBe(task))
      expect(source.getSnapshot().has(ordinary.key)).toBe(false)
    } finally {
      stop()
    }
  })

  test('only reads hidden tasks whose native summary cannot rule out a stand-in', async () => {
    const ordinary = reminderItem('ordinary-native')
    const cached = reminderItem('cached-native')
    const standIn = reminderItem('stand-in-native')
    const store = new RuntimeTaskLifecycleStore('unlisted-native-summary-test')
    store.syncRuntimeTask(ordinary.address, {
      ...ordinary.task,
      runtimeHandle: { threadId: null },
    })
    store.syncRuntimeTask(cached.address, {
      ...cached.task,
      cachedProjection: true,
      runtimeHandle: { threadId: null },
    })
    const standInTask = {
      ...standIn.task,
      runtimeHandle: { threadId: 'stand-in-thread', origin: { initiatedBy: 'stand_in' } },
    }
    store.syncRuntimeTask(standIn.address, standInTask)
    const calls: string[] = []
    const reader = {
      async readTask(_deviceId: string, taskId: string) {
        calls.push(taskId)
        return taskId === standIn.task.taskId
          ? { success: true, task: standInTask }
          : { success: true, task: cached.task }
      },
    }
    const { result } = renderHook(
      () => useUnlistedStandInTasks([], store.getSnapshot(), store, reader).rows
    )
    await waitFor(() =>
      expect(result.current.map(item => item.task.taskId)).toEqual([standIn.task.taskId])
    )
    expect(calls).toEqual([cached.task.taskId, standIn.task.taskId])
  })

  test('discovers hidden pending work without adding it to visible unread badges', () => {
    const item = reminderItem('hidden-pending')
    const older = reminderItem('older-hidden')
    const work = { projects: [], chats: [], totalTasks: 0 }
    const store = new RuntimeTaskLifecycleStore('hidden-pending-reminder-test')
    store.syncRuntimeTask(older.address, older.task)
    store.syncRuntimeTask(item.address, { ...item.task, interactionStatus: 'awaitingUserReply' })
    const { result } = renderHook(() =>
      useRuntimeTaskReminders({
        runtimeWork: work,
        lifecycleStore: store,
        lifecycleSnapshot: store.getSnapshot(),
      })
    )
    expect(result.current.items.map(row => row.address.taskId)).toEqual(['hidden-pending'])
    expect(result.current.unreadCount).toBe(0)
    expect(result.current.unreadTaskKeys.size).toBe(0)

    act(() => store.userInputRequested(older.address, 'async'))
    expect(result.current.items.map(row => row.address.taskId)).toEqual([
      'older-hidden',
      'hidden-pending',
    ])

    act(() => store.userInputResponded(item.address))
    expect(result.current.items.map(row => row.address.taskId)).toEqual(['older-hidden'])
  })
})

function notificationItem(deviceId: string): RuntimeTaskReminderItem {
  return {
    key: `${deviceId}\0task-1`,
    address: { deviceId, taskId: 'task-1', workspacePath: '/workspace/repo' },
    task: {
      taskId: 'task-1',
      workspacePath: '/workspace/repo',
      title: 'Task',
      runtime: 'codex',
    },
    workspace: {
      deviceId,
      available: true,
      workspacePath: '/workspace/repo',
      tasks: [],
    },
    projectName: 'Project',
  }
}

const silentTaskOrigins = [
  { type: 'stand_in_schedule', memoryReview: true },
  { type: 'stand_in_coordinator' },
]

test.each(
  silentTaskOrigins.flatMap(origin =>
    ['task list', 'executor snapshot', 'earlier running snapshot'].map(source => ({
      origin,
      source,
      type: origin.type,
    }))
  )
)(
  'keeps $type results silent when the origin is available in the $source',
  async ({ origin, source: originSource }) => {
    const send = vi.mocked(sendSystemNotification)
    send.mockClear()
    const store = new RuntimeTaskLifecycleStore(`silent-reminder-${origin.type}-${originSource}`)
    const item = notificationItem('device-1')
    const scheduled = {
      ...item.task,
      runtimeHandle: { origin: { type: 'stand_in_schedule' } },
    }
    const background = {
      ...scheduled,
      taskId: 'background-task',
      runtimeHandle: { origin },
    }
    const reported = {
      ...scheduled,
      taskId: 'reported-by-assistant',
      runtimeHandle: {
        ...scheduled.runtimeHandle,
        executionRequest: { standInReportTo: { userId: 7, taskId: 'stand-in-chat-7-primary' } },
      },
    }
    const work = {
      projects: [],
      chats: [
        {
          ...item.workspace,
          tasks: [
            originSource === 'task list' ? background : { ...background, runtimeHandle: undefined },
            scheduled,
            reported,
          ],
        },
      ],
      totalTasks: 3,
    }
    const items = collectRuntimeTaskReminderItems(work)
    store.syncRuntimeWork(work)
    if (originSource === 'earlier running snapshot') {
      store.syncRuntimeTask(items[0].address, { ...background, running: true, updatedAt: 1000 })
      store.syncRuntimeWork({
        ...work,
        chats: [
          {
            ...work.chats[0],
            tasks: [
              {
                ...items[0].task,
                running: false,
                status: 'completed',
                completedAt: 2000,
                updatedAt: 2000,
              },
              scheduled,
              reported,
            ],
          },
        ],
      })
    } else if (originSource === 'executor snapshot') {
      store.syncRuntimeTask(items[0].address, background)
    }
    const settlingItems = originSource === 'earlier running snapshot' ? items.slice(1) : items
    for (const { address } of settlingItems) {
      store.executorStarted(address)
      store.turnStarted(address, 'turn-1')
      store.turnSettled(address, 'turn-1', 'succeeded')
      store.executorSettled(address)
    }
    expect([...store.getSnapshot().unreadTaskKeys]).toEqual([items[1].key, items[2].key])
    const source = createRuntimeTaskReminderSource(store)
    const stop = source.subscribe(() => {}, {
      items,
      listedItems: items,
      unreadMessageCounts: new Map(),
      preferences: defaultAppPreferences,
      notificationPreferences: {
        ...defaultNotificationPreferences,
        tasks: { in_app: true, system: true, im: null },
        stand_in: { in_app: true, system: true, im: true },
      },
    })
    try {
      await waitFor(() =>
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({
            address: expect.objectContaining({ taskId: scheduled.taskId }),
          })
        )
      )
      expect(send.mock.calls.map(([notification]) => notification.address?.taskId)).toEqual([
        scheduled.taskId,
      ])
      expect([...source.getSnapshot()]).toEqual([items[1].key, items[2].key])
    } finally {
      stop()
    }
  }
)

test.each(silentTaskOrigins)('clears cached $type unread markers', async origin => {
  const owner = `cached-silent-reminder-${origin.type}`
  const item = notificationItem('remote-device')
  const background = {
    ...item.task,
    taskId: 'background-task',
    runtimeHandle: { origin: { ...origin, userId: 7 } },
  }
  const work = {
    projects: [],
    chats: [{ ...item.workspace, tasks: [background, item.task] }],
    totalTasks: 2,
  }
  const unreadStorageKey = `wework.runtimeTaskLifecycle.${owner}.unread.v2`
  localStorage.setItem(
    unreadStorageKey,
    serializeTaskKeys(collectRuntimeTaskReminderItems(work).map(({ key }) => key))
  )
  writeCachedRemoteRuntimeWork(owner, work)
  const cachedWork = readCachedRemoteRuntimeWork(owner)
  expect(cachedWork.chats[0]?.tasks[0]?.runtimeHandle).toEqual({ origin })
  const store = new RuntimeTaskLifecycleStore(owner)
  store.syncRuntimeWork(cachedWork)
  const { result, unmount } = renderHook(() =>
    useRuntimeTaskReminders({
      runtimeWork: cachedWork,
      lifecycleStore: store,
      lifecycleSnapshot: store.getSnapshot(),
    })
  )
  const bell = createNotificationCenterSummary()
  const stop = bell.subscribe(() => {}, {
    taskSource: result.current,
    collaborationUnreadCount: 0,
    generalInbox: null,
  })
  try {
    expect(bell.getSnapshot().unreadCount).toBe(1)
    expect(bell.getSnapshot().unreadTasks.map(({ task }) => task.taskId)).toEqual([
      item.task.taskId,
    ])
    expect(localStorage.getItem(unreadStorageKey)).toBe(serializeTaskKeys([item.key]))
  } finally {
    stop()
    unmount()
    await act(async () => {})
  }
})

test('keeps the notification summary and native badge stable across read task updates', async () => {
  const badge = vi.mocked(syncNotificationUnreadCount)
  badge.mockClear()
  const bell = createNotificationCenterSummary()
  const input = {
    taskSource: null,
    collaborationUnreadCount: 0,
    generalInbox: null,
  }
  const listener = vi.fn()
  const stop = bell.subscribe(listener, input)
  const snapshot = bell.getSnapshot()
  stop()

  const item = reminderItem('read-task')
  const taskSource = {
    items: [item],
    unreadTaskKeys: new Set<string>(),
    markRuntimeTaskRead: vi.fn(),
  }
  const stopRead = bell.subscribe(listener, { ...input, taskSource })
  expect(bell.getSnapshot()).toBe(snapshot)
  expect(listener).not.toHaveBeenCalled()
  expect(badge.mock.calls).toEqual([[0]])
  stopRead()

  const stopUnread = bell.subscribe(listener, {
    ...input,
    taskSource: { ...taskSource, unreadTaskKeys: new Set([item.key]) },
  })
  expect(bell.getSnapshot().sortedTasks).toEqual([item])
  expect(listener).toHaveBeenCalledTimes(1)
  expect(badge.mock.calls).toEqual([[0], [1]])
  stopUnread()
  await act(async () => {})
  expect(badge.mock.calls).toEqual([[0], [1], [0]])
})

test('notifies once when an unread completion survives a device alias migration', async () => {
  localStorage.setItem(
    'wework.notification-preferences:active',
    JSON.stringify({ tasks: { in_app: true, system: true, im: null } })
  )
  const send = vi.mocked(sendSystemNotification)
  send.mockClear()
  const store = new RuntimeTaskLifecycleStore('alias-notification-test')
  const alias = notificationItem('alias-device')
  const canonical = notificationItem('canonical-device')
  const runtimeWorkFor = (item: RuntimeTaskReminderItem): RuntimeWorkListResponse => ({
    projects: [
      {
        project: { key: 'project-1', id: 1, name: 'Project' },
        deviceWorkspaces: [
          {
            deviceId: item.address.deviceId,
            remoteHostId: alias.address.deviceId,
            available: true,
            workspacePath: '/workspace/repo',
            tasks: [item.task],
          },
        ],
      },
    ],
    chats: [],
    totalTasks: 1,
  })
  store.syncRuntimeWork(runtimeWorkFor(alias))
  store.executorStarted(alias.address)
  store.turnStarted(alias.address, 'turn-1')
  store.turnSettled(alias.address, 'turn-1', 'succeeded')
  store.executorSettled(alias.address)
  const useReminders = (item: RuntimeTaskReminderItem) =>
    useRuntimeTaskReminders({
      runtimeWork: runtimeWorkFor(item),
      lifecycleStore: store,
      lifecycleSnapshot: store.getSnapshot(),
    })

  const { rerender, unmount } = renderHook(useReminders, { initialProps: alias })
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  act(() => {
    store.syncRuntimeWork(runtimeWorkFor(canonical))
    rerender(canonical)
  })
  await new Promise(resolve => setTimeout(resolve, 200))
  expect(send).toHaveBeenCalledTimes(1)
  unmount()

  const restarted = new RuntimeTaskLifecycleStore('alias-notification-test')
  restarted.syncRuntimeWork(runtimeWorkFor(canonical))
  const { result } = renderHook(() =>
    useRuntimeTaskReminders({
      runtimeWork: runtimeWorkFor(canonical),
      lifecycleStore: restarted,
      lifecycleSnapshot: restarted.getSnapshot(),
    })
  )
  expect(result.current.unreadCount).toBe(1)
  await act(async () => {})
  expect(send).toHaveBeenCalledTimes(1)
})
