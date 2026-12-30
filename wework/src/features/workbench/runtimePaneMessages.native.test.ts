import { afterEach, describe, expect, test, vi } from 'vitest'
import { isTranscriptOnlyStreamingUpdate } from '@/components/layout/workbenchPaneConversationPresentation'
import type { RuntimeTaskSummary } from '@/types/api'
import type { RuntimeConversationTurn } from '@/types/workbench'
import {
  createRuntimeTaskStreamHandlers,
  runtimeTranscriptTurnsToConversationTurns,
} from './runtimePaneMessages'
import {
  hydrateRuntimeConversationTurns,
  projectRuntimeConversationTurns,
  reduceRuntimeConversationTurns,
} from './runtimeConversationTurns'

const address = { deviceId: 'device-1', taskId: 'task-1' }

function settledTask(outcome: 'succeeded' | 'failed' | 'cancelled'): RuntimeTaskSummary {
  return {
    taskId: address.taskId,
    workspacePath: '/project',
    title: 'Native',
    runtime: 'codex',
    executionState: {
      revision: '1793351778604000000',
      phase: 'continuing',
      turnId: null,
      latestTurnId: 'turn-1',
      outcome,
      startedAt: 1000,
      completedAt: 2000,
      durationMs: 1000,
      error: outcome === 'failed' ? 'Native failure reason' : null,
    },
  }
}

function runningTask(turnId = 'turn-1'): RuntimeTaskSummary {
  const task = settledTask('succeeded')
  task.executionState = {
    ...task.executionState!,
    phase: 'running',
    turnId,
    latestTurnId: turnId,
    outcome: null,
  }
  return task
}

function completeNativeTurn(
  handlers: ReturnType<typeof createRuntimeTaskStreamHandlers>,
  payload: Parameters<NonNullable<typeof handlers.onRuntimeTurnUpdated>>[0]
) {
  handlers.onRuntimeTurnUpdated?.(payload)
  const state = payload.task!.executionState!
  const terminal = {
    ...payload,
    subtaskId: payload.turnId!,
    durationMs: state.durationMs ?? undefined,
  }
  if (state.outcome === 'succeeded') {
    handlers.onChatDone?.({
      ...terminal,
      result: { turnId: payload.turnId, durationMs: state.durationMs },
    })
  } else {
    handlers.onChatError?.({ ...terminal, error: state.error ?? 'cancelled', type: state.outcome! })
  }
}

describe('native turn content settlement', () => {
  afterEach(() => vi.useRealTimers())
  test('a lifecycle snapshot cannot replace the full native result with empty content', () => {
    const onMessageAction = vi.fn()
    const handlers = createRuntimeTaskStreamHandlers(address, { onMessageAction })
    handlers.onRuntimeTurnUpdated?.({
      ...address,
      status: 'settled',
      turnId: 'turn-1',
      task: settledTask('succeeded'),
    })
    expect(onMessageAction).not.toHaveBeenCalled()
    handlers.onChatDone?.({
      ...address,
      subtaskId: 'turn-1',
      task: settledTask('succeeded'),
      result: { turnId: 'turn-1', value: 'Ready-to-send task text' },
    })
    expect(onMessageAction).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'assistant_done',
        content: 'Ready-to-send task text',
        subtaskId: 'turn-1',
      })
    )
  })
  test('does not settle native content from an RPC result before its native boundary', () => {
    let turns: RuntimeConversationTurn[] = []
    const onAssistantSettled = vi.fn()
    const handlers = createRuntimeTaskStreamHandlers(address, {
      onAssistantSettled,
      onMessageAction: action => {
        turns = reduceRuntimeConversationTurns(turns, action)
      },
    })
    handlers.onChatStart?.({
      ...address,
      subtaskId: 'turn-1',
      clientUserMessageId: 'client-user',
      task: runningTask(),
    })
    handlers.onChatDone?.({
      ...address,
      subtaskId: 'turn-1',
      task: runningTask(),
      result: { turnId: 'turn-1', value: 'RPC result' },
    })
    expect(onAssistantSettled).not.toHaveBeenCalled()
    handlers.onRuntimeTurnUpdated?.({
      ...address,
      status: 'started',
      turnId: 'turn-1',
      task: runningTask(),
    })
    handlers.onChatChunk?.({
      ...address,
      subtaskId: 'turn-1',
      itemId: 'native-text-1',
      content: 'Native content',
    })
    expect(turns[0].status).toBe('streaming')
    expect(turns[0].items).toEqual([
      expect.objectContaining({ type: 'assistant_text', content: 'Native content' }),
    ])
    completeNativeTurn(handlers, {
      ...address,
      status: 'settled',
      turnId: 'turn-1',
      task: settledTask('succeeded'),
    })
    expect(turns[0].status).toBe('done')
    expect(onAssistantSettled).toHaveBeenCalledOnce()
  })

  test.each([false, true])(
    'keeps content before RPC user binding, already settled: %s',
    settled => {
      let turns: RuntimeConversationTurn[] = []
      const onAssistantStart = vi.fn()
      const handlers = createRuntimeTaskStreamHandlers(address, {
        onAssistantStart,
        onMessageAction: action => {
          turns = reduceRuntimeConversationTurns(turns, action)
        },
      })
      turns = reduceRuntimeConversationTurns(turns, {
        type: 'user_added',
        message: {
          id: 'client-user',
          role: 'user',
          content: 'Original prompt',
          status: 'done',
          createdAt: '',
        },
      })
      handlers.onRuntimeTurnUpdated?.({
        ...address,
        status: 'started',
        turnId: 'turn-1',
        task: runningTask(),
      })
      handlers.onChatChunk?.({
        ...address,
        subtaskId: 'turn-1',
        itemId: 'text-1',
        content: 'Early native output',
      })
      if (settled)
        completeNativeTurn(handlers, {
          ...address,
          status: 'settled',
          turnId: 'turn-1',
          task: settledTask('succeeded'),
        })
      handlers.onChatStart?.({
        ...address,
        subtaskId: 'turn-1',
        clientUserMessageId: 'client-user',
        task: settled ? settledTask('succeeded') : runningTask(),
      })
      expect(turns).toHaveLength(1)
      expect(turns[0].id).toBe('turn-1')
      expect(turns[0].status).toBe(settled ? 'done' : 'streaming')
      expect(
        turns[0].items.some(
          item => item.type === 'assistant_text' && item.content === 'Early native output'
        )
      ).toBe(true)
      expect(
        turns[0].items.some(
          item => item.type === 'user_message' && item.message.id === 'client-user'
        )
      ).toBe(true)
      expect(onAssistantStart).toHaveBeenCalledTimes(1)
    }
  )

  test('does not attach an optimistic user to an autonomous native turn', () => {
    let turns = reduceRuntimeConversationTurns([], {
      type: 'user_added',
      message: {
        id: 'pending-user',
        role: 'user',
        content: 'Pending prompt',
        status: 'done',
        createdAt: '',
      },
    })
    const handlers = createRuntimeTaskStreamHandlers(address, {
      onMessageAction: action => {
        turns = reduceRuntimeConversationTurns(turns, action)
      },
    })
    handlers.onRuntimeTurnUpdated?.({
      ...address,
      status: 'started',
      turnId: 'auto-turn',
      task: runningTask('auto-turn'),
    })
    expect(turns).toHaveLength(2)
    expect(turns.find(turn => turn.id === 'auto-turn')?.items).toEqual([])
    expect(turns.find(turn => turn.clientUserMessageId === 'pending-user')?.id).toBeNull()
  })

  test('binds a late generated user without moving its completed turn after a continuation', () => {
    let turns: RuntimeConversationTurn[] = []
    const published: Array<Array<string | null>> = []
    const handlers = createRuntimeTaskStreamHandlers(address, {
      onMessageAction: action => {
        turns = reduceRuntimeConversationTurns(turns, action)
        published.push(turns.map(turn => turn.id))
      },
    })
    handlers.onRuntimeTurnUpdated?.({
      ...address,
      status: 'started',
      turnId: 'turn-1',
      task: runningTask(),
    })
    handlers.onChatChunk?.({
      ...address,
      subtaskId: 'turn-1',
      itemId: 'text-1',
      content: 'First output',
    })
    completeNativeTurn(handlers, {
      ...address,
      status: 'settled',
      turnId: 'turn-1',
      task: settledTask('succeeded'),
    })
    handlers.onRuntimeTurnUpdated?.({
      ...address,
      status: 'started',
      turnId: 'turn-2',
      task: runningTask('turn-2'),
    })
    const delivery = {
      ...address,
      subtaskId: 'turn-1',
      task: runningTask('turn-2'),
      runtimeGeneratedUserMessage: {
        id: 'generated-user',
        message: 'Generated prompt',
        createdAt: 1000,
        source: {},
      },
    }
    const beforeDelivery = published.length
    handlers.onChatStart?.(delivery)
    expect(published.slice(beforeDelivery)).toEqual([['turn-1', 'turn-2']])
    const delivered = turns
    handlers.onChatStart?.(delivery)
    expect(turns).toBe(delivered)
    expect(turns.map(turn => turn.id)).toEqual(['turn-1', 'turn-2'])
    expect(turns[0].status).toBe('done')
    expect(turns[0].items[0]).toMatchObject({
      type: 'user_message',
      message: { content: 'Generated prompt', turnId: 'turn-1' },
    })
    expect(turns[0].items.filter(item => item.type === 'user_message')).toHaveLength(1)
    const page = runtimeTranscriptTurnsToConversationTurns([
      {
        id: 'turn-1',
        status: 'done',
        itemMerge: 'prepend',
        items: ['generated-user', 'separate-user'].map((clientUserMessageId, position) => ({
          type: 'user_message' as const,
          id: 'native-item-' + position,
          position,
          message: {
            id: 'native-row-' + position,
            clientUserMessageId,
            role: 'user',
            content: 'Generated prompt',
            createdAt: 1000,
            status: 'done',
          },
        })),
      },
    ])
    for (let refresh = 0; refresh < 2; refresh++) {
      turns = hydrateRuntimeConversationTurns(turns, page, [])
      expect(turns[0].items.filter(item => item.type === 'user_message')).toMatchObject([
        { id: 'native-item-0', position: 0, message: { id: 'generated-user' } },
        { id: 'native-item-1', position: 1, message: { id: 'separate-user' } },
      ])
      expect(
        projectRuntimeConversationTurns(turns)
          .filter(row => row.role === 'user')
          .map(row => row.id)
      ).toEqual(['generated-user', 'separate-user'])
    }
  })

  test('publishes connector authorization to the pane even in the first text item', () => {
    const subtaskId = 'login'
    const turns = reduceRuntimeConversationTurns([], {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId,
    })
    const started = { turns, messages: projectRuntimeConversationTurns(turns) }
    const transcriptOnly = (content: string) => {
      const next = reduceRuntimeConversationTurns(turns, {
        type: 'assistant_chunk',
        subtaskId,
        itemId: 'reply',
        content,
      })
      return isTranscriptOnlyStreamingUpdate(started, {
        turns: next,
        messages: projectRuntimeConversationTurns(next),
      })
    }
    expect(transcriptOnly('First words')).toBe(true)
    expect(transcriptOnly('NEED_LOGIN\nconnectorSlug: account')).toBe(false)
  })

  test.each(['native', 'platform'])(
    'shares %s history across repeated summary deliveries',
    mode => {
      const native = mode === 'native'
      const previous = hydrateRuntimeConversationTurns(
        [],
        [1, 2, 3].map(n => ({
          id: 'old-' + n,
          position: native ? n : undefined,
          status: 'done' as const,
          items: [{ type: 'assistant_text' as const, id: 'item-' + n, content: 'Prior ' + n }],
        })),
        []
      )
      const initial = projectRuntimeConversationTurns(previous)
      const middle = previous[1]
      const read = vi.fn(() => middle)
      Object.defineProperty(previous, 1, { get: read })
      let turns = previous
      const onAssistantStart = vi.fn()
      const connect = () =>
        createRuntimeTaskStreamHandlers(address, {
          getTurns: () => turns,
          onAssistantStart,
          onMessageAction: action => {
            turns = reduceRuntimeConversationTurns(turns, action)
          },
        })
      let handlers = connect()
      const snapshot = () => ({ turns, messages: projectRuntimeConversationTurns(turns) })
      turns = reduceRuntimeConversationTurns(turns, {
        type: 'user_added',
        message: { id: 'typed', role: 'user', content: 'Manual', status: 'done', createdAt: '' },
      })
      const manual = { ...address, subtaskId: 'typed-turn', clientUserMessageId: 'typed' }
      handlers.onChatStart?.(manual)
      handlers.onChatDone?.({ ...manual, result: { turnId: manual.subtaskId } })
      const summaries = ['One', 'Two', 'Three', 'Four']
      for (const message of summaries) {
        const subtaskId = 'turn-' + message
        const id = 'user-' + message
        const task = native ? runningTask(subtaskId) : undefined
        if (task)
          handlers.onRuntimeTurnUpdated?.({
            ...address,
            task,
            turnId: subtaskId,
            status: 'started',
          })
        const delivery = {
          ...address,
          subtaskId,
          task,
          clientUserMessageId: id,
          runtimeGeneratedUserMessage: { id, message, createdAt: 1000, source: {} },
        }
        handlers.onChatStart?.(delivery)
        const started = snapshot()
        expect(started.messages.slice(-2)).toMatchObject([
          { role: 'user', content: message },
          { role: 'assistant', content: '', status: 'streaming' },
        ])
        handlers.onChatChunk?.({
          ...address,
          subtaskId,
          itemId: 'answer-' + message,
          content: 'OK',
        })
        const before = snapshot()
        expect(isTranscriptOnlyStreamingUpdate(started, before)).toBe(true)
        handlers.onChatChunk?.({
          ...address,
          subtaskId,
          itemId: 'answer-' + message,
          content: '!',
        })
        const current = snapshot()
        expect(current.messages.at(-1)?.content).toBe('OK!')
        expect(isTranscriptOnlyStreamingUpdate(before, current)).toBe(true)
        handlers.onChatStart?.(delivery)
        expect(turns).toBe(current.turns)
        handlers.onChatDone?.({ ...address, subtaskId, result: { turnId: subtaskId } })
        expect(snapshot().messages.at(-1)?.status).toBe('done')
        const completed = turns
        handlers = connect()
        if (task)
          handlers.onRuntimeTurnUpdated?.({
            ...address,
            task,
            turnId: subtaskId,
            status: 'started',
          })
        handlers.onChatStart?.(delivery)
        expect(turns).toBe(completed)
      }
      expect(onAssistantStart).toHaveBeenCalledTimes(summaries.length + 1)
      expect(snapshot().messages[1]).toBe(initial[1])
      expect(
        projectRuntimeConversationTurns(turns)
          .filter(row => row.role === 'user')
          .map(row => row.content)
      ).toEqual(['Manual', ...summaries])

      const earlier = { ...address, subtaskId: 'earlier' }
      handlers.onChatStart?.(earlier)
      handlers.onChatChunk?.({ ...earlier, itemId: 'reply', content: 'Early' })
      snapshot()
      handlers.onChatStart?.({ ...address, subtaskId: 'next' })
      const before = snapshot()
      expect(before.turns.at(-1)?.status).toBe('streaming')
      handlers.onChatStart?.({
        ...earlier,
        runtimeGeneratedUserMessage: { id: 'late', message: 'Late', createdAt: 1000, source: {} },
      })
      const delivered = snapshot()
      expect(isTranscriptOnlyStreamingUpdate(before, delivered)).toBe(false)
      handlers.onChatChunk?.({ ...earlier, itemId: 'reply', content: '!' })
      const changed = snapshot()
      expect(isTranscriptOnlyStreamingUpdate(delivered, changed)).toBe(false)
      expect(changed.messages.slice(-3)).toMatchObject([
        { role: 'user', content: 'Late' },
        { role: 'assistant', content: 'Early!' },
        { role: 'assistant', turnId: 'next' },
      ])
      expect(read).not.toHaveBeenCalled()
      expect(previous).toHaveLength(3)
      expect(turns[1]).toBe(middle)
    }
  )

  test('streams a queued reply after reopening on the delivered user row alone', () => {
    const user = {
      id: 'summary',
      role: 'user',
      content: 'Apply this',
      source: { source: 'wework_control' },
      status: 'done',
      createdAt: 1000,
    }
    const delivered = runtimeTranscriptTurnsToConversationTurns([
      {
        id: 'queued',
        status: 'done',
        items: [{ id: user.id, type: 'user_message', message: user }],
      },
    ])
    let turns = delivered
    const connect = () =>
      createRuntimeTaskStreamHandlers(address, {
        getTurns: () => turns,
        onMessageAction: action => {
          turns = reduceRuntimeConversationTurns(turns, action)
        },
      })
    const identity = { ...address, subtaskId: 'queued' }
    const start = {
      ...identity,
      runtimeGeneratedUserMessage: { ...user, message: user.content },
    }
    const handlers = connect()
    handlers.onChatStart?.(start)
    expect(turns[0].status).toBe('streaming')
    expect(hydrateRuntimeConversationTurns(delivered, turns, [])[0].status).toBe('streaming')
    turns = hydrateRuntimeConversationTurns(turns, delivered, [])
    expect(turns[0].status).toBe('streaming')
    handlers.onChatChunk?.({ ...identity, itemId: 'reply', content: 'Applied' })
    handlers.onChatDone?.({ ...identity, result: { turnId: 'queued' } })
    expect(turns[0].status).toBe('done')
    const finished = turns
    connect().onChatStart?.(start)
    expect(turns).toBe(finished)
    expect(projectRuntimeConversationTurns(turns).map(row => row.content)).toEqual([
      'Apply this',
      'Applied',
    ])
  })

  test('keeps guidance on a partial page when its opening summary arrives later', () => {
    const page = runtimeTranscriptTurnsToConversationTurns([
      {
        id: 'turn-1',
        status: 'running',
        items: [
          {
            id: 'guidance',
            type: 'user_message',
            message: {
              id: 'guidance',
              role: 'user',
              content: 'Keep it short',
              runtimeGuidance: true,
              status: 'done',
              createdAt: 2000,
            },
          },
        ],
      },
    ])
    let turns = hydrateRuntimeConversationTurns([], page, [])
    const handlers = createRuntimeTaskStreamHandlers(address, {
      getTurns: () => turns,
      onMessageAction: action => {
        turns = reduceRuntimeConversationTurns(turns, action)
      },
    })
    const delivery = {
      ...address,
      task: runningTask(),
      subtaskId: 'turn-1',
      runtimeGeneratedUserMessage: {
        id: 'summary',
        message: 'Summarize',
        createdAt: 1000,
        source: {},
      },
    }
    handlers.onChatStart?.(delivery)
    handlers.onChatStart?.(delivery)
    expect(turns).toHaveLength(1)
    expect(turns[0].clientUserMessageId).toBe('summary')
    expect(
      projectRuntimeConversationTurns(turns)
        .filter(row => row.role === 'user')
        .map(row => row.content)
    ).toEqual(['Summarize', 'Keep it short'])
  })

  test('fills a pending user ID once when native execution arrives before the summary', () => {
    let turns: RuntimeConversationTurn[] = [
      { id: null, clientUserMessageId: 'summary', status: 'pending', items: [] },
    ]
    const handlers = createRuntimeTaskStreamHandlers(address, {
      onMessageAction: action => {
        turns = reduceRuntimeConversationTurns(turns, action)
      },
    })
    const task = runningTask()
    handlers.onRuntimeTurnUpdated?.({ ...address, task, turnId: 'turn-1', status: 'started' })
    const deliver = (clientUserMessageId: string, id: string) =>
      handlers.onChatStart?.({
        ...address,
        task,
        subtaskId: 'turn-1',
        clientUserMessageId,
        runtimeGeneratedUserMessage: {
          id,
          message: 'Apply the decision',
          createdAt: 1000,
          source: { source: 'wework_control' },
        },
      })
    deliver('summary', 'summary')
    expect(turns).toMatchObject([
      {
        id: 'turn-1',
        status: 'streaming',
        items: [
          { type: 'user_message', message: { id: 'summary', content: 'Apply the decision' } },
        ],
      },
    ])
    deliver('summary', 'stale')
    deliver('other', 'other')
    expect(turns).toHaveLength(1)
    expect(turns[0].clientUserMessageId).toBe('summary')
    expect(turns[0].items.map(item => item.id)).toEqual(['summary'])
  })
  test.each(['succeeded', 'failed', 'cancelled'] as const)(
    'settles %s native turns without waiting for the owning RPC to return',
    outcome => {
      vi.useFakeTimers()
      vi.setSystemTime(1000)
      let turns: RuntimeConversationTurn[] = []
      const handlers = createRuntimeTaskStreamHandlers(address, {
        onMessageAction: action => {
          turns = reduceRuntimeConversationTurns(turns, action)
        },
      })
      handlers.onChatStart?.({ ...address, subtaskId: 'turn-1' })
      handlers.onChatChunk?.({
        ...address,
        subtaskId: 'turn-1',
        itemId: 'text-1',
        content: 'Before ',
      })
      vi.setSystemTime(2000)
      completeNativeTurn(handlers, {
        ...address,
        turnId: 'turn-1',
        status: 'settled',
        task: settledTask(outcome),
      })
      const expected = outcome === 'succeeded' ? 'done' : outcome
      expect(turns[0].status).toBe(expected)
      expect(turns[0].durationMs).toBe(1000)
      handlers.onChatChunk?.({
        ...address,
        subtaskId: 'turn-1',
        itemId: 'text-1',
        content: 'late text',
      })
      expect(turns[0].status).toBe(expected)
      expect(
        turns[0].items.some(
          item => item.type === 'assistant_text' && item.content.includes('Before ')
        )
      ).toBe(true)
    }
  )

  test('does not alias an older native completion to the active continuation', () => {
    const onAssistantSettled = vi.fn()
    const handlers = createRuntimeTaskStreamHandlers(address, {
      onMessageAction: vi.fn(),
      onAssistantSettled,
    })
    handlers.onChatStart?.({ ...address, subtaskId: 'turn-2' })
    completeNativeTurn(handlers, {
      ...address,
      turnId: 'turn-1',
      status: 'settled',
      task: settledTask('succeeded'),
    })
    expect(onAssistantSettled).toHaveBeenCalledWith('turn-1', 'succeeded')
    expect(onAssistantSettled).not.toHaveBeenCalledWith('turn-2', expect.anything())
  })
})
