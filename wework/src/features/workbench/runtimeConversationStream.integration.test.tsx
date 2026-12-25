import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { LocalExecutorEvent } from '@/desktop/localExecutor'
import type { RuntimeTaskSummary } from '@/types/api'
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

test.each(['', 'Review'])(
  'keeps attachments during a live handoff retry with text "%s"',
  message => {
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
    const attachments = [
      {
        id: 'file',
        filename: 'example.txt',
        file_size: 5,
        file_extension: '.txt',
        mime_type: 'text/plain',
        created_at: 1000,
        status: 'ready',
      },
    ]
    try {
      receive({
        event: 'response.created',
        payload: {
          ...address,
          subtaskId: 'retry',
          runtime: 'claude_code',
          clientUserMessageId: 'user',
          runtimeGeneratedUserMessage: {
            id: 'user',
            message,
            attachments,
            createdAt: 1000,
            source: { source: 'handoff_retry' },
          },
          data: { response: { status: 'in_progress' } },
        },
      })
      const turns = getRuntimeConversationTurns(address)
      expect(turns).toHaveLength(1)
      expect(turns[0].items.filter(item => item.type === 'user_message')).toMatchObject([
        { message: { content: message, attachments } },
      ])
    } finally {
      unregister()
    }
  }
)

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
