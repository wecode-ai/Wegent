import type { ProjectChatMessage } from '@/api/backend/projectChatSocket'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { ApiError } from '@/api/http'
import { createIssueHumanRequestPolling } from '@/api/issueHumanRequests'
import { TaskActivityMessages } from './taskActivityMessages'
import { expect, test, vi } from 'vitest'
import { createTaskActivityState, type TaskActivityInput } from './taskActivityState'

const REFRESH_FAILED = 'workbench.project_chat_execution_refresh_failed'

test('Issue detail defers cloud 404 polls but allows reload and resumes after recovery', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers()
  onTestFinished(() => vi.useRealTimers())
  const missing = new ApiError('Issue not found', 404)
  const load = vi.fn().mockRejectedValue(missing)
  const resource = createAsyncResource('issue', load, createIssueHumanRequestPolling('backend'))
  const stop = resource.subscribe(() => {})
  onTestFinished(stop)
  await vi.advanceTimersByTimeAsync(295_000)
  expect(resource.getSnapshot()).toMatchObject({ status: 'error', error: missing })
  expect(load).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(5000)
  expect(load).toHaveBeenCalledTimes(2)
  load.mockResolvedValue({ items: [] })
  await resource.reload()
  expect(resource.getSnapshot().status).toBe('ready')
  load.mockRejectedValueOnce(new ApiError('Unavailable', 503))
  await vi.advanceTimersByTimeAsync(5000)
  expect(resource.getSnapshot().status).toBe('error')
  await vi.advanceTimersByTimeAsync(5000)
  expect(resource.getSnapshot().status).toBe('ready')
  const local = createIssueHumanRequestPolling('local')
  local.failure(missing)
  expect(local.refreshEnabled()).toBe(true)
})

function terminalMessage(issueId: string, sequenceNumber: number): ProjectChatMessage {
  return {
    messageId: String(sequenceNumber),
    sequenceNumber,
    projectId: 'project',
    taskId: issueId,
    sender: { type: 'agent', id: 'agent', name: 'Agent' },
    type: 'agent_status',
    status: 'completed',
    content: 'Progress',
    metadata: {},
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  }
}

test('a late history page cannot restore a deleted comment or remove its replies', () => {
  const messages = new TaskActivityMessages()
  const post: ProjectChatMessage = {
    ...terminalMessage('issue', 1),
    type: 'text',
    sender: { type: 'user', id: '1', name: 'Ada' },
  }
  const reply = { ...post, messageId: '2', sequenceNumber: 2, rootMessageId: post.messageId }
  messages.merge([post, reply])
  messages.remove(post.messageId)
  messages.merge([post])
  expect(messages.snapshot()()).toEqual([reply])
})

test('acknowledges the revision observed by the viewport before the next subscription commits', async () => {
  const task = { id: 'issue', version: 3, content_revision: 3, is_unread: true }
  let stored = {
    ...task,
    version: 5,
    content_revision: 5,
    is_unread: true,
  }
  let confirmedRead = false
  const markLoopItemRead = async (...args: [string, number | undefined, number | undefined]) => {
    if ((args[2] ?? 0) >= stored.content_revision) stored = { ...stored, is_unread: false }
    return stored
  }
  const api = { markLoopItemRead } as unknown as Parameters<typeof createTaskActivityState>[1]
  const source = createTaskActivityState(undefined, api, undefined, 'project', 'issue')
  const stop = source.subscribe(() => {}, {
    task,
    bindings: [],
    devices: [],
    notification: null,
    store: 'local',
    t: (key: string) => key,
    onTaskRead: updated => {
      confirmedRead = updated.is_unread === false
    },
  } as TaskActivityInput)
  try {
    await source.markRead(0, 5)
    expect(stored.is_unread).toBe(false)
    expect(confirmedRead).toBe(true)
  } finally {
    stop()
  }
})

test('refreshes execution facts once for a history batch and again for a new terminal message', async () => {
  const task = { id: 'issue', version: 1, status: 'pending' } as TaskActivityInput['task']
  const getLoopItem = vi.fn(async () => task)
  const onRefreshExecutionArtifacts = vi.fn()
  const source = createTaskActivityState(
    undefined,
    { getLoopItem } as unknown as Parameters<typeof createTaskActivityState>[1],
    undefined,
    'project',
    task.id
  )
  const input: TaskActivityInput = {
    task,
    bindings: [],
    devices: [],
    notification: null,
    store: 'backend',
    t: key => key,
    onRefreshExecutionArtifacts,
  }
  const message = (sequenceNumber: number) => terminalMessage(task.id, sequenceNumber)
  const stop = source.subscribe(() => {}, input)
  try {
    source.receiveMessages([message(1), message(2), message(3)])
    const resubscribe = source.subscribe(() => {}, input)
    resubscribe()
    await Promise.resolve()
    expect(getLoopItem).toHaveBeenCalledTimes(1)
    expect(onRefreshExecutionArtifacts).toHaveBeenCalledTimes(1)

    source.receiveMessages([message(2), message(3)])
    await Promise.resolve()
    expect(getLoopItem).toHaveBeenCalledTimes(1)

    source.receiveMessages([message(4)])
    await Promise.resolve()
    expect(getLoopItem).toHaveBeenCalledTimes(2)
    expect(onRefreshExecutionArtifacts).toHaveBeenCalledTimes(2)

    const completed = source.subscribe(() => {}, {
      ...input,
      task: { ...task, status: 'completed' },
    })
    source.receiveMessages([message(5)])
    await Promise.resolve()
    expect(getLoopItem).toHaveBeenCalledTimes(2)
    completed()
    const reopened = source.subscribe(() => {}, input)
    try {
      await Promise.resolve()
      expect(getLoopItem).toHaveBeenCalledTimes(3)
      expect(onRefreshExecutionArtifacts).toHaveBeenCalledTimes(3)
    } finally {
      reopened()
    }
  } finally {
    stop()
  }
})

test('a successful badge refresh clears only its own error', async () => {
  const task = { id: 'issue', version: 1, status: 'pending' } as TaskActivityInput['task']
  const getLoopItem = vi.fn(async () => task)
  const client = {
    subscribe: async () => ({
      snapshot: { messages: [], latestSequence: 0, currentUserId: 'me' },
      unsubscribe: () => {},
    }),
    deleteComment: async () => ({ badges_changed: true }),
  } as unknown as Parameters<typeof createTaskActivityState>[0]
  const source = createTaskActivityState(
    client,
    { getLoopItem } as unknown as Parameters<typeof createTaskActivityState>[1],
    undefined,
    'project',
    'issue'
  )
  const stop = source.subscribe(() => {}, {
    task,
    bindings: [],
    devices: [],
    notification: null,
    store: 'backend',
    t: key => key,
    onRefreshExecutionArtifacts: async () => {
      throw new Error('Offline')
    },
  })
  try {
    source.receiveMessages([terminalMessage(task.id, 1)])
    await vi.waitFor(() => expect(source.getSnapshot().refreshError).toBe(REFRESH_FAILED))
    getLoopItem.mockRejectedValueOnce(new Error('Offline'))
    await source.deleteComment('2')
    await vi.waitFor(() =>
      expect(source.getSnapshot().badgeRefreshError).toBe('workbench.project_chat_load_failed')
    )
    await source.deleteComment('3')
    await vi.waitFor(() => expect(source.getSnapshot().badgeRefreshError).toBeNull())
    expect(source.getSnapshot().refreshError).toBe(REFRESH_FAILED)
  } finally {
    stop()
  }
})

test('keeps a failed terminal batch pending without restoring failures superseded by a newer refresh', async () => {
  const task = { id: 'issue', version: 1, status: 'pending' } as TaskActivityInput['task']
  const updated = { ...task, version: 2 }
  const newer = { ...task, version: 3 }
  const getLoopItem = vi.fn(async () => updated).mockRejectedValueOnce(new Error('Offline'))
  const onTaskUpdated = vi.fn()
  const onRefreshExecutionArtifacts = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const source = createTaskActivityState(
    undefined,
    { getLoopItem } as unknown as Parameters<typeof createTaskActivityState>[1],
    undefined,
    'project',
    task.id
  )
  const input: TaskActivityInput = {
    task,
    bindings: [],
    devices: [],
    notification: null,
    store: 'backend',
    t: key => key,
    onTaskUpdated,
    onRefreshExecutionArtifacts,
  }
  let finishArtifacts!: () => void
  const firstArtifacts = new Promise<void>(resolve => {
    finishArtifacts = resolve
  })
  let finishRecovery!: () => void
  const recoveryArtifacts = new Promise<void>(resolve => {
    finishRecovery = resolve
  })
  const artifactResubscribed = vi.fn()
  onRefreshExecutionArtifacts.mockImplementationOnce(async () => {
    await firstArtifacts
    // Completing an artifact request changes bindings and resubscribes the view.
    source.subscribe(() => {}, { ...input, bindings: [] })()
    artifactResubscribed()
  })
  const stop = source.subscribe(() => {}, input)
  let rejectOlder!: (reason: Error) => void
  const older = new Promise<TaskActivityInput['task']>((_, reject) => {
    rejectOlder = reject
  })
  try {
    source.receiveMessages([terminalMessage(task.id, 1), terminalMessage(task.id, 2)])
    await vi.waitFor(() => expect(source.getSnapshot().refreshError).toBe(REFRESH_FAILED))
    expect(getLoopItem).toHaveBeenCalledTimes(1)
    finishArtifacts()
    await vi.waitFor(() => expect(artifactResubscribed).toHaveBeenCalledOnce())
    expect(getLoopItem).toHaveBeenCalledTimes(1)
    expect(onRefreshExecutionArtifacts).toHaveBeenCalledTimes(1)

    // A device-list change retries the same batch even with no new message.
    onRefreshExecutionArtifacts.mockReturnValueOnce(recoveryArtifacts)
    source.subscribe(() => {}, { ...input, devices: [] })()
    await vi.waitFor(() => expect(onTaskUpdated).toHaveBeenCalledWith(updated))
    expect(getLoopItem).toHaveBeenCalledTimes(2)
    expect(source.getSnapshot().refreshError).toBe(REFRESH_FAILED)
    finishRecovery()
    await vi.waitFor(() => expect(source.getSnapshot().refreshError).toBeNull())

    getLoopItem.mockReturnValueOnce(older).mockResolvedValueOnce(newer)
    source.receiveMessages([terminalMessage(task.id, 3)])
    source.receiveMessages([terminalMessage(task.id, 4)])
    await vi.waitFor(() => expect(onTaskUpdated).toHaveBeenCalledWith(newer))
    rejectOlder(new Error('Stale failure'))
    await older.catch(() => {})
    await Promise.resolve()

    source.subscribe(() => {}, input)()
    expect(getLoopItem).toHaveBeenCalledTimes(4)
    expect(source.getSnapshot().refreshError).toBeNull()
  } finally {
    finishArtifacts()
    finishRecovery()
    rejectOlder(new Error('Test finished'))
    await older.catch(() => {})
    stop()
  }
})

test('an artifact failure with an existing binding remains retryable and recovery preserves unrelated errors', async () => {
  const task = { id: 'issue', version: 1, status: 'pending' } as TaskActivityInput['task']
  const getLoopItem = vi.fn(async () => task)
  const onRefreshExecutionArtifacts = vi
    .fn<(propagateFailure?: boolean) => Promise<void>>()
    .mockRejectedValueOnce(new Error('Artifacts offline'))
    .mockRejectedValueOnce(new Error('Artifacts still offline'))
  let finishRecovery!: () => void
  const recovery = new Promise<void>(resolve => {
    finishRecovery = resolve
  })
  onRefreshExecutionArtifacts.mockReturnValueOnce(recovery)
  const source = createTaskActivityState(
    undefined,
    { getLoopItem } as unknown as Parameters<typeof createTaskActivityState>[1],
    undefined,
    'project',
    task.id
  )
  const input: TaskActivityInput = {
    task,
    bindings: [{ device_id: 'device', task_id: 'run' }] as TaskActivityInput['bindings'],
    devices: [],
    notification: null,
    store: 'backend',
    t: key => key,
    onRefreshExecutionArtifacts,
  }
  const stop = source.subscribe(() => {}, input)
  let stopCompleted: (() => void) | undefined
  try {
    source.receiveMessages([
      { ...terminalMessage(task.id, 1), runtimeAddress: { deviceId: 'device', taskId: 'run' } },
      { ...terminalMessage(task.id, 2), runtimeAddress: { deviceId: 'device', taskId: 'run' } },
    ])
    await vi.waitFor(() => expect(source.getSnapshot().refreshError).toBe(REFRESH_FAILED))
    expect(onRefreshExecutionArtifacts).toHaveBeenCalledExactlyOnceWith(true)
    source.subscribe(() => {}, input)()
    expect(getLoopItem).toHaveBeenCalledTimes(1)

    // Completing the Issue while its artifacts were unavailable must not discard the retry.
    source.reportError('Comment send failed')
    stopCompleted = source.subscribe(() => {}, { ...input, task: { ...task, status: 'completed' } })
    await vi.waitFor(() => expect(onRefreshExecutionArtifacts).toHaveBeenCalledTimes(2))
    await Promise.resolve()
    await Promise.resolve()
    expect(source.getSnapshot().error).toBe('Comment send failed')
    expect(source.getSnapshot().refreshError).toBe(REFRESH_FAILED)
    // New terminal work cannot discard a previously failed refresh on a completed Issue.
    source.receiveMessages([terminalMessage(task.id, 3)])
    await vi.waitFor(() => expect(onRefreshExecutionArtifacts).toHaveBeenCalledTimes(3))
    finishRecovery()
    await vi.waitFor(() => expect(source.getSnapshot().refreshError).toBeNull())
    expect(source.getSnapshot().error).toBe('Comment send failed')
    expect(getLoopItem).toHaveBeenCalledTimes(3)
  } finally {
    finishRecovery()
    stopCompleted?.()
    stop()
  }
})

test('a terminal refresh covers missing bindings without a competing artifact read', async () => {
  const task = { id: 'issue', version: 1, status: 'pending' } as TaskActivityInput['task']
  const getLoopItem = vi.fn(async () => task)
  let failArtifacts!: (cause: Error) => void
  const artifacts = new Promise<void>((_, reject) => {
    failArtifacts = reject
  })
  const onRefreshExecutionArtifacts = vi
    .fn<() => Promise<void>>()
    .mockReturnValueOnce(artifacts)
    .mockResolvedValue(undefined)
  const source = createTaskActivityState(
    undefined,
    { getLoopItem } as unknown as Parameters<typeof createTaskActivityState>[1],
    undefined,
    'project',
    task.id
  )
  const input: TaskActivityInput = {
    task,
    bindings: [],
    devices: [],
    notification: null,
    store: 'backend',
    t: key => key,
    onRefreshExecutionArtifacts,
  }
  const stop = source.subscribe(() => {}, input)
  try {
    source.receiveMessages([
      { ...terminalMessage(task.id, 1), runtimeAddress: { deviceId: 'device', taskId: 'run' } },
    ])
    source.subscribe(() => {}, { ...input, bindings: [] })()
    await vi.waitFor(() => expect(onRefreshExecutionArtifacts).toHaveBeenCalledOnce())
    expect(onRefreshExecutionArtifacts).toHaveBeenCalledExactlyOnceWith(true)
    failArtifacts(new Error('Artifacts offline'))
    await vi.waitFor(() => expect(source.getSnapshot().refreshError).toBe(REFRESH_FAILED))
    source.subscribe(() => {}, { ...input, bindings: [] })()
    await vi.waitFor(() => expect(onRefreshExecutionArtifacts).toHaveBeenCalledTimes(2))
    expect(onRefreshExecutionArtifacts).toHaveBeenLastCalledWith()
    source.receiveMessages([
      {
        ...terminalMessage(task.id, 2),
        status: 'streaming',
        runtimeAddress: { deviceId: 'device', taskId: 'new-run' },
      },
    ])
    await vi.waitFor(() => expect(onRefreshExecutionArtifacts).toHaveBeenCalledTimes(3))
    expect(onRefreshExecutionArtifacts).toHaveBeenLastCalledWith()
    expect(getLoopItem).toHaveBeenCalledTimes(1)
  } finally {
    failArtifacts(new Error('Test finished'))
    await artifacts.catch(() => {})
    stop()
  }
})

test('retries once when the task changes before a terminal artifact failure settles', async () => {
  const task = { id: 'issue', version: 1, status: 'pending' } as TaskActivityInput['task']
  const updated = { ...task, version: 2 }
  const getLoopItem = vi.fn(async () => updated)
  let failArtifacts!: (cause: Error) => void
  const artifacts = new Promise<void>((_, reject) => {
    failArtifacts = reject
  })
  const onRefreshExecutionArtifacts = vi
    .fn<() => Promise<void>>()
    .mockReturnValueOnce(artifacts)
    .mockRejectedValueOnce(new Error('Still offline'))
  const source = createTaskActivityState(
    undefined,
    { getLoopItem } as unknown as Parameters<typeof createTaskActivityState>[1],
    undefined,
    'project',
    task.id
  )
  const input: TaskActivityInput = {
    task,
    bindings: [],
    devices: [],
    notification: null,
    store: 'backend',
    t: key => key,
    onRefreshExecutionArtifacts,
  }
  const stop = source.subscribe(() => {}, input)
  let stopUpdated: (() => void) | undefined
  try {
    source.receiveMessages([terminalMessage(task.id, 1)])
    await vi.waitFor(() => expect(onRefreshExecutionArtifacts).toHaveBeenCalledOnce())
    stopUpdated = source.subscribe(() => {}, { ...input, task: updated })
    failArtifacts(new Error('Offline'))
    await vi.waitFor(() => expect(onRefreshExecutionArtifacts).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(source.getSnapshot().refreshError).toBe(REFRESH_FAILED))
    source.subscribe(() => {}, { ...input, task: updated })()
    expect(getLoopItem).toHaveBeenCalledTimes(2)
  } finally {
    failArtifacts(new Error('Test finished'))
    await artifacts.catch(() => {})
    stopUpdated?.()
    stop()
  }
})

test('publishes only the matched Issue comment ID for a notification with restricted native history', () => {
  const source = createTaskActivityState(undefined, undefined, undefined, 'project', 'issue')
  const address = { deviceId: 'device', taskId: 'runtime-task' }
  const onFocusedMessage = vi.fn()
  const input = {
    task: { id: 'issue', version: 3 },
    bindings: [],
    devices: [],
    notification: {
      id: 'request',
      projectId: 'project',
      issueId: 'issue',
      store: 'backend',
      address,
      sourceMessageIds: ['source-comment', 'other-issue-comment'],
      onFocusedMessage,
    },
    store: 'backend',
    t: (key: string) => key,
  } as TaskActivityInput
  const stop = source.subscribe(() => {}, input)
  try {
    const sourceComment: ProjectChatMessage = {
      projectId: 'project',
      taskId: 'issue',
      messageId: 'source-comment',
      sequenceNumber: 1,
      sender: { type: 'agent', id: 'agent', name: 'Agent' },
      type: 'text',
      content: 'Original context',
      metadata: {},
      runtimeAddress: address,
      traceState: 'restricted',
      status: 'completed',
      createdAt: '',
      updatedAt: '',
    }
    expect(source.getSnapshot().notificationFocus).toEqual({
      requestId: 'request',
      commentId: null,
    })
    source.receiveMessages([
      sourceComment,
      { ...sourceComment, taskId: 'other-issue', messageId: 'other-issue-comment' },
    ])
    expect(source.getSnapshot().notificationFocus).toEqual({
      requestId: 'request',
      commentId: 'source-comment',
    })
    expect(onFocusedMessage).toHaveBeenCalledExactlyOnceWith('source-comment')
  } finally {
    stop()
  }
})

test('keeps terminal recovery pending when the active artifact collection changes', async () => {
  const task = { id: 'issue', version: 1, status: 'pending' } as TaskActivityInput['task']
  const getLoopItem = vi.fn(async () => task)
  let finishOld!: () => void
  const oldRead = new Promise<void>(resolve => {
    finishOld = resolve
  })
  const oldRefresh = vi.fn(() => oldRead)
  const replacement = vi.fn().mockRejectedValue(new Error('New scope unavailable'))
  const recovered = vi.fn().mockResolvedValue(undefined)
  const source = createTaskActivityState(
    undefined,
    { getLoopItem } as unknown as Parameters<typeof createTaskActivityState>[1],
    undefined,
    'project',
    task.id
  )
  const input: TaskActivityInput = {
    task,
    bindings: [],
    devices: [],
    notification: null,
    store: 'backend',
    t: key => key,
    onRefreshExecutionArtifacts: oldRefresh,
  }
  const stop = source.subscribe(() => {}, input)
  let stopReplacement: (() => void) | undefined
  let stopRecovered: (() => void) | undefined
  try {
    source.receiveMessages([terminalMessage(task.id, 1)])
    await vi.waitFor(() => expect(oldRefresh).toHaveBeenCalledOnce())
    stopReplacement = source.subscribe(() => {}, {
      ...input,
      onRefreshExecutionArtifacts: replacement,
    })
    finishOld()
    await vi.waitFor(() => expect(replacement).toHaveBeenCalledExactlyOnceWith(true))
    await vi.waitFor(() => expect(source.getSnapshot().refreshError).toBe(REFRESH_FAILED))
    stopRecovered = source.subscribe(() => {}, { ...input, onRefreshExecutionArtifacts: recovered })
    await vi.waitFor(() => expect(recovered).toHaveBeenCalledExactlyOnceWith(true))
    await vi.waitFor(() => expect(source.getSnapshot().refreshError).toBeNull())
    expect(getLoopItem).toHaveBeenCalledTimes(3)
  } finally {
    finishOld()
    stopRecovered?.()
    stopReplacement?.()
    stop()
  }
})

test('stream chunks retain the creation order and refresh membership when text appears', async () => {
  type Client = NonNullable<Parameters<typeof createTaskActivityState>[0]>
  let receiveChunk: NonNullable<Parameters<Client['subscribe']>[4]> | undefined
  let receiveMessage: Parameters<Client['subscribe']>[3] | undefined
  let receiveVerified:
    | NonNullable<NonNullable<Parameters<Client['subscribe']>[5]>['onVerifiedMessage']>
    | undefined
  const refresh = Promise.withResolvers<Awaited<ReturnType<Client['subscribe']>>>()
  let subscriptions = 0
  const initial = {
    ...terminalMessage('issue', 1),
    status: 'streaming' as const,
    metadata: { activity_at: '2026-12-01T00:00:00Z' },
    content: 'first',
    traceRef: 'source',
    traceState: 'restricted' as const,
    runtimeAddress: null,
  }
  const history: ProjectChatMessage[] = Array.from({ length: 128 }, (_, index) => ({
    ...terminalMessage('issue', index + 2),
    sender: { type: 'user', id: 'me', name: 'Me' },
    type: 'text',
  }))
  const client = {
    async subscribe(
      _projectId: string,
      _issueId: string,
      _afterSequence: number,
      onMessage: Parameters<Client['subscribe']>[3],
      onChunk: Parameters<Client['subscribe']>[4],
      options: Parameters<Client['subscribe']>[5]
    ) {
      receiveMessage = onMessage
      receiveChunk = onChunk
      receiveVerified = options?.onVerifiedMessage
      if (++subscriptions > 1) return refresh.promise
      return {
        snapshot: { messages: [...history, initial], latestSequence: 129, currentUserId: 'me' },
        unsubscribe: () => {},
      }
    },
  } as Client
  const source = createTaskActivityState(client, undefined, undefined, 'project', 'issue')
  const input: TaskActivityInput = {
    task: { id: 'issue', version: 1 } as TaskActivityInput['task'],
    bindings: [],
    devices: [],
    notification: null,
    store: 'local',
    t: key => key,
  }
  const stop = source.subscribe(() => {}, input)
  let stopRefresh: (() => void) | undefined
  try {
    await Promise.resolve()
    const before = source.getSnapshot()
    receiveChunk?.({ ...initial, content: ' second', updatedAt: '2026-12-01T00:00:01Z' })
    const streamed = source.getSnapshot()
    expect(streamed.messages[0].content).toBe('first second')
    expect(streamed.discussionStructureMessages).toBe(before.discussionStructureMessages)

    const legacy = { ...initial, metadata: {}, updatedAt: '2026-12-01T00:00:02Z' }
    receiveMessage?.(legacy)
    const newStructure = source.getSnapshot()
    expect(newStructure.discussionStructureMessages).not.toBe(before.discussionStructureMessages)
    receiveChunk?.({ ...legacy, content: ' third', updatedAt: '2026-12-01T00:00:03Z' })
    const moved = source.getSnapshot()
    expect(moved.messages[0].content).toBe('first third')
    expect(moved.discussionStructureMessages).toBe(newStructure.discussionStructureMessages)
    expect(moved.discussionStructureMessages[0].createdAt).toBe(moved.messages[0].createdAt)
    receiveChunk?.({
      ...legacy,
      updatedAt: moved.messages[0].updatedAt,
      content: '',
      metadata: { contentMode: 'snapshot' },
    })
    expect(source.getSnapshot().discussionStructureMessages).toBe(moved.discussionStructureMessages)
    expect(source.getSnapshot().messages[0].content).toBe('first third')
    receiveVerified?.(
      {
        ...legacy,
        content: ' third',
        updatedAt: moved.messages[0].updatedAt,
        traceState: 'available',
        runtimeAddress: { deviceId: 'device', taskId: 'runtime' },
        metadata: { workflow_task_title: 'Current task' },
      },
      'source'
    )
    expect(source.getSnapshot().messages[0].content).toBe('first third')
    expect(source.getSnapshot().messages[0].metadata.workflow_task_title).toBe('Current task')
    expect(source.getSnapshot().messages.slice(1)).toEqual(history)
    expect(moved.messages[0].traceState).toBe('restricted')
    expect(moved.messages[0].runtimeAddress).toBeNull()

    const loaded = Promise.withResolvers<void>()
    stopRefresh = source.subscribe(
      () => {
        if (source.getSnapshot().loadedVersion === 2) loaded.resolve()
      },
      { ...input, task: { ...input.task, version: 2 } }
    )
    const suffix = { ...legacy, content: ' fourth', updatedAt: '2026-12-01T00:00:04Z' }
    receiveChunk?.(suffix)
    refresh.resolve({
      snapshot: {
        messages: [suffix],
        latestSequence: 1,
        currentUserId: 'me',
        supersededMessageIds: [suffix.messageId],
      },
      unsubscribe: () => {},
    })
    await loaded.promise
    expect(source.getSnapshot().loadedVersion).toBe(2)
    expect(source.getSnapshot().messages[0].content).toBe('first third fourth')

    source.receiveMessages([{ ...history[0], content: 'Previous observation' }])
    const previousSnapshot = source.getSnapshot()
    source.receiveMessages([{ ...history[0], content: 'Current observation' }])
    expect(previousSnapshot.messages[1].content).toBe('Previous observation')
    expect(source.getSnapshot().messages[1].content).toBe('Current observation')
    const empty = { ...initial, messageId: 'empty', sequenceNumber: 130, content: ' ' }
    receiveMessage?.(empty)
    const placeholder = source.getSnapshot()
    receiveChunk?.({ ...empty, content: 'visible', updatedAt: '2026-12-01T00:00:05Z' })
    const visible = source.getSnapshot()
    expect(visible.discussionStructureMessages).not.toBe(placeholder.discussionStructureMessages)
    expect(visible.discussionStructureMessages.at(-1)?.content).toBe(' visible')
  } finally {
    stopRefresh?.()
    stop()
  }
})
