import { expect, test } from 'vitest'
import {
  appendHistory,
  createLastHistoryIndex,
  replaceProcessingItem,
} from './runtime-history-pages'
import type { RuntimeConversationTurn } from './runtime-conversation'
import {
  hasVisibleAssistantText,
  isKnownTextAppend,
  mergeRuntimeConversationTurns,
  projectRuntimeConversationTurns,
  reduceRuntimeConversationTurns,
} from './runtime-conversation-turns'

const content = 'The complete answer'
const nativeId = 'wework-e2e-response-2-message'

test('recognizes batched text growth without confusing branches or corrections', () => {
  const append = (turns: RuntimeConversationTurn[], content: string, offset?: number) =>
    reduceRuntimeConversationTurns(turns, {
      type: 'assistant_chunk', subtaskId: 'turn', itemId: nativeId, content, offset,
    })
  const text = (turns: RuntimeConversationTurn[]) => {
    const item = turns[0].items[0]
    if (item.type !== 'assistant_text') throw new Error('Expected assistant text')
    return item
  }
  const first = append([{ id: 'turn', status: 'streaming', items: [] }], 'a')
  const base = append(first, 'b', 1)
  const left = append(base, 'c')
  const end = append(left, 'd')
  const right = append(base, 'xyz')
  expect(isKnownTextAppend(text(base), text(end))).toBe(true)
  expect(isKnownTextAppend(text(left), text(right))).toBe(false)
  expect(isKnownTextAppend(text(end), text(append(end, 'XYZ', 2)))).toBe(false)
})

test('tracks visible text across batched appends, offset corrections and replacement snapshots', () => {
  let turns: RuntimeConversationTurn[] = [{ id: 'turn', status: 'streaming', items: [] }]
  const emit = (content: string, offset?: number, contentMode: 'delta' | 'snapshot' = 'delta') => {
    turns = reduceRuntimeConversationTurns(turns, {
      type: 'assistant_chunk',
      subtaskId: 'turn',
      itemId: nativeId,
      content,
      offset,
      contentMode,
    })
    return turns[0].items[0]
  }
  const blank = emit(' '.repeat(4096))
  const original = turns
  expect(hasVisibleAssistantText(blank)).toBe(false)
  const appended = emit('\n\u3000')
  expect(isKnownTextAppend(blank, appended)).toBe(true)
  emit('文', 8)
  const visible = emit(' ')
  expect(hasVisibleAssistantText(visible)).toBe(true)
  expect(isKnownTextAppend(blank, visible)).toBe(false)
  expect(hasVisibleAssistantText(emit('\t', 8))).toBe(false)
  expect(hasVisibleAssistantText(emit('答', undefined, 'snapshot'))).toBe(true)
  expect(hasVisibleAssistantText(emit(' ', undefined, 'snapshot'))).toBe(false)
  expect(hasVisibleAssistantText(blank)).toBe(false)
  expect(hasVisibleAssistantText(visible)).toBe(true)
  turns = original
  const fork = emit('another answer')
  expect(isKnownTextAppend(appended, fork)).toBe(false)
  const tail = emit(' next')
  expect(isKnownTextAppend(fork, emit(' last', 4096 + 'another answer next'.length))).toBe(true)
  expect(isKnownTextAppend(tail, emit('replacement'.repeat(400), undefined, 'snapshot'))).toBe(
    false
  )
})

test('streaming text keeps the canonical prompt and preceding text turn projected once', () => {
  const prior: RuntimeConversationTurn = {
    id: 'previous',
    status: 'done',
    items: [
      {
        id: 'answer',
        type: 'assistant_text',
        content: 'History',
        createdAt: '2026-11-02',
      },
    ],
  }
  const current: RuntimeConversationTurn = {
    id: 'current',
    status: 'streaming',
    items: [
      {
        id: 'prompt',
        type: 'user_message',
        message: {
          id: 'user',
          role: 'user',
          content: 'Question',
          status: 'done',
          createdAt: '2026-11-02',
        },
      },
    ],
  }
  const before = projectRuntimeConversationTurns([prior, current])
  const next = reduceRuntimeConversationTurns([prior, current], {
    type: 'assistant_chunk',
    subtaskId: 'current',
    itemId: nativeId,
    content,
  })
  const after = projectRuntimeConversationTurns(next)
  expect(after[0]).toBe(before[0])
  expect(after[1]).toBe(before[1])
  expect(after[2].content).toBe(content)
})

test.each(['assistant_text', 'block'] as const)(
  'completion updates an existing %s before a late native user item',
  type => {
    const output =
      type === 'assistant_text'
        ? { id: nativeId, position: 0, type, content: 'The complete' }
        : {
            id: nativeId,
            position: 0,
            type,
            block: {
              id: nativeId,
              type: 'text' as const,
              content: 'The complete',
              status: 'streaming' as const,
              createdAt: 1,
            },
          }
    const turn: RuntimeConversationTurn = {
      id: 'turn-1',
      status: 'streaming',
      items: [
        output,
        {
          id: 'native-user',
          position: 1,
          type: 'user_message',
          message: {
            id: 'client-user',
            role: 'user',
            content: 'Question',
            status: 'done',
            createdAt: '2026-11-02T23:38:33.000Z',
          },
        },
      ],
    }
    const completed = reduceRuntimeConversationTurns([turn], {
      type: 'assistant_done',
      subtaskId: 'turn-1',
      itemId: nativeId,
      content,
    })
    expect.soft(completed[0].items.map(item => item.id)).toEqual([nativeId, 'native-user'])
    expect.soft(completed[0].items[0]).toMatchObject({
      id: nativeId,
      position: 0,
      type: 'assistant_text',
      content,
    })
    const native: RuntimeConversationTurn = {
      ...turn,
      status: 'done',
      items: [{ id: nativeId, position: 0, type: 'assistant_text', content }, turn.items[1]],
    }
    const hydrated = mergeRuntimeConversationTurns(completed, [native])
    expect(hydrated[0].items).toEqual(native.items)
    expect(projectRuntimeConversationTurns(hydrated).map(message => message.content)).toEqual([
      content,
      'Question',
    ])
  }
)

test('completion replaces a partial process item by native identity before history arrives', () => {
  const streaming: RuntimeConversationTurn = {
    id: 'turn-1',
    status: 'streaming',
    items: [
      {
        id: nativeId,
        position: 3,
        type: 'block',
        block: {
          id: nativeId,
          type: 'text',
          content: 'The complete',
          status: 'streaming',
          createdAt: 1,
        },
      },
    ],
  }
  const completed = reduceRuntimeConversationTurns([streaming], {
    type: 'assistant_done',
    subtaskId: 'turn-1',
    itemId: nativeId,
    content,
  })
  expect.soft(completed[0].items).toEqual([
    expect.objectContaining({
      id: nativeId,
      position: 3,
      type: 'assistant_text',
      content,
    }),
  ])
  const native: RuntimeConversationTurn = {
    id: 'turn-1',
    status: 'done',
    items: [{ id: nativeId, type: 'assistant_text', content, position: 3 }],
  }
  const hydrated = mergeRuntimeConversationTurns(completed, [native])
  expect.soft(hydrated[0].items).toEqual(native.items)
  expect(projectRuntimeConversationTurns(hydrated)[0].content).toBe(content)
})

test('an explicit final identity preserves a different process item with identical text', () => {
  const streaming: RuntimeConversationTurn = {
    id: 'turn-1',
    status: 'streaming',
    items: [
      {
        id: 'earlier-process',
        type: 'block',
        block: {
          id: 'earlier-process',
          type: 'text',
          content,
          status: 'done',
          createdAt: 1,
        },
      },
    ],
  }
  const completed = reduceRuntimeConversationTurns([streaming], {
    type: 'assistant_done',
    subtaskId: 'turn-1',
    itemId: nativeId,
    content,
  })
  expect(completed[0].items.map(item => ({ id: item.id, type: item.type }))).toEqual([
    { id: 'earlier-process', type: 'block' },
    { id: nativeId, type: 'assistant_text' },
  ])
})

test('completion retains a process item identity before native history hydration', () => {
  const streaming: RuntimeConversationTurn = {
    id: 'turn-1',
    status: 'streaming',
    items: [
      {
        id: nativeId,
        type: 'block',
        block: {
          id: nativeId,
          type: 'text',
          content,
          status: 'done',
          createdAt: 1,
        },
      },
    ],
  }
  const completed = reduceRuntimeConversationTurns([streaming], {
    type: 'assistant_done',
    subtaskId: 'turn-1',
    content,
  })
  const native: RuntimeConversationTurn = {
    id: 'turn-1',
    status: 'done',
    position: 0,
    items: [{ id: nativeId, type: 'assistant_text', content, position: 0 }],
  }
  expect.soft(completed[0].items.map(item => item.id)).toEqual([nativeId])
  const hydrated = mergeRuntimeConversationTurns(completed, [native])
  expect.soft(hydrated[0].items).toEqual(native.items)
  expect(projectRuntimeConversationTurns(hydrated)[0].content).toBe(content)
})

test('native history retains distinct output items with identical content', () => {
  const turn: RuntimeConversationTurn = {
    id: 'turn-1',
    status: 'done',
    items: [
      { id: 'first', type: 'assistant_text', content, position: 0 },
      { id: 'second', type: 'assistant_text', content, position: 1 },
    ],
  }
  expect(mergeRuntimeConversationTurns([turn], [turn])[0].items).toEqual(turn.items)
  expect(projectRuntimeConversationTurns([turn])[0].content).toBe(`${content}\n\n${content}`)
})

test('completion without an item ID extends the streamed reply under its existing identity', () => {
  const streaming: RuntimeConversationTurn = {
    id: 'turn-1',
    status: 'streaming',
    items: [
      {
        id: nativeId,
        type: 'assistant_text',
        position: 3,
        content: 'The complete',
        createdAt: '2026-11-02T23:38:33.000Z',
      },
    ],
  }

  const completed = reduceRuntimeConversationTurns([streaming], {
    type: 'assistant_done',
    subtaskId: 'turn-1',
    content,
  })

  expect(completed[0].items).toEqual([{ ...streaming.items[0], content }])
  expect(projectRuntimeConversationTurns(completed)[0].content).toBe(content)
})

test('completion without an item ID follows the tool that separated it from streamed prose', () => {
  const turn: RuntimeConversationTurn = {
    id: 'turn',
    status: 'streaming',
    items: [
      { id: 'intro', type: 'assistant_text', content: 'Checking.', createdAt: '2026-11-02' },
      {
        id: 'tool',
        type: 'block',
        block: { id: 'tool', type: 'tool', toolName: 'bash', status: 'done', createdAt: 1 },
      },
    ],
  }
  const completion = { type: 'assistant_done', subtaskId: 'turn', content } as const
  const completed = reduceRuntimeConversationTurns([turn], completion)
  const repeated = reduceRuntimeConversationTurns(completed, completion)

  expect(repeated[0].items).toMatchObject([...turn.items, { type: 'assistant_text', content }])
})

test.each(['assistant_chunk', 'assistant_done'] as const)(
  'a late %s process block cannot duplicate a native assistant item',
  type => {
    const native: RuntimeConversationTurn = {
      id: 'turn-1',
      status: 'streaming',
      items: [{ id: nativeId, type: 'assistant_text', content, position: 0 }],
    }
    const observed = reduceRuntimeConversationTurns([native], {
      type,
      subtaskId: 'turn-1',
      blocks: [
        {
          id: nativeId,
          type: 'text',
          content: 'The complete',
          status: 'streaming',
          createdAt: 1,
        },
      ],
    })
    expect.soft(observed[0].items.map(item => item.id)).toEqual([nativeId])
    const hydrated = mergeRuntimeConversationTurns(observed, [{ ...native, status: 'done' }])
    expect.soft(hydrated[0].items).toEqual(native.items)
    expect(projectRuntimeConversationTurns(hydrated)[0].content).toBe(content)
  }
)

test.each(['snapshot', 'delta'] as const)(
  'a final %s text update replaces its native process representation',
  contentMode => {
    const native: RuntimeConversationTurn = {
      id: 'turn-1',
      status: 'streaming',
      items: [
        {
          id: nativeId,
          position: 0,
          type: 'block',
          block: {
            id: nativeId,
            type: 'text',
            content: 'The complete',
            status: 'streaming',
            createdAt: 1,
          },
        },
      ],
    }
    const observed = reduceRuntimeConversationTurns([native], {
      type: 'assistant_chunk',
      subtaskId: 'turn-1',
      itemId: nativeId,
      content: contentMode === 'snapshot' ? content : ' answer',
      contentMode,
      offset: contentMode === 'snapshot' ? undefined : 'The complete'.length,
    })
    expect(observed[0].items).toEqual([
      expect.objectContaining({ id: nativeId, type: 'assistant_text', content, position: 0 }),
    ])
    expect(projectRuntimeConversationTurns(observed)[0].content).toBe(content)
  }
)

test('streaming after an earlier tool update reuses the corrected history index', () => {
  let reads = 0
  const lastWait = createLastHistoryIndex<number>(id => {
    reads++
    return id === 1
  })
  const original = appendHistory(
    Array.from({ length: 64 }, (_, id) => id),
    [64]
  )
  expect(lastWait(original)).toBe(1)
  const completed = replaceProcessingItem(original, 1, 0)
  const first = replaceProcessingItem(completed, 64, 65)
  expect(lastWait(first)).toBe(-1)
  reads = 0
  expect(lastWait(replaceProcessingItem(first, 64, 66))).toBe(-1)
  expect(reads).toBe(1)
  expect(lastWait(original)).toBe(1)
})
