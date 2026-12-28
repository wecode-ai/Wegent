import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { LocalExecutorEvent } from '@/desktop/localExecutor'
import type { RuntimeTaskSummary } from '@/types/api'
import {
  createWorkbenchCloudProjectContextSource,
  type CloudProjectContextObservation,
} from '@/components/layout/workbenchCloudProjectContextSource'
import { workbenchCloudProjectPendingBindings } from '@/components/layout/workbenchCloudProjectPendingBindings'
import {
  forgetProjectSpaceTaskBinding,
  rememberProjectSpaceTaskBinding,
  publishProjectSpaceTaskBindingChanged,
  subscribeProjectSpaceTaskBindingChanged,
  projectSpaceForRuntimeTask,
} from '@/features/todo/projectSpaceSelection'
import { createRuntimeChatStream } from '@/api/runtime/runtimeChatStream'
import {
  applyRuntimeConversationAction,
  beginRuntimeConversationHydration,
  clearRuntimeConversationCacheForTests,
  completeRuntimeConversationHydration,
  getRuntimeConversationTurns,
  replaceRuntimeConversationSnapshot,
} from './runtimeConversationCache'
import { registerRuntimeConversationStream } from './runtimeConversationStreamCoordinator'
import { useRuntimeConversationSnapshot } from './useRuntimeConversationSnapshot'
import { mergeRuntimeConversationTurns } from './runtimeConversationTurns'
import type { RuntimeConversationTurn } from '@/types/workbench'

const address = { deviceId: 'device', taskId: 'task' }
const previous: RuntimeConversationTurn[] = [
  { id: 'previous', position: 10, status: 'done' as const, items: [] },
  {
    id: 'goal-continuation',
    status: 'done',
    items: [{ id: 'old-reply', type: 'assistant_text', content: 'Browser blocked' }],
  },
]

afterEach(clearRuntimeConversationCacheForTests)

test('a replay after transcript completion preserves the pending stream settlement', () => {
  let receive!: (event: LocalExecutorEvent) => void
  const stream = createRuntimeChatStream({
    subscribe: async handler => {
      receive = handler
      return () => {}
    },
    request: vi.fn(),
  })
  const onAssistantSettled = vi.fn()
  const unregister = registerRuntimeConversationStream(
    stream,
    { onMessageAction: applyRuntimeConversationAction, onAssistantSettled },
    true
  )
  const identity = { ...address, subtaskId: 'turn', runtime: 'codex' }
  const start = {
    event: 'response.created',
    payload: {
      ...identity,
      clientUserMessageId: 'user',
      runtimeGeneratedUserMessage: {
        id: 'user',
        message: 'Summary',
        createdAt: 1000,
        source: { source: 'wework_control' },
      },
      data: { response: { status: 'in_progress' } },
    },
  }
  try {
    receive(start)
    const token = beginRuntimeConversationHydration(address)
    completeRuntimeConversationHydration(address, token, [
      {
        id: 'turn',
        status: 'done',
        items: [{ id: 'answer', type: 'assistant_text', content: 'Answer' }],
      },
    ])
    const completed = getRuntimeConversationTurns(address)
    expect(completed[0].status).toBe('done')
    receive(start)
    expect(getRuntimeConversationTurns(address)).toBe(completed)
    receive({
      event: 'response.completed',
      payload: { ...identity, data: { response: { turnId: 'turn', status: 'completed' } } },
    })
    expect(onAssistantSettled).toHaveBeenCalledExactlyOnceWith(address, 'turn', 'succeeded')
  } finally {
    unregister()
  }
})

test('unlinking an older Issue preserves the store selected by the executor', () => {
  let receive!: (event: LocalExecutorEvent) => void
  const stream = createRuntimeChatStream({
    subscribe: async handler => {
      receive = handler
      return () => {}
    },
    request: vi.fn(),
  })
  const unregister = registerRuntimeConversationStream(
    stream,
    { onMessageAction: applyRuntimeConversationAction },
    true
  )
  const local = { projectId: 'example', projectStore: 'local' }
  const cloud = { projectId: '42', projectStore: 'backend' }
  const unlink = (itemId: string, selectedProject?: typeof local) =>
    receive({
      event: 'project.task.unlinked',
      payload: { ...address, ...local, itemId, selectedProject },
    })
  try {
    receive({ event: 'project.task.linked', payload: { ...address, ...local, itemId: 'B' } })
    unlink('A', local)
    expect(projectSpaceForRuntimeTask(address)).toEqual(local)
    unlink('B', cloud)
    expect(projectSpaceForRuntimeTask(address)).toEqual(cloud)
  } finally {
    receive({ event: 'project.task.unlinked', payload: { ...address, ...cloud, itemId: 'C' } })
    unregister()
  }
})

test('a committed unlink clears the composer and only retries local restoration', async () => {
  const task = { deviceId: 'device', taskId: 'restore' }
  const cloud = { projectStore: 'backend', projectId: 'cloud' } as const
  const local = { projectStore: 'local', projectId: 'local' } as const
  let cloudItem = 'B'
  const unbindCloudContext = vi.fn().mockResolvedValue(null)
  const readCloud = vi.fn(async () => ({
    project: context(cloud).project,
    issueId: cloudItem,
  }))
  const restoration = Promise.withResolvers<string>()
  const resumeLocalIssue = vi
    .fn()
    .mockReturnValueOnce(restoration.promise)
    .mockResolvedValue('local')
  const context = (ref: typeof cloud | typeof local) => ({
    project: { id: ref.projectId, project_store: ref.projectStore, name: 'Project' },
    loop_item: { id: 'A', cloud_project_id: ref.projectId },
  })
  const input = {
    active: true,
    paneKey: 'test',
    currentRuntimeTask: task,
    t: (key: string) => key,
    services: {
      workspaceRuntimePort: {
        findCloudContextForTask: readCloud,
        findIssueForTask: async () => ({ id: cloudItem, cloud_project_id: 'cloud' }),
        unbindCloudContext,
      },
      projectSpaceApis: {
        local: { resumeLocalIssue, findCloudContextForTask: async () => context(local) },
      },
    },
  } as unknown as CloudProjectContextObservation
  rememberProjectSpaceTaskBinding(task, cloud)
  const createSource = () =>
    createWorkbenchCloudProjectContextSource(
      input,
      workbenchCloudProjectPendingBindings(undefined, input.services)
    )
  let source = createSource()
  let release = source.subscribe(input, vi.fn())
  const changes = vi.fn()
  const unsubscribe = subscribeProjectSpaceTaskBindingChanged(changes)
  try {
    await waitFor(() => expect(source.getSnapshot().boundCloudItem?.id).toBe('B'))
    const change = {
      task,
      project: cloud,
      type: 'unbound',
      itemId: 'B',
      selectedProject: cloud,
    } as const
    expect(source.prepareSubmission('before').origin?.loopItemId).toBe('B')
    cloudItem = 'C'
    publishProjectSpaceTaskBindingChanged(change)
    expect(source.prepareSubmission('during').origin).toBeUndefined()
    expect(source.getSnapshot().boundCloudProject?.id).toBe('cloud')
    source.removeCloudProjectContext()
    expect(unbindCloudContext).not.toHaveBeenCalled()
    await waitFor(() => expect(source.getSnapshot().boundCloudItem?.id).toBe('C'))
    expect(source.prepareSubmission('after').origin?.loopItemId).toBe('C')
    source.removeCloudProjectContext()
    await waitFor(() => expect(resumeLocalIssue).toHaveBeenCalledOnce())
    expect(source.prepareSubmission('while restoring').origin).toBeUndefined()
    expect(source.getSnapshot().boundCloudItem).toBeNull()
    release()
    source = createSource()
    release = source.subscribe(input, vi.fn())
    expect(source.prepareSubmission('after returning').origin).toBeUndefined()
    restoration.reject(new Error('busy'))
    await waitFor(() =>
      expect(source.getSnapshot().contextAvailabilityError).toBe(
        'workbench.cloud_project_restore_failed'
      )
    )
    expect(source.getSnapshot().boundCloudItem).toBeNull()
    expect(projectSpaceForRuntimeTask(task)).toBeUndefined()
    expect(changes).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'unbound', itemId: 'C', restorationFailed: true })
    )
    release()
    source = createSource()
    release = source.subscribe(input, vi.fn())
    await waitFor(() =>
      expect(source.getSnapshot().contextAvailabilityError).toBe(
        'workbench.cloud_project_restore_failed'
      )
    )
    expect(resumeLocalIssue).toHaveBeenCalledTimes(1)
    source.retryProjectSpaceContext()
    await waitFor(() => expect(source.getSnapshot().boundCloudItem?.id).toBe('A'))
    expect(projectSpaceForRuntimeTask(task)).toEqual(local)
    expect(source.getSnapshot().contextAvailabilityError).toBeNull()
    expect(unbindCloudContext).toHaveBeenCalledTimes(1)
    expect(resumeLocalIssue).toHaveBeenCalledTimes(2)

    cloudItem = 'D'
    publishProjectSpaceTaskBindingChanged({ type: 'bound', task, project: cloud, itemId: 'D' })
    await waitFor(() => expect(source.getSnapshot().boundCloudItem?.id).toBe('D'))
    readCloud.mockClear()
    unbindCloudContext.mockRejectedValueOnce(new DOMException('expired', 'TimeoutError'))
    source.removeCloudProjectContext()
    await waitFor(() =>
      expect(source.getSnapshot().contextAvailabilityError).toBe(
        'workbench.cloud_project_context_load_failed'
      )
    )
    expect(source.getSnapshot().todoBindingError).toBeNull()
    expect(source.prepareSubmission('after timeout').origin).toBeUndefined()
    expect(readCloud).not.toHaveBeenCalled()
    source.retryProjectSpaceContext()
    await waitFor(() => expect(source.getSnapshot().boundCloudItem?.id).toBe('D'))
    expect(readCloud).toHaveBeenCalledOnce()
  } finally {
    unsubscribe()
    release()
    forgetProjectSpaceTaskBinding(task, local)
    forgetProjectSpaceTaskBinding(task, cloud)
  }
})

test('keeps already observed turns before the live overlay of an older page', () => {
  const active = { id: 'native-turn', status: 'streaming' as const, items: [] }
  const merged = mergeRuntimeConversationTurns(
    [...previous, active],
    [{ id: 'older', position: 1, status: 'done', items: [] }, previous[0], active]
  )
  expect(merged.map(turn => turn.id)).toEqual([
    'older',
    'previous',
    'goal-continuation',
    'native-turn',
  ])
})

test('publishes a resumed native turn through transport, shared cache and pane during history paging', async () => {
  let receive!: (event: LocalExecutorEvent) => void
  const stream = createRuntimeChatStream({
    subscribe: async handler => {
      receive = handler
      return () => {}
    },
    request: vi.fn(),
  })
  const unregister = registerRuntimeConversationStream(
    stream,
    { onMessageAction: applyRuntimeConversationAction },
    true
  )
  replaceRuntimeConversationSnapshot(address, previous)
  const { result, unmount } = renderHook(() => useRuntimeConversationSnapshot(address))
  const task = {
    taskId: address.taskId,
    executionState: {
      revision: '1',
      phase: 'running',
      turnId: 'native-turn',
      latestTurnId: 'native-turn',
      outcome: null,
      startedAt: 1793773122000,
    },
  } as RuntimeTaskSummary
  const emit = (event: string, data: Record<string, unknown>, subtaskId = 'native-turn') =>
    receive({ event, payload: { ...address, subtaskId, data } })
  try {
    await act(async () => {
      applyRuntimeConversationAction(address, {
        type: 'user_added',
        message: { id: 'user', role: 'user', content: 'Continue', status: 'done', createdAt: '' },
      })
      emit('runtime.turn.updated', { status: 'started', turnId: 'native-turn', task })
      receive({
        event: 'response.created',
        payload: {
          ...address,
          subtaskId: 'native-turn',
          clientUserMessageId: 'user',
          data: { task },
        },
      })
      const token = beginRuntimeConversationHydration(address)
      emit('response.block.created', {
        block: { id: 'build-tool', type: 'tool', tool_name: 'bash', status: 'streaming' },
      })
      emit('response.output_text.delta', {
        item_id: 'progress',
        delta: 'Build submitted',
        offset: 0,
      })
      // An older page can include the executor's live transcript overlay. It does
      // not contain the more recent Goal continuation already loaded by the pane.
      completeRuntimeConversationHydration(address, token, [
        { id: 'older', position: 1, status: 'done', items: [] },
        previous[0],
        getRuntimeConversationTurns(address).find(turn => turn.id === 'native-turn')!,
      ])
    })
    await waitFor(() => expect(result.current.messages.at(-1)?.content).toBe('Build submitted'))
    expect(result.current.turns.map(turn => turn.id)).toEqual([
      'older',
      'previous',
      'goal-continuation',
      'native-turn',
    ])
    expect(result.current.messages.find(message => message.role === 'user')?.content).toBe(
      'Continue'
    )
    expect(result.current.messages.at(-1)?.blocks).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'build-tool', status: 'streaming' })])
    )
    await act(async () => {
      emit('response.output_text.done', {
        item_id: 'progress',
        text: 'Build submitted successfully',
      })
    })
    await waitFor(() =>
      expect(result.current.messages.at(-1)?.content).toBe('Build submitted successfully')
    )
  } finally {
    unmount()
    unregister()
  }
})

test('keeps one assistant message when a persisted shell result arrives before its live events', async () => {
  let receive!: (event: LocalExecutorEvent) => void
  const stream = createRuntimeChatStream({
    subscribe: async handler => {
      receive = handler
      return () => {}
    },
    request: vi.fn(),
  })
  const unregister = registerRuntimeConversationStream(
    stream,
    { onMessageAction: applyRuntimeConversationAction },
    true
  )
  const subtaskId = 'shell-turn'
  const itemId = 'msg_shell-turn'
  const first = '提示：'
  const last = 'A response sent once'
  const text = first + last
  const emit = (event: string, data: Record<string, unknown>) =>
    receive({ event, payload: { ...address, subtaskId, runtime: 'acp', data } })
  try {
    emit('response.created', { shell_type: 'Acp' })
    // Executor persists the result before publishing the terminal event. An independent RPC
    // can finish hydration before the renderer drains its buffered output text.
    const token = beginRuntimeConversationHydration(address)
    completeRuntimeConversationHydration(address, token, [
      {
        id: subtaskId,
        status: 'done',
        items: [{ id: itemId, type: 'assistant_text', content: text }],
      },
    ])
    emit('response.output_text.delta', { item_id: itemId, delta: first, offset: 0 })
    emit('response.output_text.delta', { item_id: itemId, delta: last, offset: first.length })
    emit('response.completed', {
      response: {
        output: [{ id: itemId, role: 'assistant', content: [{ type: 'output_text', text }] }],
      },
    })
    const result = getRuntimeConversationTurns(address).find(turn => turn.id === subtaskId)!
    expect(result.items.filter(item => item.type === 'assistant_text')).toEqual([
      expect.objectContaining({ id: itemId, content: text }),
    ])
  } finally {
    unregister()
  }
})
