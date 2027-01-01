// Register provider mocks before importing modules that consume them.
import { context, harness, view } from './runtimeInteractionsProvider.fixtures'
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { TaskSource } from './NotificationTaskSourceContext'
import {
  cacheNotificationPreferences,
  defaultNotificationPreferences,
} from './notificationPreferences'
import {
  interactionQuestion,
  interactionTask,
  interactionTranscript,
} from './runtimeInteractions.fixtures'
import { requestUserInputPayloadKey } from '@wegent/chat-core/runtime-user-input'
import { createQuestionReceipts } from './questionReceipts'
import { createPendingQuestionSelector } from '@/components/layout/requestUserInputOverlay'
import { projectRuntimePaneTranscript } from '@/features/workbench/runtimeTaskLifecycle/projection'
import { canReplyToInteraction, interactionId } from './runtimeInteractions'
import { useSidebarReadTime } from './sidebarReadTime'
import { createRuntimeInteractionsPageState } from './runtimeInteractionsPageState'
import { orderWorkRows } from './pendingWorkRows'
import { weworkInteractionScheme } from './scheme'

const remoteTask = {
  ...interactionTask,
  key: 'remote\0remote-review',
  address: { ...interactionTask.address, deviceId: 'remote', taskId: 'remote-review' },
  task: { ...interactionTask.task, taskId: 'remote-review', title: 'Remote order review' },
  workspace: { ...interactionTask.workspace, deviceId: 'remote' },
}

async function discoverQuestions(focused: boolean) {
  cacheNotificationPreferences('test:1', {
    ...defaultNotificationPreferences,
    tasks: { in_app: true, system: true, im: null },
  })
  harness.desktop = true
  harness.focused = focused
  harness.host.mockImplementation(async method =>
    method === 'notification.pendingReplies' ? [] : undefined
  )
  const rendered = view(interactionQuestion, interactionTask, false, undefined, false)
  await waitFor(() => expect(harness.list).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(context!.loading).toBe(false))
  harness.list.mockImplementation(async ({ deviceId }) => {
    const task = deviceId === remoteTask.address.deviceId ? remoteTask : interactionTask
    return {
      projects: [],
      chats: [{ ...task.workspace, deviceId, tasks: [task.task] }],
      totalTasks: 1,
    }
  })
  harness.transcript.mockImplementation(async request => {
    const remote = request.taskId === remoteTask.address.taskId
    return interactionTranscript(
      {
        ...interactionQuestion,
        itemId: remote ? 'remote-choice' : 'local-choice',
        questions: [
          {
            ...interactionQuestion.questions![0],
            question: remote ? 'Remote question only' : 'Local question only',
          },
        ],
      },
      remote ? 'turn-remote' : 'turn-local'
    )
  })
  rendered.rerenderSource({
    ...rendered.taskSource,
    devices: [
      { device_id: interactionTask.address.deviceId, status: 'online' },
      { device_id: remoteTask.address.deviceId, status: 'online' },
    ] as TaskSource['devices'],
  })
  await act(async () => {
    await context!.refresh()
  })
  await waitFor(() => expect(context!.pending).toHaveLength(2))
  expect(rendered.taskSource.items).toEqual([])
  expect(new Set(context!.pending.map(item => item.task.address.deviceId))).toEqual(
    new Set([interactionTask.address.deviceId, remoteTask.address.deviceId])
  )
  expect(harness.list).toHaveBeenCalledWith({
    pendingOnly: true,
    preferCached: true,
    deviceId: remoteTask.address.deviceId,
  })
}

describe('cross-device human input', () => {
  it('keeps the newest read times per source when two windows clear badges before storage events arrive', async () => {
    // The first host commit succeeds, but the browser cache is over quota until the next write.
    const durable = new Map<string, string>()
    harness.readStorage.mockImplementation(async (key: string) => durable.get(key) ?? null)
    harness.commitStorage.mockImplementation(async (key: string, value: string) => {
      await harness.flushStorage()
      if (durable.has(key)) localStorage.setItem(key, value)
      durable.set(key, value)
    })
    const openWindow = () => renderHook(() => useSidebarReadTime('test:1', 'pending')).result
    const first = openWindow()
    const second = openWindow()
    await act(async () => {
      await Promise.all([
        first.current.markAllRead({ questions: 20, issues: 10 }),
        second.current.markAllRead({ questions: 10, issues: 30 }),
      ])
    })
    const expected = { questions: 20, issues: 30 }
    expect([...durable.values()].map(value => JSON.parse(value))).toEqual([expected])
    expect(second.current.readAt).toEqual(expected)
    expect(openWindow().current.readAt).toEqual(expected)
  })

  it('hides only accepted async requests when a grouped task returns after receipt cleanup', () => {
    const receipts = createQuestionReceipts('test:1:accepted:')
    const first = { ...interactionQuestion, interactionScope: 'first' }
    const second = { ...interactionQuestion, interactionScope: 'second' }
    const messages = [first, second].flatMap(
      payload => projectRuntimePaneTranscript(interactionTranscript(payload)).messages
    )
    const select = createPendingQuestionSelector()
    const grouped = select(messages)
    expect(select(messages.slice())).toBe(grouped)
    const firstId = interactionId(interactionTask, requestUserInputPayloadKey(first)!)
    const secondId = interactionId(interactionTask, requestUserInputPayloadKey(second)!)
    localStorage.setItem('test:1:accepted:' + firstId, 'true')
    localStorage.setItem('test:1:accepted:' + secondId, JSON.stringify('dismissed'))
    const hidden = new Set<string>()
    const skip = vi.fn((requests: (typeof interactionQuestion)[]) =>
      requests.forEach(request => hidden.add(requestUserInputPayloadKey(request)!))
    )
    receipts.observe(remoteTask.address, grouped.requests, skip)()
    expect(hidden.size).toBe(0)
    receipts.observe(interactionTask.address, grouped.requests, skip)()
    expect(select(messages, hidden).requests).toBe(grouped.requests)
    expect(select(messages, hidden).form).toEqual(second)
    localStorage.removeItem('test:1:accepted:' + firstId)
    hidden.clear()
    skip.mockClear()
    const stop = receipts.observe(interactionTask.address, grouped.requests, skip)
    expect(select(messages, hidden).form).toEqual(second)
    receipts.receive(secondId)
    receipts.receive(secondId)
    expect(skip).toHaveBeenCalledTimes(2)
    expect(select(messages, hidden).form).toBeNull()
    stop()
  })

  it('rediscovers tasks only when their relevant fields change', async () => {
    vi.useFakeTimers()
    try {
      const task = {
        ...interactionTask,
        task: { ...interactionTask.task, updatedAt: null },
      }
      const rendered = view(interactionQuestion, task)
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(harness.list).toHaveBeenCalledTimes(1)
      expect(context!.loading).toBe(false)

      const renamedTask = {
        ...task,
        task: { ...task.task, title: 'Renamed task', updatedAt: undefined },
      }
      rendered.rerenderSource({ ...rendered.taskSource, items: [renamedTask] })
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(harness.list).toHaveBeenCalledTimes(1)

      rendered.rerenderSource({
        ...rendered.taskSource,
        items: [{ ...renamedTask, task: { ...renamedTask.task, updatedAt: 123 } }],
      })
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(harness.list).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the visible state stable when background discovery finds no changes', async () => {
    vi.useFakeTimers()
    try {
      const rendered = view(interactionQuestion, interactionTask, false, undefined, false)
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(context!.loading).toBe(false)
      const discovered = context
      const reads = harness.list.mock.calls.length

      await act(() => vi.advanceTimersByTimeAsync(5_000))

      expect(harness.list.mock.calls.length).toBeGreaterThan(reads)
      expect(context).toBe(discovered)

      rendered.rerenderSource({
        ...rendered.taskSource,
        items: [
          {
            ...interactionTask,
            task: {
              ...interactionTask.task,
              interactionStatus: undefined,
              updatedAt: new Date().toISOString(),
            },
          },
        ],
      })
      await act(() => vi.advanceTimersByTimeAsync(0))

      expect(context).toBe(discovered)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows in-app reminders for local and remote questions absent from the sidebar', async () => {
    await discoverQuestions(true)
    const questions = new Set<string>()
    for (let index = 0; index < 2; index++) {
      await waitFor(() => expect(context!.notice).not.toBeNull())
      questions.add(context!.notice!.question)
      act(() => context!.dismissNotice())
    }
    expect(questions).toEqual(new Set(['Local question only', 'Remote question only']))
    expect(context!.notice).toBeNull()
    expect(context!.pending).toHaveLength(2)
    expect(harness.host.mock.calls.filter(([method]) => method === 'notification.show')).toEqual([])
  })

  it('delivers both system reminders and routes a remote answer to its original task', async () => {
    await discoverQuestions(false)
    const notifications = () =>
      harness.host.mock.calls.filter(([method]) => method === 'notification.show')
    await waitFor(() => expect(notifications()).toHaveLength(2))
    const remote = context!.pending.find(item => item.task.address.deviceId === 'remote')!
    expect(notifications().map(([, payload]) => payload)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: interactionTask.task.title,
          body: 'Local question only',
        }),
        expect.objectContaining({
          title: remoteTask.task.title,
          body: 'Remote question only',
          url: weworkInteractionScheme(remote.task.address, remote.requestKey),
        }),
      ])
    )
    expect(canReplyToInteraction(remote)).toBe(true)
    harness.transcript.mockClear()
    await act(async () => {
      expect(await context!.respond(remote, 'keep')).toBe(true)
    })
    expect(harness.transcript).toHaveBeenCalledWith(expect.objectContaining(remote.task.address))
    expect(harness.send).toHaveBeenCalledWith(
      expect.objectContaining({ address: remote.task.address })
    )
    expect(harness.guide).not.toHaveBeenCalled()
    expect(context!.pending.map(item => item.task.address.deviceId)).toEqual(['device'])
    expect(context!.history).toEqual([
      expect.objectContaining({ id: remote.id, address: remote.task.address }),
    ])
  })
})

it('starts at the highest priority across sources and retains explicit selections', async () => {
  view()
  await waitFor(() => expect(context?.pending).toHaveLength(1))
  const page = createRuntimeInteractionsPageState(null, true)
  const assistant = {
    id: 'a',
    title: 'A',
    question: 'First response',
    timestamp: 1,
    source: 'stand_in' as const,
  }
  const issue = { ...assistant, id: 'p', timestamp: 3, source: 'project' as const }
  const second = { ...issue, id: 'q', timestamp: 2 }
  const request = context!.pending[0]
  const urgent = {
    ...issue,
    id: 'urgent',
    timestamp: 0,
    project: {
      item: { priority: 'urgent' } as import('@/api/deliveries').CloudMyWorkItem,
      store: 'local' as const,
      userId: 1,
      timestamp: 0,
      waitingSince: null,
    },
  }
  const mixed = orderWorkRows(
    [
      { ...issue, request },
      { ...assistant, request },
    ],
    [urgent]
  )
  expect(mixed.rows.map(row => row.id)).toEqual(['urgent', 'p', 'a'])
  expect(mixed.successor.get('urgent')).toBe('p')
  expect(mixed.successor.get('p')).toBe('a')
  const interactions = { ...context!, refresh: async () => {}, registerView: () => {} }
  function show(queue: ReturnType<typeof orderWorkRows>, loading = false) {
    const observation = page.observe({
      owner: 'main',
      active: true,
      originId: 'board',
      selectedId: null,
      twoPanes: true,
      queue,
      hasHandledWork: false,
      interactions: { ...interactions, loading },
    })
    const stop = observation.subscribe(() => {})
    const selected = observation.getSnapshot().selected
    stop()
    return selected
  }
  expect(show(orderWorkRows([assistant]), true)).toBe('a')
  expect(show(orderWorkRows([assistant], [issue, second]))).toBe('p')
  expect(show(orderWorkRows([assistant], [second]))).toBe('q')
  expect(show(orderWorkRows([assistant]))).toBe('a')
  await Promise.resolve()
  expect(show(orderWorkRows([assistant], [issue, second]), true)).toBe('p')
  expect(show(mixed)).toBe('urgent')
  page.setSelected('a')
  expect(show(orderWorkRows([assistant], [issue, second]))).toBe('a')
})
