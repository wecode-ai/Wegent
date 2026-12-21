import { appendAcceptedRuntimeConversationUser } from "./runtime-turn-updates";
import { projectRuntimePaneTranscript } from "./runtime-transcript-page";
import { getLatestRuntimeLiveActivityFromTurns } from "./runtime-thinking";
import { describe, expect, it, vi } from "vitest";
import type {
  RuntimeConversationItem,
  RuntimeConversationTurn,
  RuntimePaneMessageAction,
} from "./runtime-conversation";
import {
  hydrateRuntimeConversationTurns,
  mergeRuntimeConversationTurns,
  reduceRuntimeConversationTurns,
} from "./runtime-conversation-turns";

const item = (id: string, position: number): RuntimeConversationItem => ({
  id,
  position,
  type: "assistant_text",
  content: "Repeated progress",
  createdAt: "2026-10-23T00:00:00Z",
});
const turn = (items: RuntimeConversationItem[]): RuntimeConversationTurn => ({
  id: "turn",
  status: "streaming",
  items,
});
const ids = (turns: RuntimeConversationTurn[]) =>
  turns[0].items.map((item) => item.id);

describe("native conversation ordering contract", () => {
  it("keeps streamed commentary after a late native user without persisted positions", () => {
    const live = turn([
      {
        id: "commentary",
        type: "block",
        block: {
          id: "commentary",
          type: "text",
          content: "Reply is running",
          status: "done",
          createdAt: "2026-11-16T07:00:30Z",
        },
      },
    ]);
    const snapshot = turn([
      {
        id: "native-reply-user",
        type: "user_message",
        message: {
          id: "native-reply-user",
          role: "user",
          content: "Continue the task",
          status: "done",
          createdAt: "2026-11-16T07:00:29Z",
        },
      },
    ]);
    const merged = mergeRuntimeConversationTurns([live], [snapshot]);
    expect(ids(merged)).toEqual(["native-reply-user", "commentary"]);
    expect(getLatestRuntimeLiveActivityFromTurns(merged)).toMatchObject({
      active: true,
      processText: "Reply is running",
    });
  });
  const recovery: RuntimePaneMessageAction = {
    type: "block_created",
    subtaskId: "turn",
    block: {
      id: "reconnecting-turn",
      type: "tool",
      toolName: "runtime_reconnecting",
      status: "streaming",
      createdAt: 2,
    },
  };
  const overloaded = (): RuntimeConversationTurn => ({
    ...turn([item("native-progress", 1)]),
    status: "failed",
    error: "Selected model is at capacity.",
    completedAt: "2026-10-23T00:00:01Z",
  });

  it.each([false, true])(
    "keeps live recovery over an in-flight failure snapshot (applied: %s)",
    (alreadyApplied) => {
      const local = [turn([])];
      const observed = alreadyApplied
        ? reduceRuntimeConversationTurns(local, recovery)
        : local;
      const result = hydrateRuntimeConversationTurns(
        observed,
        [overloaded()],
        [recovery],
        alreadyApplied,
      );

      expect(result[0].status).toBe("streaming");
      expect(result[0].error).toBeUndefined();
      expect(result[0].completedAt).toBeUndefined();
      expect(ids(result)).toContain("native-progress");
      expect(ids(result)).toContain("reconnecting-turn");

      const terminal = { ...overloaded(), error: "Permission denied" };
      const refreshed = hydrateRuntimeConversationTurns(result, [terminal], []);
      expect(refreshed[0].status).toBe("failed");
      expect(refreshed[0].error).toBe("Permission denied");
    },
  );

  it("preserves a terminal live error after recovery instead of an older overload", () => {
    const result = hydrateRuntimeConversationTurns(
      [turn([])],
      [overloaded()],
      [
        recovery,
        {
          type: "assistant_error",
          subtaskId: "turn",
          error: "Permission denied",
        },
      ],
    );
    expect(result[0].status).toBe("failed");
    expect(result[0].error).toBe("Permission denied");
  });

  it.each(["mcp_form", "mcp_url"])(
    "does not alias a pending %s turn to an answered turn that reused its request id",
    (interactionKind) => {
      const interaction = (turnId: string, status: string) => ({
        id: "request-user-input-2",
        type: "block" as const,
        block: {
          id: "request-user-input-2",
          type: "tool",
          tool_name: "request_user_input",
          status: status === "pending" ? "pending" : "done",
          render_payload: {
            kind: "request_user_input",
            interactionKind,
            interactionScope: turnId,
            interactionStatus: status,
            requestId: 2,
          },
        },
      });
      const page = projectRuntimePaneTranscript({
        runtime: "codex",
        workspacePath: "/repo",
        messages: [],
        turns: [
          { id: "previous", status: "done", position: 1, items: [] },
          {
            id: "current",
            status: "inProgress",
            position: 10,
            items: [interaction("current", "pending")],
          },
        ],
        runtimeTurns: [
          {
            id: "previous",
            status: "done",
            items: [interaction("previous", "answered")],
          },
        ],
      });
      expect(page.turns.map((turn) => turn.id)).toEqual([
        "previous",
        "current",
      ]);
      expect(
        page.messages.map((message) => [
          message.turnId,
          message.blocks?.[0]?.renderPayload?.interactionStatus,
        ]),
      ).toEqual([
        ["previous", "answered"],
        ["current", "pending"],
      ]);
      expect(page.messages[1].status).toBe("streaming");
    },
  );

  it("reconciles late block snapshots through the same output-preserving merge as history", () => {
    const block = {
      id: "command",
      subtaskId: "turn",
      type: "tool" as const,
      toolName: "exec_command",
      status: "streaming" as const,
      createdAt: 1,
      renderPayload: { kind: "command_execution", status: "inProgress" },
    };
    let turns: RuntimeConversationTurn[] = [
      {
        id: "turn",
        status: "done",
        items: [
          {
            id: block.id,
            type: "block",
            block: { ...block, toolOutput: "tick8\ntick9\n" },
          },
        ],
      },
    ];
    turns = reduceRuntimeConversationTurns(turns, {
      type: "block_created",
      subtaskId: "turn",
      block: { ...block, toolOutput: "tick8\n" },
    });
    turns = reduceRuntimeConversationTurns(turns, {
      type: "block_updated",
      subtaskId: "turn",
      blockId: block.id,
      updates: { toolOutputDelta: "tick10\n" },
    });
    expect(turns[0].items[0]).toMatchObject({
      block: { toolOutput: "tick8\ntick9\ntick10\n" },
    });
  });
  it("keeps the observed pending start when send acknowledgement assigns the native turn", () => {
    const pending: RuntimeConversationTurn = {
      id: null,
      clientUserMessageId: "user",
      status: "pending",
      startedAt: 40_000,
      items: [],
    };
    expect(
      reduceRuntimeConversationTurns([pending], {
        type: "assistant_started",
        subtaskId: "turn",
        clientUserMessageId: "user",
        startedAt: 42_000,
      })[0],
    ).toMatchObject({ id: "turn", startedAt: 40_000 });
  });
  it("keeps native history when a new turn starts with a stale user binding", () => {
    const prior: RuntimeConversationTurn = {
      ...turn([{ ...item("earlier-result", 0), createdAt: new Date(41_000).toISOString() }]),
      clientUserMessageId: "earlier-message",
      startedAt: 40_000,
      status: "done",
    };
    const binding = {
      subtaskId: "next-turn",
      clientUserMessageId: "earlier-message",
    };
    const turns = reduceRuntimeConversationTurns([prior], {
      type: "assistant_bound",
      ...binding,
    });
    const next = reduceRuntimeConversationTurns(turns, {
      type: "assistant_started",
      startedAt: 48_000,
      ...binding,
    });
    expect(next).toEqual([
      prior,
      expect.objectContaining({
        id: "next-turn",
        clientUserMessageId: undefined,
        items: [],
        status: "streaming",
      }),
    ]);
    const approval = {
      id: "request-user-input-2",
      type: "tool",
      toolName: "request_user_input",
      status: "pending",
      createdAt: 49_000,
      renderPayload: {
        kind: "request_user_input",
        requestId: 2,
        interactionScope: "next-turn",
      },
    } as const;
    const withApproval = reduceRuntimeConversationTurns(next, {
      type: "block_created",
      subtaskId: "next-turn",
      block: approval,
    });
    const hydrated = hydrateRuntimeConversationTurns(withApproval, [prior], []);
    expect(hydrated.map((turn) => turn.id)).toEqual(["turn", "next-turn"]);
    expect(hydrated[1].items).toMatchObject([{ type: "block", block: approval }]);
  });
  it("binds a metadata-only pending user without starting or replacing its observed interval", () => {
    const pending: RuntimeConversationTurn = {
      id: null,
      clientUserMessageId: "user",
      status: "pending",
      startedAt: 40_000,
      items: [],
    };
    const bound = reduceRuntimeConversationTurns([pending], {
      type: "assistant_bound",
      subtaskId: "turn",
      clientUserMessageId: "user",
    });
    expect(bound).toEqual([{ ...pending, id: "turn" }]);
    expect(
      reduceRuntimeConversationTurns(bound, {
        type: "assistant_started",
        subtaskId: "turn",
        clientUserMessageId: null,
        startedAt: 42_000,
      }),
    ).toEqual([{ ...pending, id: "turn", status: "streaming" }]);
  });
  it("freezes the observed interval without reconstructing a millisecond endpoint from rounded native timestamps", () => {
    vi.spyOn(Date, "now").mockReturnValue(58_200);
    try {
      const settled = reduceRuntimeConversationTurns(
        [
          {
            id: "turn",
            status: "streaming",
            startedAt: 40_200,
            items: [],
          },
        ],
        {
          type: "assistant_done",
          subtaskId: "turn",
          startedAt: 40_000,
          durationMs: 17_600,
        },
      );
      expect(settled[0]).toMatchObject({
        startedAt: 40_200,
        durationMs: 18_000,
        completedAt: new Date(58_200).toISOString(),
      });
      vi.mocked(Date.now).mockReturnValue(90_000);
      expect(
        reduceRuntimeConversationTurns(settled, {
          type: "assistant_done",
          subtaskId: "turn",
        })[0],
      ).toMatchObject({
        durationMs: 18_000,
        completedAt: new Date(58_200).toISOString(),
      });
      vi.mocked(Date.now).mockReturnValue(58_200);
      expect(
        reduceRuntimeConversationTurns(
          [{ ...settled[0], completedAt: null, durationMs: undefined }],
          {
            type: "assistant_done",
            subtaskId: "turn",
          },
        )[0],
      ).toMatchObject({
        durationMs: 18_000,
        completedAt: new Date(58_200).toISOString(),
      });
      expect(
        mergeRuntimeConversationTurns(
          [
            {
              id: "turn",
              status: "streaming",
              startedAt: 40_200,
              items: [],
            },
          ],
          [
            {
              id: "turn",
              status: "done",
              startedAt: 40_000,
              durationMs: 17_600,
              items: [],
            },
          ],
        )[0],
      ).toMatchObject({ durationMs: 18_000 });
    } finally {
      vi.restoreAllMocks();
    }
  });
  it("settles duration against the same start already displayed while the turn was running", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(60_000);
    const running: RuntimeConversationTurn = {
      id: "turn",
      status: "streaming",
      startedAt: 40_000,
      items: [],
    };
    const settled = reduceRuntimeConversationTurns([running], {
      type: "assistant_done",
      subtaskId: "turn",
      startedAt: 43_000,
      durationMs: 17_000,
    });
    expect(settled[0]).toMatchObject({ startedAt: 40_000, durationMs: 20_000 });
    const native = {
      ...running,
      status: "done" as const,
      startedAt: 43_000,
      durationMs: 17_000,
    };
    expect(mergeRuntimeConversationTurns([running], [native])[0]).toMatchObject(
      { startedAt: 40_000, durationMs: 20_000 },
    );
    clock.mockRestore();
  });

  it("retains observed child reasoning when a native parent snapshot omits it", () => {
    const reasoning = {
      id: "child-reasoning",
      subtaskId: "turn",
      type: "thinking" as const,
      content: "Observed child reasoning",
      status: "done" as const,
      createdAt: 1,
    };
    const command = {
      id: "child-command",
      subtaskId: "turn",
      type: "tool" as const,
      toolName: "exec_command",
      status: "done" as const,
      createdAt: 2,
    };
    const parent = (
      children: (typeof reasoning | typeof command)[],
      agentThreadId = "child-thread",
    ): RuntimeConversationItem => ({
      id: "parent",
      position: 10,
      type: "block",
      block: {
        id: "parent",
        subtaskId: "turn",
        type: "subagent",
        agentThreadId,
        status: "streaming",
        createdAt: 1,
        children,
      },
    });
    const merged = mergeRuntimeConversationTurns(
      [turn([parent([reasoning, command])])],
      [turn([parent([command])])],
    );
    expect(merged[0].items[0]).toMatchObject({
      block: { children: [reasoning, command] },
    });
    const incoming = parent([command]);
    if (incoming.type !== "block") throw new Error("Expected a block");
    let streamed = reduceRuntimeConversationTurns(
      [turn([parent([reasoning, command])])],
      { type: "block_created", subtaskId: "turn", block: incoming.block },
    );
    streamed = reduceRuntimeConversationTurns(streamed, {
      type: "block_updated",
      subtaskId: "turn",
      blockId: "parent",
      updates: { children: [command] },
    });
    expect(streamed[0].items[0]).toMatchObject({
      block: { children: [reasoning, command] },
    });
    const changedChild = mergeRuntimeConversationTurns(
      [turn([parent([reasoning])])],
      [turn([parent([command], "another-child")])],
    );
    expect(changedChild[0].items[0]).toMatchObject({
      block: { agentThreadId: "another-child", children: [command] },
    });
  });

  it("keeps the legacy display adapter when a page carries assistant output without native turns", () => {
    const page = projectRuntimePaneTranscript({
      runtime: "codex",
      workspacePath: "/repo",
      turns: [],
      runtimeTurns: [],
      messages: [
        { id: "legacy-user", role: "user", content: "Prompt" },
        { id: "legacy-assistant", role: "assistant", content: "Answer" },
      ],
    });
    expect(page.messages.map((message) => message.content)).toEqual([
      "Prompt",
      "Answer",
    ]);
    expect(page.turns).toEqual([]);
  });

  it("does not invent an observed boundary when a native user first arrives after live output", () => {
    const live = turn([
      {
        id: "reply",
        type: "assistant_text",
        content: "Partial",
        createdAt: "",
      },
    ]);
    const native = turn([
      {
        id: "native-user",
        position: 1,
        type: "user_message",
        message: {
          id: "native-user",
          role: "user",
          content: "Prompt",
          status: "done",
          createdAt: "",
        },
      },
    ]);
    expect(ids(mergeRuntimeConversationTurns([live], [native]))).toEqual([
      "native-user",
      "reply",
    ]);
  });

  it("uses a snapshot's observed trailing output after its native user boundary", () => {
    const reply: RuntimeConversationItem = {
      ...item("reply", 2),
      position: undefined,
    };
    const user: RuntimeConversationItem = {
      id: "native-user",
      type: "user_message",
      message: {
        id: "client-user",
        role: "user",
        content: "Prompt",
        status: "done",
      },
    };
    const merged = mergeRuntimeConversationTurns(
      [turn([reply, user])],
      [turn([{ ...user, position: 1 }, reply])],
    );
    expect(ids(merged)).toEqual(["native-user", "reply"]);
    const page = projectRuntimePaneTranscript({
      runtime: "codex",
      workspacePath: "/repo",
      messages: [],
      turns: merged,
      runtimeTurns: [],
    });
    expect(
      page.messages.map((message) => [message.role, message.status]),
    ).toEqual([
      ["user", "done"],
      ["assistant", "streaming"],
    ]);
  });

  it("retains an observed gap when a later delta carries no native boundary", () => {
    const reply: RuntimeConversationItem = {
      ...item("reply", 1),
      position: undefined,
    };
    expect(
      ids(
        mergeRuntimeConversationTurns(
          [turn([reply, item("native", 2)])],
          [turn([reply])],
        ),
      ),
    ).toEqual(["reply", "native"]);
  });

  it("materializes the accepted user when turn start supplied only its identity", () => {
    const turns: RuntimeConversationTurn[] = [
      {
        id: "started",
        clientUserMessageId: "client-user",
        status: "streaming",
        items: [],
      },
    ];
    const accepted = appendAcceptedRuntimeConversationUser(
      turns,
      {
        id: "client-user",
        role: "user",
        content: "Queued prompt",
        status: "done",
        createdAt: "",
      },
      "started",
      new Set(),
    );
    expect(accepted).toHaveLength(1);
    expect(accepted[0].items).toMatchObject([
      {
        type: "user_message",
        message: {
          id: "client-user",
          turnId: "started",
          content: "Queued prompt",
        },
      },
    ]);
  });

  it("recognizes a late send acknowledgement through the explicit native user alias", () => {
    const page = projectRuntimePaneTranscript({
      runtime: "codex",
      workspacePath: "/repo",
      messages: [],
      turns: [
        {
          id: "completed",
          status: "completed",
          items: [
            {
              id: "native-user",
              type: "user_message",
              position: 10,
              message: {
                id: "native-user",
                clientUserMessageId: "client-user",
                role: "user",
                content: "Continue",
              },
            },
            {
              id: "answer",
              type: "assistant_text",
              position: 11,
              content: "Finished",
            },
          ],
        },
      ],
    });
    const accepted = appendAcceptedRuntimeConversationUser(
      page.turns,
      {
        id: "client-user",
        role: "user",
        status: "done",
        content: "Continue",
        createdAt: "",
      },
      null,
      new Set(),
    );
    expect(accepted).toHaveLength(1);
    expect(accepted[0].items.map((item) => item.id)).toEqual([
      "native-user",
      "answer",
    ]);
  });
  it("projects a newly streaming reply after its persisted user before any assistant identity is shared", () => {
    const page = projectRuntimePaneTranscript({
      runtime: "codex",
      workspacePath: "/repo",
      messages: [],
      running: true,
      turns: [
        {
          id: "current",
          status: "inProgress",
          position: 10,
          items: [
            {
              id: "native-user",
              type: "user_message",
              position: 11,
              message: { id: "native-user", role: "user", content: "Prompt" },
            },
          ],
        },
      ],
      runtimeTurns: [
        {
          id: "current",
          status: "streaming",
          items: [
            { id: "reply", type: "assistant_text", content: "Partial answer" },
          ],
        },
      ],
    });
    expect(page.turns[0].items.map((item) => item.id)).toEqual([
      "native-user",
      "reply",
    ]);
    expect(
      page.messages.map((message) => [
        message.role,
        message.content,
        message.status,
      ]),
    ).toEqual([
      ["user", "Prompt", "done"],
      ["assistant", "Partial answer", "streaming"],
    ]);
  });
  it("preserves a presentation-only legacy preview with an empty native page", () => {
    const page = projectRuntimePaneTranscript({
      runtime: "codex",
      workspacePath: "/repo",
      turns: [],
      runtimeTurns: [],
      messages: [
        { id: "legacy-preview", role: "user", content: "Original prompt" },
      ],
    });
    expect(page.messages.map((message) => message.content)).toEqual([
      "Original prompt",
    ]);
    expect(page.turns).toHaveLength(1);
    expect(page.turns[0]).toMatchObject({ id: null, status: "pending" });
    expect(page.turns[0].items[0]).toMatchObject({
      type: "user_message",
      message: { content: "Original prompt" },
    });
  });
  it("cannot complete a running member from its user-only preview before native binding", () => {
    const message = {
      id: "member-request",
      role: "user" as const,
      content: "Assigned work",
    };
    const preview = projectRuntimePaneTranscript({
      runtime: "codex",
      workspacePath: "/repo",
      running: true,
      turns: [],
      runtimeTurns: [],
      messages: [message],
    });
    const native = projectRuntimePaneTranscript({
      runtime: "codex",
      workspacePath: "/repo",
      running: true,
      messages: [message],
      turns: [
        {
          id: "member-turn",
          status: "streaming",
          items: [
            {
              id: message.id,
              type: "user_message",
              message,
            },
          ],
        },
      ],
    });
    const merged = mergeRuntimeConversationTurns(preview.turns, native.turns);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ id: "member-turn", status: "streaming" });
    expect(preview.turns[0]).toMatchObject({ id: null, status: "pending" });
  });
  it("preserves a legacy display projection when the remote schema returns no runtime overlay", () => {
    const page = projectRuntimePaneTranscript({
      runtime: "claude_code",
      workspacePath: "/repo",
      runtimeTurns: null,
      turns: [],
      messages: [
        { id: "legacy", role: "assistant", content: "Legacy display" },
      ],
    });
    expect(page.messages[0].content).toBe("Legacy display");
  });
  it("keeps pending runtime blocks omitted by durable history and only deletes explicit superseded turns", () => {
    const command: RuntimeConversationItem = {
      id: "background",
      type: "block",
      block: {
        id: "background",
        type: "tool",
        subtaskId: "turn",
        toolName: "exec_command",
        createdAt: 1,
        status: "streaming",
        renderPayload: { kind: "command_execution", status: "inProgress" },
      },
    };
    const snapshot = { ...turn([item("final", 20)]), status: "done" as const };
    const local = { ...snapshot, items: [command, item("final", 20)] };
    expect(
      ids(hydrateRuntimeConversationTurns([local], [snapshot], [])),
    ).toEqual(["background", "final"]);
    expect(
      hydrateRuntimeConversationTurns([local], [], [], true, ["turn"]),
    ).toEqual([]);
  });

  it("joins the native user identity to its explicit client alias without duplicating the prompt", () => {
    const message = {
      id: "client-user",
      role: "user" as const,
      content: "Prompt",
      status: "done" as const,
      createdAt: "",
    };
    const local: RuntimeConversationItem = {
      id: "client-user",
      type: "user_message",
      message,
    };
    const native: RuntimeConversationItem = {
      id: "native-user",
      type: "user_message",
      message,
      position: 1,
    };
    expect(
      ids(mergeRuntimeConversationTurns([turn([local])], [turn([native])])),
    ).toEqual(["native-user"]);
  });
  it("keeps unpersisted runtime items beside their observed native boundary across 500-item pages", () => {
    const provisional = Array.from({ length: 520 }, (_, index) => ({
      ...item(`item-${index}`, index),
      position: undefined,
    }));
    const snapshot = Array.from({ length: 500 }, (_, index) =>
      item(`item-${index + 20}`, index + 20),
    );
    const tail = { ...item("unfinished", 520), position: undefined };
    expect(
      ids(
        mergeRuntimeConversationTurns(
          [turn([...provisional, tail])],
          [turn(snapshot)],
        ),
      ),
    ).toEqual([...provisional.map((item) => item.id), "unfinished"]);
  });
  it("does not append a tool delta twice when native history already persisted it", () => {
    const tool = (output: string): RuntimeConversationTurn =>
      turn([
        {
          id: "command",
          position: 10,
          type: "block",
          block: {
            id: "command",
            subtaskId: "turn",
            type: "tool",
            toolName: "exec_command",
            status: "streaming",
            createdAt: 1,
            toolOutput: output,
            renderPayload: { kind: "command_execution", status: "inProgress" },
          },
        },
      ]);
    const result = hydrateRuntimeConversationTurns(
      [tool("first\n")],
      [tool("first\nsecond\n")],
      [
        {
          type: "block_updated",
          subtaskId: "turn",
          blockId: "command",
          updates: { toolOutputDelta: "second\n" },
        },
      ],
    );
    const item = result[0].items[0];
    expect(
      item.type === "block" &&
        item.block.type === "tool" &&
        item.block.toolOutput,
    ).toBe("first\nsecond\n");
  });
  it("repairs the recorded old-message insertion even when every item already exists", () => {
    const older = item("older-recovery", 3313);
    const recent = [
      item("ci-65", 4901),
      item("ci-70", 4923),
      item("ci-73", 4945),
    ];
    const latest = item("ci-75", 4982);
    const local = turn([...recent, older, latest]);
    expect(
      ids(
        mergeRuntimeConversationTurns(
          [local],
          [turn([older, ...recent, latest])],
        ),
      ),
    ).toEqual(["older-recovery", "ci-65", "ci-70", "ci-73", "ci-75"]);
  });

  it("converges for overlapping pages, duplicate reads and every arrival permutation", () => {
    const pages = [
      turn([item("a", 10), item("b", 20)]),
      turn([item("b", 20), item("c", 30)]),
      turn([item("d", 40)]),
    ];
    for (const order of [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ]) {
      let turns: RuntimeConversationTurn[] = [];
      for (const index of [...order, ...order])
        turns = mergeRuntimeConversationTurns(turns, [pages[index]]);
      expect(ids(turns)).toEqual(["a", "b", "c", "d"]);
    }
  });

  it("keeps distinct native identities when their content and timestamps match", () => {
    expect(
      ids(
        mergeRuntimeConversationTurns(
          [turn([item("a", 1)])],
          [turn([item("b", 2)])],
        ),
      ),
    ).toEqual(["a", "b"]);
  });

  it("replays newer live text after committing an older native snapshot", () => {
    const snapshot = turn([{ ...item("text", 10), content: "Old" }]);
    const turns = hydrateRuntimeConversationTurns(
      [],
      [snapshot],
      [
        {
          type: "assistant_chunk",
          subtaskId: "turn",
          itemId: "text",
          content: "New output",
          contentMode: "snapshot",
        },
      ],
    );
    expect(turns[0].items[0]).toMatchObject({
      id: "text",
      position: 10,
      content: "New output",
    });
  });

  it("retains a tool position across live updates and preserves confirmed history around it", () => {
    const tool: RuntimeConversationItem = {
      id: "tool",
      position: 20,
      type: "block",
      block: {
        id: "tool",
        subtaskId: "turn",
        type: "tool",
        toolName: "exec_command",
        status: "streaming",
        createdAt: 1,
      },
    };
    const turns = reduceRuntimeConversationTurns(
      [turn([item("before", 10), tool, item("after", 30)])],
      {
        type: "block_created",
        subtaskId: "turn",
        block: { ...tool.block, status: "done" },
      },
    );
    expect(turns[0].items.find((item) => item.id === "tool")?.position).toBe(
      20,
    );
    expect(ids(turns)).toEqual(["before", "tool", "after"]);
  });

  it("does not evict loaded native history when the next live item arrives", () => {
    const history: RuntimeConversationItem[] = Array.from(
      { length: 510 },
      (_, index) => ({
        id: `history-${index}`,
        position: index,
        type: "block",
        block: {
          id: `history-${index}`,
          subtaskId: "turn",
          type: "text",
          content: `Progress ${index}`,
          status: "done",
          createdAt: 1,
        },
      }),
    );
    const turns = reduceRuntimeConversationTurns([turn(history)], {
      type: "block_created",
      subtaskId: "turn",
      block: {
        id: "live",
        subtaskId: "turn",
        type: "text",
        content: "Newest",
        status: "streaming",
        createdAt: 2,
      },
    });
    expect(turns[0].items).toHaveLength(511);
    expect(turns[0].items[0].id).toBe("history-0");
    expect(turns[0].contentTruncated).not.toBe(true);
  });
});
