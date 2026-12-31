import { expect, test } from "vitest";
import type {
  RuntimeConversationItem,
  RuntimeConversationTurn,
} from "./runtime-conversation";
import {
  hydrateRuntimeConversationTurns,
  projectRuntimeConversationTurns,
  reduceRuntimeConversationTurns,
} from "./runtime-turns";
import { nestWorkbenchProcessingBlocks } from "./workbench-message-reducer";

const parent: RuntimeConversationItem = {
  id: "subagent-worker",
  type: "block",
  block: {
    id: "subagent-worker",
    type: "subagent",
    agentThreadId: "worker",
    status: "streaming",
    createdAt: 1,
  },
};
const guidance: RuntimeConversationItem = {
  id: "guidance",
  type: "user_message",
  message: {
    id: "guidance",
    role: "user",
    runtimeGuidance: true,
    content: "Continue investigating",
    status: "done",
    createdAt: "2026-11-10T14:40:00Z",
  },
};
const children: RuntimeConversationItem[] = ["text", "thinking", "tool"].map(
  (type) => ({
    id: `child-${type}`,
    type: "block",
    block: {
      id: `child-${type}`,
      parentToolUseId: "subagent-worker",
      createdAt: 2,
      status: "streaming",
      ...(type === "tool"
        ? { type: "tool", toolName: "shell", toolOutput: "child tool output" }
        : {
            type: type as "text" | "thinking",
            content: `child ${type} output`,
          }),
    },
  }),
);
const reply: RuntimeConversationItem = {
  id: "root-reply",
  type: "assistant_text",
  content: "Root reply",
  createdAt: "2026-11-10T14:42:00Z",
};
const turn = (
  id: string,
  items: RuntimeConversationItem[],
): RuntimeConversationTurn => ({
  id,
  status: "streaming",
  items,
});

test("parent completion preserves a child thread that is still running after guidance", () => {
  const completed = reduceRuntimeConversationTurns(
    [turn("root", [parent, guidance])],
    {
      type: "assistant_done",
      subtaskId: "root",
      content: "Root reply",
    },
  );
  expect(completed[0].status).toBe("done");
  expect(
    projectRuntimeConversationTurns(completed)[0].blocks?.[0],
  ).toMatchObject({
    id: "subagent-worker",
    agentThreadId: "worker",
    status: "streaming",
  });
  const lateChild = children[0];
  if (lateChild.type !== "block") throw new Error("Expected a child block");
  const appended = reduceRuntimeConversationTurns(completed, {
    type: "block_created",
    subtaskId: "root",
    block: lateChild.block,
  });
  expect(appended[0].status).toBe("done");
  const updated = reduceRuntimeConversationTurns(appended, {
    type: "block_updated",
    subtaskId: "root",
    blockId: lateChild.block.id,
    updates: { status: "streaming", contentDelta: " continues" },
  });
  expect(updated[0].status).toBe("done");
  expect(projectRuntimeConversationTurns(updated)[0].blocks?.[0]).toMatchObject(
    {
      children: [
        expect.objectContaining({ content: "child text output continues" }),
      ],
    },
  );
  const childCompleted = reduceRuntimeConversationTurns(completed, {
    type: "block_updated",
    subtaskId: "root",
    blockId: "subagent-worker",
    updates: { status: "done" },
  });
  expect(
    projectRuntimeConversationTurns(childCompleted)[0].blocks?.[0],
  ).toMatchObject({
    status: "done",
  });
});

test.each(["same turn", "next turn"])(
  "keeps late child output with its parent across %s guidance",
  (boundary) => {
    const turns =
      boundary === "same turn"
        ? [turn("root", [parent, guidance, ...children, reply])]
        : [
            turn("root", [parent]),
            turn("next", [guidance, ...children, reply]),
          ];
    const messages = projectRuntimeConversationTurns(turns);
    const blocks = messages.flatMap((message) =>
      nestWorkbenchProcessingBlocks(message.blocks ?? []),
    );

    expect(blocks.filter((block) => block.id.startsWith("child-"))).toEqual([]);
    expect(blocks.find((block) => block.type === "subagent")).toMatchObject({
      id: "subagent-worker",
      children: children.map((item) =>
        expect.objectContaining({ id: item.id }),
      ),
    });
    expect(
      messages
        .filter((message) => message.role === "user")
        .map((message) => message.content),
    ).toEqual(["Continue investigating"]);
    expect(
      messages
        .filter((message) => message.role === "assistant")
        .map((message) => message.content)
        .join(""),
    ).toBe("Root reply");
    expect(
      turns
        .flatMap((turn) => turn.items)
        .filter((item) => item.id.startsWith("child-")),
    ).toEqual(children);
  },
);

test("retains unattached child data without promoting it to root output while its parent loads", () => {
  const pending = [turn("root", children)];
  expect(
    projectRuntimeConversationTurns(pending).flatMap(
      (message) => message.blocks ?? [],
    ),
  ).toEqual([]);
  const loaded = projectRuntimeConversationTurns([
    turn("root", [parent, ...children]),
  ]);
  expect(loaded[0].blocks?.[0]).toMatchObject({
    id: "subagent-worker",
    children: children.map((item) => expect.objectContaining({ id: item.id })),
  });
  expect(pending[0].items).toEqual(children);
});

test('shares child views across text pages until an older tool resolves their owner', () => {
  const initial = hydrateRuntimeConversationTurns([], [
    { ...turn('boundary', [reply]), position: 20 },
    { ...turn('child', children), position: 30 },
  ], [])
  const hidden = projectRuntimeConversationTurns(initial).at(-1)!
  expect(hidden.blocks).toBeUndefined()
  const earlier = { ...turn('earlier', [{ ...reply, id: 'earlier-text' }]), position: 10 }
  const extended = hydrateRuntimeConversationTurns(initial, [earlier], [])
  expect(projectRuntimeConversationTurns(extended).at(-1)).toBe(hidden)

  // A regular tool can also own an item that was previously hidden.
  const tool: RuntimeConversationItem = {
    id: 'owner',
    type: 'block',
    block: { id: 'subagent-worker', type: 'tool', toolName: 'shell', status: 'done', createdAt: 1 },
  }
  const owner = { ...turn('owner-turn', [tool]), position: 1 }
  const complete = hydrateRuntimeConversationTurns(extended, [owner], [])
  expect(projectRuntimeConversationTurns(complete).at(-1)?.blocks?.map(block => block.id)).toEqual(
    children.map(child => child.id)
  )
  expect(hidden.blocks).toBeUndefined()
})

test("uses the block identity when a transcript item has a separate identity", () => {
  const messages = projectRuntimeConversationTurns([
    turn("root", [
      { ...parent, id: "transcript-parent" },
      guidance,
      ...children,
    ]),
  ]);
  expect(messages[0].blocks?.[0]).toMatchObject({
    id: "subagent-worker",
    children: children.map((item) => expect.objectContaining({ id: item.id })),
  });
  expect(
    parent.type === "block" &&
      parent.block.type === "subagent" &&
      parent.block.children,
  ).toBeUndefined();
});

test("keeps unrelated root blocks scoped to their original turns", () => {
  const block = (content: string): RuntimeConversationItem => ({
    id: "reused-id",
    type: "block",
    block: { id: "reused-id", type: "text", content, createdAt: 1 },
  });
  const messages = projectRuntimeConversationTurns([
    turn("first", [block("first")]),
    turn("second", [block("second")]),
  ]);
  expect(messages.map((message) => message.blocks?.[0])).toMatchObject([
    { content: "first" },
    { content: "second" },
  ]);
});

test("preserves root output attached to a loaded non-subagent tool", () => {
  const messages = projectRuntimeConversationTurns([
    turn("root", [
      {
        id: "root-tool",
        type: "block",
        block: {
          id: "root-tool",
          type: "tool",
          toolName: "shell",
          createdAt: 1,
          status: "done",
          subtaskId: "root",
        },
      },
      {
        id: "tool-text",
        type: "block",
        block: {
          id: "tool-text",
          type: "text",
          parentToolUseId: "root-tool",
          content: "Tool explanation",
          createdAt: 2,
          status: "done",
          subtaskId: "root",
        },
      },
    ]),
  ]);
  expect(messages[0].blocks?.map((block) => block.id)).toEqual([
    "root-tool",
    "tool-text",
  ]);
});

test('appending prose after a child thread does not recheck earlier text items', () => {
  const history = [turn('root', [parent]), turn('child', children)]
  projectRuntimeConversationTurns(history)
  let live = reduceRuntimeConversationTurns(history, {
    type: 'assistant_started',
    clientUserMessageId: null,
    subtaskId: 'next',
  })
  const append = (itemId: string, content: string) =>
    reduceRuntimeConversationTurns(live, { type: 'assistant_chunk', subtaskId: 'next', itemId, content })
  live = append('first', 'One')
  live = append('last', 'Two')
  const before = projectRuntimeConversationTurns(live)
  const next = append('last', ' more')
  const first = next.at(-1)!.items[0]
  let reads = 0
  const type = first.type
  Object.defineProperty(first, 'type', {
    get() {
      reads++
      return type
    },
  })
  const after = projectRuntimeConversationTurns(next)
  expect(reads).toBe(0)
  expect(after[0]).toBe(before[0])
  expect(after.at(-1)?.content).toBe(before.at(-1)?.content + ' more')
})
