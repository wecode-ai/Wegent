import { findTurnItem, replaceTurnItem, turnBlockIndexes } from './runtime-turn-item-index'
import { describe, expect, it } from "vitest";
import type { RuntimeConversationTurn } from "./runtime-conversation";
import { getLatestRuntimeLiveActivityFromTurns } from "./runtime-thinking";
import {
  hydrateRuntimeConversationTurns,
  indexRuntimeHistorySnapshot,
  mergeRuntimeConversationTurns,
  projectRuntimeConversationTurns,
  reduceRuntimeConversationTurns,
} from './runtime-conversation-turns'

const older: RuntimeConversationTurn = {
  id: "older",
  status: "done",
  items: [
    {
      id: "older-text",
      type: "assistant_text",
      content: "older",
      createdAt: "2026-10-20T02:32:26Z",
    },
  ],
};
const latest: RuntimeConversationTurn = {
  id: "latest",
  status: "done",
  items: [
    {
      id: "latest-text",
      type: "assistant_text",
      content: "latest",
      createdAt: "2026-10-20T09:36:48Z",
    },
  ],
};

describe("latest-page reconciliation with itemless historical turns", () => {
  it.each([
    { completedAt: "2026-10-19T01:00:00Z" },
    { completedAt: Date.parse("2026-10-19T01:00:00Z") },
    { startedAt: Date.parse("2026-10-19T01:00:00Z") },
  ])(
    "uses the lifecycle timestamp %j to keep the latest reply last",
    (timestamps) => {
      const failed: RuntimeConversationTurn = {
        id: "failed",
        status: "failed",
        items: [],
        error: "The request failed before producing any items",
        ...timestamps,
      };

      expect(
        mergeRuntimeConversationTurns([failed, older, latest], [latest]).map(
          (turn) => turn.id,
        ),
      ).toEqual(["failed", "older", "latest"]);
    },
  );
});

describe("native positions mixed with streamed turns", () => {
  it('keeps separate persisted turns when a page starts with a reused assistant item ID', () => {
    const reply = (id: string, index: number): RuntimeConversationTurn => ({
      id, position: index, runtimeMessageIndex: index, status: 'done',
      items: [{ type: 'assistant_text', id: 'shared', content: id, createdAt: '' }],
    })
    const newer = reply('newer', 16)
    const earlier = reply('earlier', 5)
    const history = hydrateRuntimeConversationTurns([newer], [earlier], [])
    expect(projectRuntimeConversationTurns(history).map(message => message.content))
      .toEqual(['earlier', 'newer'])
  })
  it('keeps overlapping rollout positions ordered across multiple history pages', () => {
    const current = { ...latest, position: 10 }
    const previous = { ...older, sessionOffset: -1, position: 100 }
    const first = { id: 'first', status: 'done' as const, sessionOffset: -2, position: 10, items: [] }
    const external: RuntimeConversationTurn = {
      status: "done",
      id: 'external',
      sessionOffset: -1,
      items: [{ type: 'assistant_text', createdAt: '', id: 'external-text', content: 'external' }],
    }
    const page = hydrateRuntimeConversationTurns([current], [previous, external], [])
    expect(page.map(turn => turn.id)).toEqual(['older', 'external', 'latest'])
    const history = hydrateRuntimeConversationTurns(page, [first], [])
    expect(history.map(turn => turn.id)).toEqual(['first', 'older', 'external', 'latest'])
    expect(projectRuntimeConversationTurns(history).map(message => message.content)).toEqual([
      'older',
      'external',
      'latest',
    ])
  })

  it('shares unvisited history across pages and keeps earlier snapshots addressable', () => {
    const reply = (position: number): RuntimeConversationTurn => ({
      id: 'turn-' + position,
      position,
      status: 'done',
      items: [{ type: 'assistant_text', id: 'a-' + position, content: String(position), createdAt: '' }],
    })
    const initial = hydrateRuntimeConversationTurns([], [reply(20), reply(21), reply(22)], [])
    const original = projectRuntimeConversationTurns(initial)
    const retainedTurn = initial[1]
    const retained = original[1]
    let turnReads = 0
    let messageReads = 0
    Object.defineProperty(initial, 1, {
      get() {
        turnReads++
        return retainedTurn
      },
    })
    Object.defineProperty(original, 1, {
      get() {
        messageReads++
        return retained
      },
    })
    let turns = initial
    let messages = original
    for (let index = 19; index >= 0; index--) {
      turns = hydrateRuntimeConversationTurns(turns, [reply(index)], [])
      messages = projectRuntimeConversationTurns(turns)
      expect(messages[0].content).toBe(String(index))
    }
    expect(turnReads).toBe(0)
    expect(messageReads).toBe(0)
    expect(turns.at(-2)).toBe(retainedTurn)
    expect(messages.at(-2)).toBe(retained)
    expect(messages.slice(16, 21).map(message => message.content)).toEqual([
      '16', '17', '18', '19', '20',
    ])
    expect([...turns].map(turn => turn.position)).toEqual(Array.from({ length: 23 }, (_, i) => i))
    expect(original.map(message => message.content)).toEqual(['20', '21', '22'])
  })

  it('keeps a newer pending input in place while a late prompt joins its streaming reply', () => {
    const history = hydrateRuntimeConversationTurns([], [older, latest], [])
    projectRuntimeConversationTurns(history)
    let reads = 0
    const first = history[0]
    Object.defineProperty(history, 0, {
      get() {
        reads++
        return first
      },
    })
    let turns = reduceRuntimeConversationTurns(history, {
      type: 'assistant_started',
      subtaskId: 'reply',
    })
    const message = {
      role: 'user' as const,
      content: 'Next',
      id: 'next',
      status: 'done' as const,
      createdAt: '',
    }
    turns = reduceRuntimeConversationTurns(turns, { type: 'user_added', message })
    const pending = projectRuntimeConversationTurns(turns)
    turns = reduceRuntimeConversationTurns(turns, {
      type: 'user_added',
      subtaskId: 'reply',
      message: { ...message, id: 'summary', content: 'Summary' },
    })
    projectRuntimeConversationTurns(turns)
    turns = reduceRuntimeConversationTurns(turns, {
      type: 'assistant_chunk',
      subtaskId: 'reply',
      itemId: 'answer',
      content: 'Answer',
    })
    const messages = projectRuntimeConversationTurns(turns)
    expect(reads).toBe(0)
    expect(messages.slice(-3).map(row => row.content)).toEqual(['Summary', 'Answer', 'Next'])
    expect(messages.at(-1)).toBe(pending.at(-1))
    expect(pending.at(-2)?.content).toBe('')
  })

  it.each(['live', 'refreshed', 'later turn'])('binds a reply without rereading history: %s', mode => {
    const page: RuntimeConversationTurn[] = Array.from({ length: 64 }, (_, i) => ({
      id: 'previous-' + i,
      status: 'done',
      items: [{ type: 'assistant_text', id: 'text-' + i, content: String(i), createdAt: '' }],
    }))
    const history = hydrateRuntimeConversationTurns([], page, [])
    let original = projectRuntimeConversationTurns(history)
    let reads = 0
    const observeHistory = (rows: RuntimeConversationTurn[]) => {
      const retained = rows[1]
      Object.defineProperty(rows, 1, {
        get() {
          reads++
          return retained
        },
      })
    }
    if (mode !== 'refreshed') observeHistory(history)
    const message = {
      id: 'prompt',
      role: 'user' as const,
      content: 'Question',
      status: 'done' as const,
      createdAt: '',
    }
    const pending = reduceRuntimeConversationTurns(history, { type: 'user_added', message })
    projectRuntimeConversationTurns(pending)
    let started = reduceRuntimeConversationTurns(pending, {
      type: 'assistant_started',
      clientUserMessageId: null,
      subtaskId: 'reply',
    })
    if (mode === 'refreshed') {
      started = hydrateRuntimeConversationTurns(started, page, [])
      original = projectRuntimeConversationTurns(started)
      observeHistory(started)
    }
    const later = mode === 'later turn'
    if (later) {
      projectRuntimeConversationTurns(started)
      started = reduceRuntimeConversationTurns(started, {
        type: 'assistant_started',
        clientUserMessageId: null,
        subtaskId: 'next',
      })
      projectRuntimeConversationTurns(started)
    }
    const early = reduceRuntimeConversationTurns(started, {
      type: 'assistant_chunk',
      subtaskId: 'reply',
      itemId: 'text',
      content: 'Early',
    })
    const before = projectRuntimeConversationTurns(early)
    const originalTail = before.slice(page.length).map(row => row.content)
    const expected = mode === 'refreshed' ? ['Early', 'Question'] : ['Question', 'Early']
    expect(originalTail).toEqual(later ? [...expected, ''] : expected)
    const bound = reduceRuntimeConversationTurns(early, {
      type: 'assistant_bound',
      subtaskId: 'reply',
      clientUserMessageId: message.id,
    })
    const updated = reduceRuntimeConversationTurns(bound, {
      type: 'assistant_chunk',
      subtaskId: 'reply',
      itemId: 'text',
      content: ' answer',
    })
    const final = later
      ? reduceRuntimeConversationTurns(updated, {
          type: 'assistant_chunk',
          subtaskId: 'next',
          itemId: 'more',
          content: 'Next',
        })
      : updated
    const result = projectRuntimeConversationTurns(final)
    expect(reads).toBe(0)
    expect(result.slice(page.length).map(row => row.content)).toEqual(
      later ? ['Question', 'Early answer', 'Next'] : ['Question', 'Early answer']
    )
    expect(result[page.length].turnId).toBe('reply')
    expect(result[0]).toBe(original[0])
    expect(early).toHaveLength(page.length + (later ? 3 : 2))
    expect(before.slice(page.length).map(row => row.content)).toEqual(originalTail)
    expect(updated).toHaveLength(page.length + (later ? 2 : 1))
  })

  it('joins a split boundary and reconciles an older alias of an already retained reply', () => {
    const reply = (id: string, position: number, itemId = id): RuntimeConversationTurn => ({
      id,
      position,
      status: 'done',
      items: [{ type: 'assistant_text', id: itemId, position, content: itemId, createdAt: '' }],
    })
    const current = [reply('middle', 22), reply('latest', 30)]
    indexRuntimeHistorySnapshot(current)
    const messages = projectRuntimeConversationTurns(current)
    const page = hydrateRuntimeConversationTurns(
      current,
      [reply('older', 10), reply('middle', 20, 'earlier')],
      []
    )
    expect(page[1].items.map(item => item.id)).toEqual(['earlier', 'middle'])
    expect(projectRuntimeConversationTurns(page).at(-1)).toBe(messages.at(-1))
    const result = hydrateRuntimeConversationTurns(page, [reply('canonical', 5, 'latest')], [])
    expect(result.map(turn => turn.id)).toEqual(['canonical', 'older', 'middle'])
  })

  it('keeps the first question and answer together when paging after a late update', () => {
    const reply = (position: number): RuntimeConversationTurn => ({
      id: String(position),
      position,
      status: position > 2 ? 'streaming' : 'done',
      items: [
        { type: 'assistant_text', id: 'a' + position, content: String(position), createdAt: '' },
      ],
    })
    const first = reply(2)
    first.items.unshift({
      type: 'user_message',
      id: 'question',
      message: { id: 'question', role: 'user', content: 'Question', status: 'done', createdAt: '' },
    })
    const initial = hydrateRuntimeConversationTurns([], [first, reply(3), reply(4)], [])
    const original = projectRuntimeConversationTurns(initial)
    const updated = reduceRuntimeConversationTurns(initial, {
      type: 'assistant_chunk',
      subtaskId: '3',
      itemId: 'a3',
      content: '!',
    })
    const live = projectRuntimeConversationTurns(updated)
    const paged = hydrateRuntimeConversationTurns(updated, [reply(1)], [])
    const messages = projectRuntimeConversationTurns(paged)
    const expected = ['1', 'Question', '2', '3!', '4']
    expect(messages.slice().map(row => row.content)).toEqual(expected)
    expect(messages.map(row => row.content)).toEqual(expected)
    expect([...messages]).toEqual(messages.slice())
    expect(messages[3]).toBe(live[2])
    expect(original.map(row => row.content)).toEqual(['Question', '2', '3', '4'])
  })

  it('keeps the loaded history shared when a page arrives during a live reply', () => {
    const reply = (position: number): RuntimeConversationTurn => ({
      id: String(position),
      position,
      status: 'done',
      items: [{ type: 'assistant_text', id: 'a' + position, content: String(position), createdAt: '' }],
    })
    const active: RuntimeConversationTurn = {
      ...reply(7),
      status: 'streaming',
      clientUserMessageId: 'summary',
      items: [
        {
          type: 'user_message',
          id: 'summary',
          message: { id: 'summary', role: 'user', content: 'Summary', status: 'done', createdAt: '' },
        },
        ...reply(7).items,
      ],
    }
    const initial = hydrateRuntimeConversationTurns([], [reply(4), reply(5), reply(6), active], [])
    const original = projectRuntimeConversationTurns(initial)
    const middle = initial[1]
    let reads = 0
    Object.defineProperty(initial, 1, {
      get() {
        reads++
        return middle
      },
    })
    let turns = initial
    for (const position of [3, 2]) {
      turns = hydrateRuntimeConversationTurns(turns, [reply(position)], [])
      // Exercise both a painted page and a delta coalesced with the page.
      if (position === 3) projectRuntimeConversationTurns(turns)
      turns = reduceRuntimeConversationTurns(turns, {
        type: 'assistant_chunk',
        subtaskId: '7',
        itemId: 'a7',
        content: '!',
      })
      const messages = projectRuntimeConversationTurns(turns)
      expect(messages[0].content).toBe(String(position))
      expect(messages.at(-4)).toBe(original[1])
      expect(messages.at(-2)?.content).toBe('Summary')
      expect(messages.at(-1)?.content).toBe(position === 3 ? '7!' : '7!!')
    }
    const settled = reduceRuntimeConversationTurns(turns, { type: 'assistant_done', subtaskId: '7' })
    expect(getLatestRuntimeLiveActivityFromTurns(settled).active).toBe(false)
    expect(reads).toBe(0)
    expect(original.at(-1)?.content).toBe('7')
  })

  it('keeps older pages independent after streaming, refresh and a fork from the same history', () => {
    const reply = (position: number): RuntimeConversationTurn => ({
      id: String(position),
      position,
      status: 'streaming',
      items: [{ type: 'assistant_text', id: 'a' + position, content: String(position), createdAt: '' }],
    })
    const initial = hydrateRuntimeConversationTurns([], [reply(5), reply(6), reply(7)], [])
    const live = reduceRuntimeConversationTurns(initial, {
      type: 'assistant_chunk',
      subtaskId: '7',
      itemId: 'new',
      content: 'live',
    })
    const refreshed = hydrateRuntimeConversationTurns(live, [reply(7)], [], true)
    for (const turns of [live, refreshed, initial]) {
      const retained = turns[1]
      let reads = 0
      Object.defineProperty(turns, 1, {
        get() {
          reads++
          return retained
        },
      })
      const page = hydrateRuntimeConversationTurns(turns, [reply(4)], [])
      expect(reads).toBe(0)
      expect(page.map(turn => turn.id)).toEqual(['4', '5', '6', '7'])
    }
    const alias = {
      ...reply(1),
      items: [{ type: 'assistant_text' as const, id: 'new', content: 'live', createdAt: '' }],
    }
    const merge = (turns: RuntimeConversationTurn[]) =>
      hydrateRuntimeConversationTurns(turns, [alias], []).map(turn => turn.id)
    expect(merge(live)).toEqual(['1', '5', '6'])
    expect(merge(initial)).toEqual(['1', '5', '6', '7'])
  })

  it('reuses tool identities on output changes and reindexes reclassified interactions', () => {
    const tool = (toolName: string, toolOutput: string) => ({
      type: 'tool' as const,
      id: 'tool',
      subtaskId: 'live',
      toolName,
      toolOutput,
      status: 'streaming' as const,
      createdAt: 1,
    })
    const current = hydrateRuntimeConversationTurns([], [
      { ...older, position: 5 },
      {
        id: 'live',
        position: 6,
        status: 'streaming',
        items: [
          { type: 'block', id: 'tool', position: 1, block: tool('shell', 'old') },
          { type: 'assistant_text', id: 'other', position: 2, content: 'other', createdAt: '' },
        ],
      },
    ], [])
    let reads = 0
    Object.defineProperty(current[1].items[1], 'id', {
      get() {
        reads++
        return 'other'
      },
    })
    const update = (turns: RuntimeConversationTurn[], toolName: string) =>
      reduceRuntimeConversationTurns(turns, {
        type: 'assistant_chunk',
        subtaskId: 'live',
        content: '',
        blocks: [tool(toolName, 'updated')],
      })
    const changed = update(current, 'shell')
    expect(reads).toBe(0)
    expect(changed[1].items[0]).toMatchObject({ block: { toolOutput: 'updated' } })
    const reconnecting = update(changed, 'runtime_reconnecting')
    const failed = reduceRuntimeConversationTurns(reconnecting, {
      type: 'assistant_error',
      subtaskId: 'live',
      error: 'Disconnected',
    })
    expect(reads).toBe(0)
    expect(failed[1].status).toBe('failed')
    expect(failed[1].items[0]).toMatchObject({ block: { status: 'done' } })
    expect(reconnecting[1].items[0]).toMatchObject({ block: { status: 'streaming' } })
    const page: RuntimeConversationTurn = {
      ...latest,
      position: 2,
      items: [{ type: 'assistant_text', id: 'tool', content: 'prior', createdAt: '' }],
    }
    const ids = (turns: RuntimeConversationTurn[]) =>
      hydrateRuntimeConversationTurns(turns, [page], []).map(turn => turn.id)
    const scoped = update(changed, 'request_user_input')
    expect(ids(scoped)).toEqual(['latest', 'older', 'live'])
    expect(ids(update(scoped, 'shell'))).toEqual(['latest', 'older'])
    expect(ids(failed)).toEqual(['latest', 'older'])
    expect(ids(changed)).toEqual(['latest', 'older'])
  })

  it('keeps long reply prefixes immutable and indexed across tail updates', () => {
    let reads = 0
    const items = Array.from({ length: 300 }, (_, index) => ({
      get id() {
        if (index === 0) reads++
        return String(index)
      },
      get type() {
        if (index === 0) reads++
        return 'assistant_text' as const
      },
      content: 'reply',
      createdAt: '2026-10-20T02:32:26Z',
    }))
    const live = reduceRuntimeConversationTurns([{ id: 't', status: 'streaming', items }], {
      type: 'block_created',
      subtaskId: 't',
      block: { type: 'text', id: 'tail', subtaskId: 't', content: 'a', status: 'streaming', createdAt: 1 },
    })
    reads = 0
    const updated = reduceRuntimeConversationTurns(live, {
      type: 'block_updated',
      subtaskId: 't',
      blockId: 'tail',
      updates: { content: 'ab' },
    })
    expect(reads).toBe(0)
    expect(live[0].items.at(-1)).toMatchObject({ block: { content: 'a' } })
    expect(updated[0].items.at(-1)).toMatchObject({ block: { content: 'ab' } })
    const failed = reduceRuntimeConversationTurns(updated, {
      type: 'assistant_error',
      subtaskId: 't',
      error: 'Interrupted',
    })
    expect(reads).toBe(0)
    expect(failed[0].items.at(-1)).toMatchObject({ block: { status: 'error' } })
    expect(updated[0].items.at(-1)).toMatchObject({ block: { status: 'streaming' } })
  })

  it('clips reasoning by Unicode code points and preserves replay branches', () => {
    const append = (turns: RuntimeConversationTurn[], reasoningChunk: string) =>
      reduceRuntimeConversationTurns(turns, {
        type: 'assistant_chunk', subtaskId: 't', content: '', reasoningChunk,
      })
    const prefix = '🙂'.repeat(119_999)
    const initial = append([{ id: 't', status: 'streaming', items: [] }], prefix)
    const full = append(initial, '文')
    expect(full[0].items[0]).toMatchObject({
      block: { content: prefix + '文', contentTruncated: undefined },
    })
    expect(append(full, '🚀')[0].items[0]).toMatchObject({
      block: { content: prefix.slice(2) + '文🚀', contentOriginalChars: 120_001 },
    })
    expect(append(initial, '另')[0].streamingThinkingContent).toBe(prefix + '另')
  })

  it('keeps duplicate block positions across deltas but isolates rewritten branches', () => {
    const block = {
      id: 'shared', type: 'block' as const,
      block: { type: 'text' as const, id: 'shared', subtaskId: 't', content: 'a', status: 'streaming' as const, createdAt: 1 },
    }
    let reads = 0
    const other = { ...block, get id() { reads++; return 'other' } }
    const text = { ...older.items[0], id: 'shared' }
    const items = [text, block, other, block]
    expect(turnBlockIndexes(items, 'shared')).toEqual([1, 3])
    reads = 0
    const next = replaceTurnItem(items, 1, { ...block, block: { ...block.block, content: 'ab' } })
    expect(findTurnItem(next, 'shared')).toBe(0)
    expect(findTurnItem(next, 'shared', true)).toBe(1)
    expect(turnBlockIndexes(next, 'shared')).toEqual([1, 3])
    expect(reads).toBe(0)
    expect(turnBlockIndexes(replaceTurnItem(next, 1, text), 'shared')).toEqual([3])
    expect(turnBlockIndexes(replaceTurnItem(next, 3, other), 'shared')).toEqual([1])
    expect(turnBlockIndexes(items, 'shared')).toEqual([1, 3])
  })

  it('settles and updates sparse blocks including duplicate IDs without reading unrelated rows', () => {
    const block = (id: string, toolName: string, status: 'done' | 'pending') => ({
      id, type: 'tool' as const, subtaskId: 't', toolName, status, createdAt: 1,
    })
    const items = Array.from({ length: 600 }, (_, index) => {
      const id = index === 599 ? '1' : String(index)
      const tool = index === 0
        ? block(id, 'context_compaction', 'pending')
        : block(id, 'shell', 'done')
      return { id, position: index, type: 'block' as const, block: tool }
    })
    const live = reduceRuntimeConversationTurns([{ id: 't', status: 'streaming', items }], {
      type: 'block_created',
      subtaskId: 't',
      block: block('reconnect', 'runtime_reconnecting', 'pending'),
    })
    let reads = 0
    const middle = items[300]
    Object.defineProperty(items, 300, {
      get() {
        reads++
        return middle
      },
    })
    const error = { type: 'assistant_error' as const, subtaskId: 't', error: 'Rejected' }
    const failed = reduceRuntimeConversationTurns(live, error)
    const replayed = reduceRuntimeConversationTurns(failed, error)
    expect(reads).toBe(0)
    const update = (turns: RuntimeConversationTurn[], blockId: string) =>
      reduceRuntimeConversationTurns(turns, {
        type: 'block_updated',
        subtaskId: 't',
        blockId,
        updates: { toolOutput: blockId },
      })
    const changed = update(update(replayed, '0'), '1')
    expect(reads).toBe(0)
    expect(changed[0].items[0]).toMatchObject({ block: { toolOutput: '0' } })
    expect(changed[0].items[1]).toMatchObject({ block: { toolOutput: '1' } })
    expect(changed[0].items[599]).toMatchObject({ block: { toolOutput: '1' } })
    expect(replayed[0].items[0]).toMatchObject({ block: { status: 'error' } })
    expect(replayed[0].items.at(-1)).toMatchObject({ block: { status: 'done' } })
    expect(replayed[0].items[300]).toBe(middle)
    expect(live[0].items[0]).toMatchObject({ block: { status: 'pending' } })
  })

  it('indexes new assistant IDs without changing older snapshots on discard', () => {
    const initial = hydrateRuntimeConversationTurns(
      [],
      [
        { ...older, position: 5 },
        { ...latest, position: 6, status: 'streaming', items: [{ ...latest.items[0] }] },
      ],
      []
    )
    let reads = 0
    Object.defineProperty(initial[1].items[0], 'id', {
      get() {
        reads++
        return 'latest-text'
      },
    })
    const live = reduceRuntimeConversationTurns(initial, {
      type: 'assistant_chunk',
      subtaskId: 'latest',
      reasoningChunk: 'plan',
      blocks: [
        {
          type: 'tool',
          id: 'command',
          subtaskId: 'latest',
          toolName: 'shell',
          status: 'done',
          createdAt: 1,
        },
      ],
      itemId: 'output',
      content: 'result',
    })
    // The two ID lookups may visit the old text once each. Indexing must not revisit it.
    expect(reads).toBeLessThanOrEqual(2)
    const removed = reduceRuntimeConversationTurns(live, {
      type: 'assistant_items_discarded',
      subtaskId: 'latest',
      itemIds: ['command', 'output'],
    })
    const page = (turns: RuntimeConversationTurn[], id: string) => {
      const canonical: RuntimeConversationTurn = {
        id: 'canonical',
        position: 1,
        status: 'done',
        items: [{ type: 'assistant_text', id, content: 'prior', createdAt: '' }],
      }
      return hydrateRuntimeConversationTurns(turns, [canonical], []).map(turn => turn.id)
    }
    for (const id of ['command', 'output']) {
      expect(page(initial, id)).toEqual(['canonical', 'older', 'latest'])
      expect(page(live, id)).toEqual(['canonical', 'older'])
      expect(page(removed, id)).toEqual(['canonical', 'older', 'latest'])
    }
    expect(page(removed, 'runtime-reasoning:latest')).toEqual(['canonical', 'older'])

    // A frozen reply can reuse a streamed ID without invalidating the loaded tail.
    const frozen = {
      ...older,
      id: 'frozen',
      sessionOffset: -1,
      position: 1,
      runtimeMessageIndex: 1,
      items: [{ ...older.items[0], id: 'output' }],
    }
    const changed: (string | null)[] = []
    const history = hydrateRuntimeConversationTurns(live, [frozen], [], false, [], prefix => {
      changed.push(...prefix.map(turn => turn.id))
    })
    expect(changed).toEqual(['frozen', 'older'])
    expect(history.map(turn => turn.id)).toEqual(['frozen', 'older', 'latest'])
    expect(history[2]).toBe(live[1])
  })

  const streamed = (id: string): RuntimeConversationTurn => ({
    id,
    status: "streaming",
    items: [{ id: `${id}-text`, type: 'assistant_text', content: id, createdAt: '' }],
  });

  it("keeps turns distinct when the same child agent is resumed across history pages", () => {
    const activity = {
      id: "subagent-reused-child",
      type: "block" as const,
      block: {
        id: "subagent-reused-child",
        subtaskId: 'parent',
        type: "subagent" as const,
        status: "done" as const,
        createdAt: 1,
      },
    };
    const old = {
      ...streamed("old"),
      status: "done" as const,
      position: 100,
      items: [activity],
    };
    const current = {
      ...streamed("current"),
      position: 300,
      items: [
        {
          id: "follow-up",
          type: "user_message" as const,
          message: {
            id: "follow-up",
            role: "user" as const,
            content: "New request",
            status: 'done' as const,
            createdAt: '',
          },
        },
        activity,
        ...streamed("current").items,
      ],
    };
    for (const [local, page] of [
      [old, current],
      [current, old],
    ]) {
      const merged = mergeRuntimeConversationTurns([local], [page]);
      expect(merged.map((turn) => turn.id)).toEqual(["old", "current"]);
      expect(merged[1].position).toBe(300);
      expect(merged[1].status).toBe("streaming");
      expect(merged[1].items).toEqual(current.items);
    }
  });

  it("keeps earlier streamed goal turns before a positioned latest page", () => {
    const local = [
      { ...streamed("initial"), position: 1 },
      streamed("continued-1"),
      streamed("continued-2"),
      streamed("continued-3"),
      streamed("latest"),
    ];
    const page = [
      { ...streamed("continued-3"), position: 40 },
      { ...streamed("latest"), position: 50 },
    ];
    const merged = mergeRuntimeConversationTurns(local, page);
    expect(merged.map((turn) => turn.id)).toEqual(local.map((turn) => turn.id));
    expect(merged.at(-1)?.items[0]).toMatchObject({ content: "latest" });
    expect(
      merged
        .filter((turn) => turn.position !== undefined)
        .map((turn) => turn.position),
    ).toEqual([1, 40, 50]);
    expect(
      mergeRuntimeConversationTurns(merged, page).map((turn) => turn.id),
    ).toEqual(local.map((turn) => turn.id));
  });

  it("retains a live tail after native history, even when history inserts unseen turns", () => {
    const local = [streamed("known"), streamed("live")];
    const page = [
      { ...streamed("known"), position: 10 },
      { ...streamed("discovered"), position: 20 },
    ];
    expect(
      mergeRuntimeConversationTurns(local, page).map((turn) => turn.id),
    ).toEqual(["known", "discovered", "live"]);
  });

  it("keeps observed neighbors when native identity reconciles a streamed turn alias", () => {
    const alias = streamed("alias");
    const local = [streamed("gap"), alias];
    const page = [{ ...alias, id: "native", position: 30 }];
    expect(
      mergeRuntimeConversationTurns(local, page).map((turn) => turn.id),
    ).toEqual(["gap", "native"]);
  });

  it("uses native positions to correct positioned turns without moving an observed gap to the tail", () => {
    const local = [streamed("first"), streamed("gap"), streamed("last")];
    const page = [
      { ...streamed("first"), position: 10 },
      { ...streamed("last"), position: 30 },
    ];
    expect(
      mergeRuntimeConversationTurns(local, page).map((turn) => turn.id),
    ).toEqual(["first", "gap", "last"]);
  });
});
