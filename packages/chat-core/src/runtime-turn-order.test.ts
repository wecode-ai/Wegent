import { describe, expect, it } from "vitest";
import type { RuntimeConversationTurn } from "./runtime-conversation";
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
