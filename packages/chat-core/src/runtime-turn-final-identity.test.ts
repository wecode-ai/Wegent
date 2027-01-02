import {
  assistantChunk,
  assistantDone,
  assistantText,
  conversationTurn,
  userItem,
  userMessage,
} from './runtimeConversationFixtures'
import { expect, test } from 'vitest'
import {
  appendHistory,
  createLastHistoryIndex,
  historyPrefix,
  prependHistory,
  replaceHistoryRow,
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
    reduceRuntimeConversationTurns(
      turns,
      assistantChunk('turn', content, { itemId: nativeId, offset })
    )
  const text = (turns: RuntimeConversationTurn[]) => {
    const item = turns[0].items[0]
    if (item.type !== 'assistant_text') throw new Error('Expected assistant text')
    return item
  }
  const first = append([conversationTurn('turn', 'streaming')], 'a')
  const base = append(first, 'b', 1)
  const left = append(base, 'c')
  const end = append(left, 'd')
  const right = append(base, 'xyz')
  expect(isKnownTextAppend(text(base), text(end))).toBe(true)
  expect(isKnownTextAppend(text(left), text(right))).toBe(false)
  expect(isKnownTextAppend(text(end), text(append(end, 'XYZ', 2)))).toBe(false)
})

test('tracks visible text across batched appends, offset corrections and replacement snapshots', () => {
  let turns: RuntimeConversationTurn[] = [conversationTurn('turn', 'streaming')]
  const emit = (content: string, offset?: number, contentMode: 'delta' | 'snapshot' = 'delta') => {
    turns = reduceRuntimeConversationTurns(
      turns,
      assistantChunk('turn', content, { itemId: nativeId, offset, contentMode })
    )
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
  const prior: RuntimeConversationTurn = conversationTurn('previous', 'done', [
    assistantText('answer', 'History', '2026-11-02'),
  ])
  const current: RuntimeConversationTurn = conversationTurn('current', 'streaming', [
    userItem(userMessage('user', 'Question', '2026-11-02'), 'prompt'),
  ])
  const before = projectRuntimeConversationTurns([prior, current])
  const next = reduceRuntimeConversationTurns(
    [prior, current],
    assistantChunk('current', content, { itemId: nativeId })
  )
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
    const turn: RuntimeConversationTurn = conversationTurn('turn-1', 'streaming', [
      output,
      {
        id: 'native-user',
        position: 1,
        type: 'user_message',
        message: userMessage('client-user', 'Question', '2026-11-02T23:38:33.000Z'),
      },
    ])
    const completed = reduceRuntimeConversationTurns(
      [turn],
      assistantDone('turn-1', { itemId: nativeId, content })
    )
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
  const streaming: RuntimeConversationTurn = conversationTurn('turn-1', 'streaming', [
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
  ])
  const completed = reduceRuntimeConversationTurns(
    [streaming],
    assistantDone('turn-1', { itemId: nativeId, content })
  )
  expect.soft(completed[0].items).toEqual([
    expect.objectContaining({
      id: nativeId,
      position: 3,
      type: 'assistant_text',
      content,
    }),
  ])
  const native: RuntimeConversationTurn = conversationTurn('turn-1', 'done', [
    { id: nativeId, type: 'assistant_text', content, position: 3 },
  ])
  const hydrated = mergeRuntimeConversationTurns(completed, [native])
  expect.soft(hydrated[0].items).toEqual(native.items)
  expect(projectRuntimeConversationTurns(hydrated)[0].content).toBe(content)
})

test('an explicit final identity preserves a different process item with identical text', () => {
  const streaming: RuntimeConversationTurn = conversationTurn('turn-1', 'streaming', [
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
  ])
  const completed = reduceRuntimeConversationTurns(
    [streaming],
    assistantDone('turn-1', { itemId: nativeId, content })
  )
  expect(completed[0].items.map(item => ({ id: item.id, type: item.type }))).toEqual([
    { id: 'earlier-process', type: 'block' },
    { id: nativeId, type: 'assistant_text' },
  ])
})

test('completion retains a process item identity before native history hydration', () => {
  const streaming: RuntimeConversationTurn = conversationTurn('turn-1', 'streaming', [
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
  ])
  const completed = reduceRuntimeConversationTurns(
    [streaming],
    assistantDone('turn-1', { content })
  )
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
  const turn: RuntimeConversationTurn = conversationTurn('turn-1', 'done', [
    { id: 'first', type: 'assistant_text', content, position: 0 },
    { id: 'second', type: 'assistant_text', content, position: 1 },
  ])
  expect(mergeRuntimeConversationTurns([turn], [turn])[0].items).toEqual(turn.items)
  expect(projectRuntimeConversationTurns([turn])[0].content).toBe(`${content}\n\n${content}`)
})

test('completion without an item ID extends the streamed reply under its existing identity', () => {
  const streaming: RuntimeConversationTurn = conversationTurn('turn-1', 'streaming', [
    {
      id: nativeId,
      type: 'assistant_text',
      position: 3,
      content: 'The complete',
      createdAt: '2026-11-02T23:38:33.000Z',
    },
  ])

  const completed = reduceRuntimeConversationTurns(
    [streaming],
    assistantDone('turn-1', { content })
  )

  expect(completed[0].items).toEqual([{ ...streaming.items[0], content }])
  expect(projectRuntimeConversationTurns(completed)[0].content).toBe(content)
})

test('completion without an item ID follows the tool that separated it from streamed prose', () => {
  const turn: RuntimeConversationTurn = conversationTurn('turn', 'streaming', [
    assistantText('intro', 'Checking.', '2026-11-02'),
    {
      id: 'tool',
      type: 'block',
      block: { id: 'tool', type: 'tool', toolName: 'bash', status: 'done', createdAt: 1 },
    },
  ])
  const completion = { type: 'assistant_done', subtaskId: 'turn', content } as const
  const completed = reduceRuntimeConversationTurns([turn], completion)
  const repeated = reduceRuntimeConversationTurns(completed, completion)

  expect(repeated[0].items).toMatchObject([...turn.items, { type: 'assistant_text', content }])
})

test.each(['assistant_chunk', 'assistant_done'] as const)(
  'a late %s process block cannot duplicate a native assistant item',
  type => {
    const native: RuntimeConversationTurn = conversationTurn('turn-1', 'streaming', [
      { id: nativeId, type: 'assistant_text', content, position: 0 },
    ])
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
    const native: RuntimeConversationTurn = conversationTurn('turn-1', 'streaming', [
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
    ])
    const observed = reduceRuntimeConversationTurns(
      [native],
      assistantChunk('turn-1', contentMode === 'snapshot' ? content : ' answer', {
        itemId: nativeId,
        contentMode,
        offset: contentMode === 'snapshot' ? undefined : 'The complete'.length,
      })
    )
    expect(observed[0].items).toEqual([
      expect.objectContaining({ id: nativeId, type: 'assistant_text', content, position: 0 }),
    ])
    expect(projectRuntimeConversationTurns(observed)[0].content).toBe(content)
  }
)

test('paging reuses retained matches and misses without including replaced rows', () => {
  let visits = 0
  const latest = createLastHistoryIndex<number>(row => {
    visits++
    return row === 1
  })
  const page = [1, ...Array<number>(1000).fill(0)]
  expect(latest(page)).toBe(0)
  visits = 0
  const withoutMatch = prependHistory([0, 0], page, 1)
  expect(latest(withoutMatch)).toBe(-1)
  expect(visits).toBe(2)
  visits = 0
  const withMatch = prependHistory([1, 0], withoutMatch, 1)
  expect(latest(withMatch)).toBe(0)
  expect(visits).toBe(2)
  expect(latest(prependHistory([0], withMatch, 0))).toBe(1)
  const twoMatches = [0, 1, 0, 1]
  expect(latest(twoMatches)).toBe(3)
  expect(latest(historyPrefix(twoMatches, 3))).toBe(1)
})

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
  const completed = replaceHistoryRow(original, 1, 0)
  const first = replaceHistoryRow(completed, 64, 65)
  expect(lastWait(first)).toBe(-1)
  reads = 0
  expect(lastWait(replaceHistoryRow(first, 64, 66))).toBe(-1)
  expect(reads).toBe(1)
  expect(lastWait(original)).toBe(1)
})
