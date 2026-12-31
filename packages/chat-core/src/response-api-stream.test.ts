import { describe, expect, it, vi } from "vitest";
import {
  createResponseApiStreamState,
  emitResponseApiEvent,
} from "./response-api-stream";
import { createRuntimeTaskStreamHandlers } from "./runtime-stream-handlers";
import { reduceRuntimeConversationTurns } from "./runtime-turns";
import { projectRuntimeConversationTurns } from "./runtime-turn-projection";
import type { RuntimeConversationTurn } from "./runtime-conversation";

describe("native connector authorization", () => {
  it.each(["response.completed", "response.failed"])(
    "keeps the typed request on the matching terminal turn for %s without assistant markup",
    (event) => {
      const address = { deviceId: "local", taskId: "chat" };
      const state = createResponseApiStreamState();
      let turns: RuntimeConversationTurn[] = [];
      const handlers = createRuntimeTaskStreamHandlers(address, {
        onMessageAction(action) {
          turns = reduceRuntimeConversationTurns(turns, action);
        },
      });
      const identity = { ...address, subtaskId: "turn" };
      const connectorAuth = {
        code: "connector_auth_required",
        marketplaceId: "wegent",
        pluginKey: "gitlab-intra",
        connectorSlug: "gitlab-intra",
        ...(event === "response.failed" ? { sdkRejection: "a".repeat(43) } : {}),
        alternatives: [{
          code: "connector_auth_required", pluginKey: "mail", connectorSlug: "mail",
          marketplaceId: "wegent", sdkRejection: "b".repeat(43),
        }],
      };
      emitResponseApiEvent(
        handlers,
        "response.created",
        { ...identity, data: {} },
        state,
      );
      emitResponseApiEvent(
        handlers,
        event,
        {
          ...identity,
          data: {
            ...(event === "response.failed" && { error: { message: "Access failed" } }),
            connectorAuth: { ...connectorAuth, extra: "discard" },
          },
        },
        state,
      );
      expect(projectRuntimeConversationTurns(turns).at(-1)).toMatchObject({
        subtaskId: "turn",
        connectorAuth,
      });
      expect(turns.at(-1)?.connectorAuth).toEqual(connectorAuth);
    },
  );
});

describe("native text item offsets", () => {
  it("does not read stream data for a lifecycle-only subscriber", () => {
    const read = vi.fn();
    const payload = {
      get data() {
        return read();
      },
    };
    const state = createResponseApiStreamState();
    const handlers = { onChatDone: vi.fn() };

    emitResponseApiEvent(
      handlers,
      "response.output_text.delta",
      payload,
      state,
    );
    emitResponseApiEvent(
      handlers,
      "response.reasoning_summary_text.delta",
      payload,
      state,
    );

    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    [{ offset: 34, block_offset: 0 }, 0],
    [{ offset: 290, block_offset: 256 }, 256],
    [{ offset: 12 }, 12],
  ])("decodes %j as item offset %i", (offsets, expected) => {
    const onChatChunk = vi.fn();
    emitResponseApiEvent(
      { onChatChunk },
      "response.output_text.delta",
      {
        task_id: "1",
        subtask_id: "2",
        data: { item_id: "segment-2", delta: "text", ...offsets },
      },
      createResponseApiStreamState(),
    );
    expect(onChatChunk).toHaveBeenCalledWith(
      expect.objectContaining({
        itemId: "segment-2",
        content: "text",
        offset: expected,
      }),
    );
  });
});

describe("positioned process text", () => {
  it("forwards native tool argument deltas without requiring a parsed input snapshot", () => {
    const onBlockUpdated = vi.fn();
    emitResponseApiEvent(
      { onBlockUpdated },
      "response.function_call_arguments.delta",
      {
        data: { item_id: "tool-1", delta: "{\"command\":" },
      },
      createResponseApiStreamState(),
    );

    expect(onBlockUpdated).toHaveBeenCalledWith(
      expect.objectContaining({
        blockId: "tool-1",
        toolInputDelta: "{\"command\":",
        status: "generating_arguments",
      }),
    );
  });

  it("delivers a block attached to an update without decoding unused changes", () => {
    const read = vi.fn();
    const onBlockCreated = vi.fn();
    const block = {
      id: "question",
      type: "tool",
      tool_name: "request_user_input",
    };
    emitResponseApiEvent(
      { onBlockCreated },
      "response.block.updated",
      {
        data: {
          block,
          get updates() {
            return read();
          },
        },
      },
      createResponseApiStreamState(),
    );

    expect(onBlockCreated).toHaveBeenCalledWith(
      expect.objectContaining({ block }),
    );
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    [{ tool_name: "shell" }, true],
    [{ tool_name: "shell", toolName: "CONTEXT-Compaction" }, false],
  ] as const)("preserves special handling while combining native tool updates %j", (tool, combined) => {
    const onBlockCreated = vi.fn();
    const onBlockUpdated = vi.fn();
    const block = { id: "tool-1", type: "tool", ...tool };
    emitResponseApiEvent(
      { acceptsToolSnapshotUpdates: true, onBlockCreated, onBlockUpdated },
      "response.block.updated",
      {
        task_id: "1",
        subtask_id: "2",
        data: { block_id: block.id, block, updates: { status: "done" } },
      },
      createResponseApiStreamState(),
    );
    const update = expect.objectContaining({ blockId: block.id, status: "done" });
    if (combined) {
      expect(onBlockCreated).not.toHaveBeenCalled();
      expect(onBlockUpdated).toHaveBeenCalledWith(update, block);
    } else {
      expect(onBlockCreated).toHaveBeenCalledWith(expect.objectContaining({ block }));
      expect(onBlockUpdated).toHaveBeenCalledWith(update);
    }
  });

  it("preserves code-point positions from the native block protocol", () => {
    const onBlockUpdated = vi.fn();
    emitResponseApiEvent(
      { onBlockUpdated },
      "response.block.updated",
      {
        task_id: "1",
        subtask_id: "2",
        data: {
          block_id: "commentary",
          updates: { content_delta: "🙂结尾", content_offset: 7 },
        },
      },
      createResponseApiStreamState(),
    );
    expect(onBlockUpdated).toHaveBeenCalledWith(
      expect.objectContaining({
        blockId: "commentary",
        contentDelta: "🙂结尾",
        contentOffset: 7,
      }),
    );
  });
});

describe("token usage identity", () => {
  it("does not add reasoning details to provider output tokens", () => {
    const onChatChunk = vi.fn();
    emitResponseApiEvent(
      { onChatChunk },
      "thread/tokenUsage/updated",
      {
        taskId: "task-1",
        deviceId: "device-1",
        data: {
          turnId: "turn-1",
          tokenUsage: {
            total: {
              inputTokens: 100,
              cachedInputTokens: 80,
              outputTokens: 20,
              reasoningOutputTokens: 10,
            },
            last: {
              inputTokens: 100,
              cachedInputTokens: 80,
              outputTokens: 20,
              reasoningOutputTokens: 10,
            },
            modelContextWindow: 100_000,
          },
        },
      },
      createResponseApiStreamState(),
    );

    expect(onChatChunk).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({
          contextUsage: expect.objectContaining({
            total: expect.objectContaining({ totalTokens: 120 }),
            last: expect.objectContaining({ totalTokens: 120 }),
          }),
        }),
      }),
    );
  });

  it("forwards a native turn id with a usage-only chunk", () => {
    const onChatChunk = vi.fn();
    emitResponseApiEvent(
      { onChatChunk },
      "thread/tokenUsage/updated",
      {
        taskId: "task-1",
        deviceId: "device-1",
        data: {
          turnId: "turn-1",
          tokenUsage: {
            total: {
              totalTokens: 120,
              inputTokens: 100,
              cachedInputTokens: 80,
              outputTokens: 20,
              reasoningOutputTokens: 0,
            },
            last: {
              totalTokens: 120,
              inputTokens: 100,
              cachedInputTokens: 80,
              outputTokens: 20,
              reasoningOutputTokens: 0,
            },
            modelContextWindow: 100_000,
          },
        },
      },
      createResponseApiStreamState(),
    );

    expect(onChatChunk).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-1",
        deviceId: "device-1",
        turnId: "turn-1",
        content: "",
        result: expect.objectContaining({
          contextUsage: expect.objectContaining({ modelContextWindow: 100_000 }),
        }),
      }),
    );
  });

  it("forwards snake_case usage fields and nested response usage", () => {
    const breakdown = {
      total_tokens: 120,
      input_tokens: 100,
      cached_input_tokens: 80,
      output_tokens: 20,
      reasoning_output_tokens: 0,
    };

    for (const payload of [
      {
        taskId: "task-1",
        deviceId: "device-1",
        data: {
          subtask_id: "2",
          turn_id: "turn-1",
          token_usage: {
            total: breakdown,
            last: breakdown,
            model_context_window: 100_000,
          },
        },
      },
      {
        taskId: "task-1",
        deviceId: "device-1",
        data: {
          subtask_id: "2",
          turn_id: "turn-1",
          response: {
            token_usage: {
              total: breakdown,
              last: breakdown,
              model_context_window: 100_000,
            },
          },
        },
      },
    ]) {
      const onChatChunk = vi.fn();
      emitResponseApiEvent(
        { onChatChunk },
        "thread/tokenUsage/updated",
        payload,
        createResponseApiStreamState(),
      );

      expect(onChatChunk).toHaveBeenCalledTimes(1);
      expect(onChatChunk).toHaveBeenCalledWith(
        expect.objectContaining({
          subtaskId: "2",
          turnId: "turn-1",
          result: expect.objectContaining({
            contextUsage: expect.objectContaining({
              modelContextWindow: 100_000,
            }),
          }),
        }),
      );
    }
  });
});
