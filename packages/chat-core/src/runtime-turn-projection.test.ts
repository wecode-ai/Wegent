import { describe, expect, it } from "vitest";
import type {
  RuntimeConversationItem,
  RuntimeConversationTurn,
} from "./runtime-conversation";
import { projectRuntimeAssistantDisplay, projectRuntimeConversationTurn, projectRuntimeConversationTurns } from './runtime-turn-projection'
import { createHistoryProjection, createHistorySelection, createLastHistoryIndex } from './runtime-history-pages'
import {
  appendRuntimeConversationGuidance,
  reduceRuntimeConversationTurns,
} from "./runtime-turns";
import {
  runtimeConversationTurnActiveSleep,
  runtimeConversationTurnGuidanceIds,
} from "./runtime-history-index";

const text: RuntimeConversationItem = {
  id: "native-final",
  type: "assistant_text",
  content: "```sql\nSELECT 1;\n```",
  createdAt: "2026-10-21T19:00:00Z",
};
const reasoning: RuntimeConversationItem = {
  id: "native-reasoning",
  type: "block",
  block: {
    id: "native-reasoning",
    type: "thinking",
    content: "Plan",
    createdAt: 1,
  },
};
const turn: RuntimeConversationTurn = {
  id: "turn-1",
  status: "streaming",
  items: [],
};
const project = (items: RuntimeConversationItem[]) =>
  projectRuntimeConversationTurn({ ...turn, items });

describe("assistant view identity", () => {
  it("reuses the visible tool history across coalesced tail text updates", () => {
    const original = { ...turn, items: [reasoning, text] };
    const previous = projectRuntimeConversationTurn(original).at(-1)!;
    let turns = [original];
    for (const content of ["First replacement", "Last replacement"]) {
      turns = reduceRuntimeConversationTurns(turns, {
        type: "assistant_chunk",
        subtaskId: turn.id!,
        itemId: text.id,
        content,
        contentMode: "snapshot",
      });
    }

    const updated = projectRuntimeConversationTurn(turns[0]);
    expect(updated).toEqual(projectRuntimeConversationTurn(structuredClone(turns[0])));
    expect(updated.at(-1)?.content).toBe("Last replacement");
    expect(updated.at(-1)?.blocks).toBe(previous.blocks);
  });

  it('keeps earlier interleaved prose intact when the tail changes and tools are filtered', () => {
    const original = { ...turn, items: [{ ...text, id: 'intro', content: 'Intro' }, reasoning, text] }
    const before = projectRuntimeConversationTurn(original).at(-1)!
    const blocks = before.blocks!
    const first = projectRuntimeAssistantDisplay(before, blocks)
    const [next] = reduceRuntimeConversationTurns([original], {
      type: 'assistant_chunk',
      subtaskId: turn.id!,
      itemId: text.id,
      content: 'Revised',
      contentMode: 'snapshot',
    })
    const after = projectRuntimeConversationTurn(next).at(-1)!
    expect(projectRuntimeAssistantDisplay(after, blocks).segments).toMatchObject([
      { content: 'Intro' }, { kind: 'processing' }, { content: 'Revised' },
    ])
    expect(projectRuntimeAssistantDisplay(after, []).segments).toMatchObject([
      { content: 'Intro\n\nRevised' },
    ])
    expect(first.segments.at(-1)).toMatchObject({ content: text.content })
    expect(projectRuntimeAssistantDisplay(after, blocks, true).segments.at(-1)).toMatchObject({
      sources: [{ itemId: text.id }],
    })
  })

  it("reuses display order while applying successive updates to the last reasoning block", () => {
    const original = { ...turn, items: [text, reasoning] };
    const previous = projectRuntimeConversationTurn(original).at(-1)!;
    let turns = [original];
    for (const contentDelta of [" the", " reply"]) {
      turns = reduceRuntimeConversationTurns(turns, {
        type: "block_updated",
        subtaskId: turn.id!,
        blockId: reasoning.id,
        updates: { contentDelta, status: "streaming" },
      });
    }

    const updated = projectRuntimeConversationTurn(turns[0]);
    expect(updated).toEqual(projectRuntimeConversationTurn(structuredClone(turns[0])));
    expect(updated.at(-1)?.streamingThinkingContent).toBe("Plan the reply");
    expect(updated.at(-1)?.runtimeDisplayItems).toBe(previous.runtimeDisplayItems);
  });

  it("reuses display order for reasoning deltas after tool history", () => {
    const toolHistory = Array.from({ length: 180 }, (_, index): RuntimeConversationItem => ({
      id: `tool-${index}`,
      type: "block",
      block: {
        id: `tool-${index}`,
        type: "tool",
        toolName: "command_execution",
        status: "done",
        createdAt: 1,
      },
    }));
    const initial = reduceRuntimeConversationTurns([{ ...turn, items: [...toolHistory, text] }], {
      type: "assistant_chunk",
      subtaskId: turn.id!,
      reasoningChunk: "Plan",
    });
    const previous = projectRuntimeConversationTurn(initial[0]).at(-1)!;
    let turns = initial;
    for (const reasoningChunk of [" the", " reply"]) {
      turns = reduceRuntimeConversationTurns(turns, {
        type: "assistant_chunk",
        subtaskId: turn.id!,
        reasoningChunk,
      });
    }

    const updated = projectRuntimeConversationTurn(turns[0]);
    expect(updated).toEqual(projectRuntimeConversationTurn(structuredClone(turns[0])));
    expect(updated.at(-1)?.streamingThinkingContent).toBe("Plan the reply");
    expect(updated.at(-1)?.runtimeDisplayItems).toBe(previous.runtimeDisplayItems);
  });

  it("projects the canonical turn identity on users whose request alias was rebound", () => {
    const result = projectRuntimeConversationTurn({
      ...turn,
      id: "native-turn",
      items: [
        {
          id: "user",
          type: "user_message",
          message: {
            id: "client-user",
            role: "user",
            content: "Edit me",
            status: "done",
            createdAt: "",
            turnId: "request-turn",
            subtaskId: "request-turn",
          },
        },
      ],
    });
    expect(result[0].turnId).toBe("native-turn");
    expect(result[0].subtaskId).toBe("native-turn");
  });

  it.each(['assistant_error', 'assistant_cancelled', 'assistant_done'] as const)(
    '%s settles unfinished compaction without changing prior success or background work',
    type => {
      const compact = (id: string, status: 'pending' | 'done') => ({
        id,
        type: 'block' as const,
        block: {
          id,
          subtaskId: turn.id!,
          type: 'tool' as const,
          toolName: 'context_compaction',
          status,
          createdAt: 1,
        },
      })
      const live: RuntimeConversationTurn = {
        ...turn,
        items: [
          compact('completed', 'done'),
          compact('open', 'pending'),
          {
            id: 'worker',
            type: 'block',
            block: {
              id: 'worker',
              subtaskId: turn.id!,
              type: 'subagent',
              agentThreadId: 'child',
              status: 'streaming',
              createdAt: 1,
            },
          },
        ],
      }
      const original = projectRuntimeConversationTurn(live)[0]
      const [settled] = reduceRuntimeConversationTurns(
        [live],
        type === 'assistant_error'
          ? { type, subtaskId: turn.id!, error: 'Compaction rejected' }
          : { type, subtaskId: turn.id! }
      )
      expect(settled.items[1]).toMatchObject({
        block: { status: 'error', completedAt: expect.any(Number) },
      })
      expect(projectRuntimeConversationTurn(settled)[0].blocks?.map(block => block.status)).toEqual([
        'done',
        'error',
        'streaming',
      ])
      expect(original.blocks?.[1].status).toBe('pending')
    }
  )

  it("keeps pre-prompt processing in the same reply when native positions put it before the initial user", () => {
    const compact: RuntimeConversationItem = {
      id: "compact",
      position: 1,
      type: "block",
      block: {
        id: "compact",
        subtaskId: "turn-1",
        type: "tool",
        toolName: "context_compaction",
        status: "done",
        createdAt: 1,
      },
    };
    const user: RuntimeConversationItem = {
      id: "user",
      position: 2,
      type: "user_message",
      message: {
        id: "client-user",
        role: "user",
        content: "Continue",
        status: "done",
        createdAt: "",
      },
    };
    const result = projectRuntimeConversationTurn({
      ...turn,
      status: "done",
      items: [compact, user, text],
    });
    expect(result.map((message) => message.role)).toEqual([
      "user",
      "assistant",
    ]);
    expect(result[1].id).toBe("runtime-view:turn-1:assistant");
    expect(result[1].blocks).toEqual([compact.block]);
    expect(result[1].content).toBe(text.content);
  });
  it("keeps the same view from empty startup through late reasoning and native recovery", () => {
    const initial = project([])[0];
    const streamed = project([
      { ...text, id: "assistant-turn-1" },
      reasoning,
    ])[0];
    const recovered = projectRuntimeConversationTurn({
      ...turn,
      status: "done",
      items: [reasoning, text],
    })[0];

    expect(streamed.id).toBe(initial.id);
    expect(recovered.id).toBe(streamed.id);
    expect(recovered.content).toBe(text.content);
  });

  it("gives each guidance boundary a distinct stable assistant view", () => {
    const guidance: RuntimeConversationItem = {
      id: "guidance-1",
      type: "user_message",
      message: {
        id: "guidance-1",
        role: "user",
        content: "Continue",
        status: "done",
        runtimeGuidance: true,
      },
    };
    const before = project([
      text,
      guidance,
      { ...text, id: "after", content: "After" },
    ]);
    const after = project([
      reasoning,
      text,
      guidance,
      { ...reasoning, id: "later-reasoning" },
      { ...text, id: "after", content: "After" },
    ]);

    expect(before.map((message) => message.id)).toEqual(
      after.map((message) => message.id),
    );
    expect(new Set(before.map((message) => message.id)).size).toBe(3);
    expect(before.map((message) => message.content)).toEqual([
      text.content,
      "Continue",
      "After",
    ]);
  });

  it('preserves earlier guidance snapshots across successive live tail replacements', () => {
    const prompts: RuntimeConversationItem[] = Array.from({ length: 48 }, (_, i) => ({
      type: 'user_message',
      id: String(i),
      message: { id: String(i), role: 'user', content: 'Continue', runtimeGuidance: true },
    }))
    const initial = [{ ...turn, id: 'earlier', items: [text] }, { ...turn, items: [...prompts, text] }]
    const append = (current: RuntimeConversationTurn[]) =>
      reduceRuntimeConversationTurns(current, {
        type: 'assistant_chunk',
        subtaskId: 'turn-1',
        itemId: text.id,
        contentMode: 'delta',
        content: '!',
      })
    const original = projectRuntimeConversationTurns(initial)
    const updated = append(initial)
    const first = projectRuntimeConversationTurns(updated)
    const second = projectRuntimeConversationTurns(append(updated))
    expect(second.slice(0, -1)).toEqual(original.slice(0, -1))
    let reads = 0
    const select = createHistorySelection<(typeof first)[number]>(row => {
      reads++
      return row.role === 'assistant' && Boolean(row.content)
    })
    select(first, () => {})
    reads = 0
    const positions: number[] = []
    select(second, (_, index) => positions.push(index))
    expect(positions).toEqual([0, second.length - 1])
    expect(reads).toBe(1)
    type Row = (typeof first)[number]
    const last = createLastHistoryIndex<Row>(row => {
      reads++
      return row.content === 'absent'
    })
    const visible = createHistoryProjection<Row>(row => {
      reads++
      return Boolean(row.content)
    })
    last(first)
    visible(first, new Map())
    reads = 0
    expect(last(second)).toBe(-1)
    expect(visible(second, new Map())).toEqual(second.filter(row => row.content))
    expect(reads).toBe(2)
    expect(second[32]).toBe(original[32])
    expect([original, first, second].map(rows => rows.at(-1)?.content)).toEqual([
      text.content, text.content + '!', text.content + '!!',
    ])
  })

  it("splits an existing reply before the first user without a guidance flag", () => {
    const content = "API error: CORE_GUIDANCE";
    const result = projectRuntimeConversationTurn({
      ...turn,
      status: "failed",
      error: content,
      items: [
        { ...text, id: "early", content },
        {
          id: "follow-up",
          type: "user_message",
          message: {
            id: "client-follow-up",
            role: "user",
            content: "Continue",
            status: "done",
          },
        },
        { ...text, id: "final", content },
      ],
    });

    expect(result.map((message) => message.id)).toEqual([
      "runtime-view:turn-1:assistant",
      "client-follow-up",
      "runtime-view:turn-1:after:follow-up",
    ]);
    expect(result.map((message) => message.content)).toEqual([
      content,
      "Continue",
      content,
    ]);
    expect(result.map((message) => message.status)).toEqual([
      "done",
      "done",
      "failed",
    ]);
    expect(result[0].error).toBeUndefined();
    expect(result[2].error).toBe(content);
    expect(result[0].runtimeDisplayItems).toEqual([
      { id: "early", type: "assistant_text", content },
    ]);
    expect(result[1].runtimeItemId).toBe("follow-up");
    expect(result[2].runtimeDisplayItems).toEqual([
      { id: "final", type: "assistant_text", content },
    ]);
  });

  it("maintains turn guidance IDs incrementally across streaming and sequential appends", () => {
    expect(runtimeConversationTurnGuidanceIds(undefined).size).toBe(0);

    const nativeTurn: RuntimeConversationTurn = {
      ...turn,
      items: [
        text,
        {
          id: "native-transcript-item-1",
          type: "user_message",
          message: {
            id: "projected-inline",
            role: "user",
            content: "Shown in transcript",
            status: "pending",
            runtimeGuidance: true,
          },
        },
      ],
    };
    const initialIds = runtimeConversationTurnGuidanceIds(nativeTurn);
    expect(initialIds.has("projected-inline")).toBe(true);
    expect(initialIds.has("native-transcript-item-1")).toBe(false);

    const afterChunk = reduceRuntimeConversationTurns([nativeTurn], {
      type: "assistant_chunk",
      subtaskId: "turn-1",
      itemId: "native-final",
      content: "more output",
    });
    expect(runtimeConversationTurnGuidanceIds(afterChunk[0])).toBe(initialIds);

    const afterSecondGuidance = appendRuntimeConversationGuidance(
      afterChunk,
      "turn-1",
      {
        id: "guidance-2",
        role: "user",
        content: "Second guidance",
        status: "pending",
        runtimeGuidance: true,
      },
      "steer",
    );
    const updatedIds = runtimeConversationTurnGuidanceIds(afterSecondGuidance[0]);
    expect(updatedIds).not.toBe(initialIds);
    expect(updatedIds.has("projected-inline")).toBe(true);
    expect(updatedIds.has("guidance-2")).toBe(true);
    expect(initialIds.has("guidance-2")).toBe(false);

    // A delayed steer receipt or reconcile matching message.id must not duplicate
    // a native guidance item whose item.id differs from message.id.
    const nativeWithPos: RuntimeConversationTurn = {
      ...turn,
      items: [
        text,
        {
          id: "native-transcript-item-1",
          position: 3,
          type: "user_message",
          message: {
            id: "projected-inline",
            role: "user",
            content: "Shown in transcript",
            status: "done",
            runtimeGuidance: true,
          },
        },
      ],
    };
    const afterDelayedSteer = appendRuntimeConversationGuidance(
      [nativeWithPos],
      "turn-1",
      {
        id: "projected-inline",
        role: "user",
        content: "Shown in transcript",
        status: "pending",
        runtimeGuidance: true,
      },
      "steer",
    );
    expect(afterDelayedSteer[0]).toBe(nativeWithPos);
    expect(afterDelayedSteer[0].items).toHaveLength(2);

    const afterReconcile = appendRuntimeConversationGuidance(
      afterDelayedSteer,
      "turn-1",
      {
        id: "projected-inline",
        role: "user",
        content: "Shown in transcript",
        status: "done",
        runtimeGuidance: true,
      },
      "reconcile",
    );
    expect(afterReconcile[0].items).toHaveLength(2);
    expect(afterReconcile[0].items[1]).toMatchObject({
      id: "native-transcript-item-1",
      position: 3,
      type: "user_message",
      message: { id: "projected-inline", status: "done", runtimeGuidance: true },
    });
    expect(runtimeConversationTurnGuidanceIds(afterReconcile[0]).has("projected-inline")).toBe(
      true,
    );
  });

  it("tracks active top-level sleep across trailing guidance, block_updated, and non-monotonic IDs", () => {
    const firstSleep = {
      id: "call_zzz",
      type: "tool" as const,
      subtaskId: "turn-1",
      toolName: "sleep",
      status: "pending" as const,
      toolInput: { duration_ms: 5_000 },
      createdAt: 100,
    };
    const withSleep = reduceRuntimeConversationTurns([turn], {
      type: "block_created",
      subtaskId: "turn-1",
      block: firstSleep,
    });
    expect(runtimeConversationTurnActiveSleep(withSleep[0])).toMatchObject({
      id: "call_zzz",
      status: "pending",
      toolInput: { duration_ms: 5_000 },
    });

    const withUpdatedDuration = reduceRuntimeConversationTurns(withSleep, {
      type: "block_updated",
      subtaskId: "turn-1",
      blockId: "call_zzz",
      updates: { toolInput: { duration_ms: 12_000 } },
    });
    expect(runtimeConversationTurnActiveSleep(withUpdatedDuration[0])?.toolInput).toEqual({
      duration_ms: 12_000,
    });

    const withGuidance = appendRuntimeConversationGuidance(
      withUpdatedDuration,
      "turn-1",
      {
        id: "guidance-during-sleep",
        role: "user",
        content: "Follow up while sleeping",
        status: "pending",
        runtimeGuidance: true,
      },
      "steer",
    );
    expect(runtimeConversationTurnActiveSleep(withGuidance[0])?.id).toBe("call_zzz");

    const withLaterSleep = reduceRuntimeConversationTurns(withGuidance, {
      type: "block_created",
      subtaskId: "turn-1",
      block: { ...firstSleep, id: "call_aaa", createdAt: 200 },
    });
    expect(runtimeConversationTurnActiveSleep(withLaterSleep[0])?.id).toBe("call_aaa");

    const afterChildReclassify = reduceRuntimeConversationTurns(withLaterSleep, {
      type: "block_updated",
      subtaskId: "turn-1",
      blockId: "call_aaa",
      updates: { parentToolUseId: "parent-1" },
    });
    expect(runtimeConversationTurnActiveSleep(afterChildReclassify[0])?.id).toBe("call_zzz");

    const afterWake = reduceRuntimeConversationTurns(afterChildReclassify, {
      type: "block_updated",
      subtaskId: "turn-1",
      blockId: "call_zzz",
      updates: { status: "done" },
    });
    expect(runtimeConversationTurnActiveSleep(afterWake[0])).toBeUndefined();
    expect(runtimeConversationTurnActiveSleep(withGuidance[0])?.id).toBe("call_zzz");
  });
});
