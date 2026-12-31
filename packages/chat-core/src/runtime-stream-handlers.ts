import { parseChatError, type ChatErrorType } from "./chat-error";
import {
  isStandaloneCompletedContextCompaction,
  isRuntimeTaskStreamPayload,
  runtimeStreamTaskSubtaskIdentity,
  warnAndDropRuntimeStreamEvent,
  warnAndDropMismatchedRuntimeTerminalEvent,
  logAcceptedRuntimeTerminalEvent,
  warnAndDropEmptyRuntimeChunk,
  isCancelledRuntimeError,
  normalizeChatBlock,
  getResultBlocks,
  fileChangesFromBlocks,
  rememberStreamedFileChanges,
  getReasoningChunk,
  type RuntimeStreamDiagnostics,
  debugRuntimeStreamEvent,
} from "./runtime-stream-helpers";
export {
  findFileChangesBySubtaskId,
  runtimeAddressDebug,
  runtimeTranscriptDebug,
} from "./runtime-stream-helpers";
export {
  runtimeMessagesToWorkbenchMessages,
  runtimeTranscriptTurnsToConversationTurns,
} from "./runtime-transcript";
import { isRecord } from "./runtime-transcript-blocks";
import type {
  ChatStreamHandlers,
  RuntimeTaskHandoffEventPayload,
  RuntimeTransportReplacedPayload,
  RuntimeWorkChangedPayload,
} from "./runtime-stream-types";

import type {
  Attachment,
  RuntimeContextUsage,
  RuntimeTaskAddress,
  TurnFileChangesSummary,
} from "./runtime";
import type {
  RuntimeGoalEventPayload,
  RuntimeTurnUpdatedPayload,
  RuntimePlanEventPayload,
  RuntimeTaskTitleUpdatedPayload,
  RuntimeGuidanceAppliedPayload,
  RuntimeSubagentActivityPayload,
  RuntimeSupervisorEventPayload,
} from "./runtime-stream-types";

import type {
  MessageSource,
  ProcessingBlock,
  RuntimeConversationTurn,
} from "./runtime-conversation";
import { findHistoryTurn } from "./runtime-history-index";
import { isRuntimeReplySettled } from "./runtime-turn-merge";
import { RUNTIME_RECONNECTING_TOOL_NAME } from "./runtime-turn-helpers";

import {
  mergeTurnFileChanges,
  normalizeTurnFileChanges,
} from "./turn-file-changes";
import {
  normalizeWorkbenchBlockStatus,
  type WorkbenchMessageAction,
} from "./workbench-message-reducer";

function connectorAuthRequest(
  value: unknown,
): import("./api-types").ConnectorAuthRequest | undefined {
  const primary = connectorAuthTarget(value);
  if (!primary) return;
  const { alternatives } = value as Record<string, unknown>;
  if (!Array.isArray(alternatives)) return primary;
  // The broker retains at most eight commands. Never walk nested records.
  const targets = alternatives.slice(0, 7).map(connectorAuthTarget).filter(
    (target) => target !== undefined,
  );
  return targets.length ? { ...primary, alternatives: targets } : primary;
}

function connectorAuthTarget(
  value: unknown,
): import("./api-types").ConnectorAuthTarget | undefined {
  if (!value || typeof value !== "object") return;
  const { code, pluginKey, connectorSlug, marketplaceId, sdkRejection } =
    value as Record<string, unknown>;
  if (
    code === "connector_auth_required" &&
    typeof pluginKey === "string" &&
    typeof connectorSlug === "string" &&
    typeof marketplaceId === "string" &&
    (sdkRejection === undefined ||
      (typeof sdkRejection === "string" && /^[\w-]{43}$/.test(sdkRejection)))
  ) {
    return {
      code,
      pluginKey,
      connectorSlug,
      marketplaceId,
      ...(sdkRejection !== undefined && { sdkRejection }),
    };
  }
}

export const MAX_RUNTIME_TASK_STREAM_HANDLERS = 50;
export const MAX_RUNTIME_SETTLED_ASSISTANT_TURN_IDS = 256;
const MAX_TRACKED_STREAM_BLOCKS = 64;

/** Track block identities by own subtask until the block or turn finishes. */
function createSubtaskBlockSet() {
  const blocksBySubtask = new Map<string, Set<string>>();
  return {
    add(subtaskId: string, blockId: string): void {
      let blocks = blocksBySubtask.get(subtaskId);
      if (!blocks) {
        blocks = new Set<string>();
        blocksBySubtask.set(subtaskId, blocks);
      }
      blocks.add(blockId);
    },
    delete(subtaskId: string, blockId: string): void {
      const blocks = blocksBySubtask.get(subtaskId);
      if (!blocks) return;
      blocks.delete(blockId);
      if (blocks.size === 0) blocksBySubtask.delete(subtaskId);
    },
    has(subtaskId: string, blockId: string): boolean {
      return blocksBySubtask.get(subtaskId)?.has(blockId) ?? false;
    },
    clear(subtaskId: string): void {
      blocksBySubtask.delete(subtaskId);
    },
  };
}

export type RuntimePaneMessageAction = WorkbenchMessageAction<
  Attachment,
  TurnFileChangesSummary
>;

export interface RuntimeTaskStreamHandlers {
  getTurns?: () => RuntimeConversationTurn[] | undefined;
  onRuntimeWorkChanged?: (payload: RuntimeWorkChangedPayload) => void;
  onMessageAction: (action: RuntimePaneMessageAction) => void;
  onAssistantStart?: (turnId: string) => void;
  onAssistantFirstToken?: (turnId: string) => void;
  onAssistantOutputDelta?: (
    turnId: string,
    output: {
      text: string;
      reasoning: string;
      contentMode?: "append" | "delta" | "snapshot";
    },
  ) => void;
  onAssistantOutputObserved?: (turnId: string) => void;
  onAssistantResponseSize?: (turnId: string, responseSizeBytes: number) => void;
  onAssistantSettled?: (
    turnId: string,
    outcome: "succeeded" | "failed" | "cancelled",
    errorType?: ChatErrorType,
  ) => void;
  onAssistantRecovered?: (turnId: string) => void;
  onContextUsageUpdated?: (usage: RuntimeContextUsage) => void;
  onAssistantUsageUpdated?: (
    turnId: string,
    usage: RuntimeContextUsage,
  ) => void;
  onAssistantGenerationStarted?: (turnId: string) => void;
  onAssistantToolSettled?: (turnId: string) => void;
  onSubagentActivity?: (payload: RuntimeSubagentActivityPayload) => void;
  onRuntimeTaskTitleUpdated?: (payload: RuntimeTaskTitleUpdatedPayload) => void;
  onRuntimeGoalUpdated?: (payload: RuntimeGoalEventPayload) => void;
  onRuntimeGoalCleared?: (payload: RuntimeGoalEventPayload) => void;
  onRuntimeSupervisorUpdated?: (payload: RuntimeSupervisorEventPayload) => void;
  onRuntimeTaskHandoff?: (payload: RuntimeTaskHandoffEventPayload) => void;
  onRuntimeTurnUpdated?: (payload: RuntimeTurnUpdatedPayload) => void;
  onRuntimePlanUpdated?: (payload: RuntimePlanEventPayload) => void;
  onGuidanceApplied?: (payload: RuntimeGuidanceAppliedPayload) => void;
  onRuntimeTransportReplaced?: (
    payload: RuntimeTransportReplacedPayload,
  ) => void;
}

export interface RuntimeConversationStreamHandlers {
  getTurns?: (address: RuntimeTaskAddress) => RuntimeConversationTurn[];
  onMessageAction: (
    address: RuntimeTaskAddress,
    action: RuntimePaneMessageAction,
  ) => void;
  onAssistantStart?: (address: RuntimeTaskAddress, turnId: string) => void;
  onAssistantFirstToken?: (address: RuntimeTaskAddress, turnId: string) => void;
  onAssistantOutputDelta?: (
    address: RuntimeTaskAddress,
    turnId: string,
    output: {
      text: string;
      reasoning: string;
      contentMode?: "append" | "delta" | "snapshot";
    },
  ) => void;
  onAssistantOutputObserved?: (
    address: RuntimeTaskAddress,
    turnId: string,
  ) => void;
  onAssistantResponseSize?: (
    address: RuntimeTaskAddress,
    turnId: string,
    responseSizeBytes: number,
  ) => void;
  onAssistantSettled?: (
    address: RuntimeTaskAddress,
    turnId: string,
    outcome: "succeeded" | "failed" | "cancelled",
    errorType?: ChatErrorType,
  ) => void;
  onAssistantRecovered?: (address: RuntimeTaskAddress, turnId: string) => void;
  onContextUsageUpdated?: (
    address: RuntimeTaskAddress,
    usage: RuntimeContextUsage,
  ) => void;
  onAssistantUsageUpdated?: (
    address: RuntimeTaskAddress,
    turnId: string,
    usage: RuntimeContextUsage,
  ) => void;
  onAssistantGenerationStarted?: (
    address: RuntimeTaskAddress,
    turnId: string,
  ) => void;
  onAssistantToolSettled?: (
    address: RuntimeTaskAddress,
    turnId: string,
  ) => void;
  onSubagentActivity?: (
    address: RuntimeTaskAddress,
    payload: RuntimeSubagentActivityPayload,
  ) => void;
  onRuntimeTaskTitleUpdated?: (
    address: RuntimeTaskAddress,
    payload: RuntimeTaskTitleUpdatedPayload,
  ) => void;
  onRuntimeGoalUpdated?: (
    address: RuntimeTaskAddress,
    payload: RuntimeGoalEventPayload,
  ) => void;
  onRuntimeGoalCleared?: (
    address: RuntimeTaskAddress,
    payload: RuntimeGoalEventPayload,
  ) => void;
  onRuntimeSupervisorUpdated?: (
    address: RuntimeTaskAddress,
    payload: RuntimeSupervisorEventPayload,
  ) => void;
  onRuntimeTaskHandoff?: (
    address: RuntimeTaskAddress,
    payload: RuntimeTaskHandoffEventPayload,
  ) => void;
  onRuntimeTurnUpdated?: (
    address: RuntimeTaskAddress,
    payload: RuntimeTurnUpdatedPayload,
  ) => void;
  onRuntimePlanUpdated?: (
    address: RuntimeTaskAddress,
    payload: RuntimePlanEventPayload,
  ) => void;
  onGuidanceApplied?: (
    address: RuntimeTaskAddress,
    payload: RuntimeGuidanceAppliedPayload,
  ) => void;
  onRuntimeTransportReplaced?: (
    payload: RuntimeTransportReplacedPayload,
  ) => void;
}

export function createRuntimeConversationStreamHandlers(
  handlers: RuntimeConversationStreamHandlers,
  diagnostics?: RuntimeStreamDiagnostics,
): ChatStreamHandlers {
  type TaskEntry = {
    address: RuntimeTaskAddress;
    handlers: ChatStreamHandlers;
  };
  const taskHandlers = new Map<string, TaskEntry>();
  // Only inactive tasks participate in eviction. A stream can have more
  // active tasks than the cache limit without scanning them on each delta.
  const settled = new Set<string>();
  let recent: TaskEntry | undefined;

  const evictSettledTaskHandlers = () => {
    while (settled.size && taskHandlers.size > MAX_RUNTIME_TASK_STREAM_HANDLERS) {
      const key = settled.values().next().value;
      if (key === undefined) return;
      if (taskHandlers.get(key) === recent) recent = undefined;
      settled.delete(key);
      taskHandlers.delete(key);
    }
  };

  const resolve = (payload: { deviceId?: string; taskId?: string }) => {
    if (!payload.deviceId || !payload.taskId) {
      console.warn("[Wework] Dropped runtime event without task address", {
        deviceId: payload.deviceId ?? null,
        taskId: payload.taskId ?? null,
      });
      return null;
    }
    if (
      recent?.address.deviceId === payload.deviceId &&
      recent.address.taskId === payload.taskId
    ) return recent;

    const { deviceId, taskId } = payload;
    const key = `${deviceId.length}:${deviceId}${taskId}`;
    const existing = taskHandlers.get(key);
    if (existing) {
      if (settled.delete(key)) settled.add(key);
      recent = existing;
      return existing;
    }

    const address = { deviceId, taskId };
    const activeTurnIds = new Set<string>();
    const finishTurn = (turnId: string) => {
      if (activeTurnIds.delete(turnId) && !activeTurnIds.size) settled.add(key);
    };
    const streamHandlers = createRuntimeTaskStreamHandlers(
      address,
      {
        getTurns: () => handlers.getTurns?.(address),
        onMessageAction: (action) => handlers.onMessageAction(address, action),
        onAssistantStart: (turnId) => {
          settled.delete(key);
          activeTurnIds.add(turnId);
          handlers.onAssistantStart?.(address, turnId);
        },
        onAssistantFirstToken: (turnId) =>
          handlers.onAssistantFirstToken?.(address, turnId),
        onAssistantOutputDelta: (turnId, output) =>
          handlers.onAssistantOutputDelta?.(address, turnId, output),
        onAssistantOutputObserved: (turnId) =>
          handlers.onAssistantOutputObserved?.(address, turnId),
        onAssistantResponseSize: (turnId, responseSizeBytes) =>
          handlers.onAssistantResponseSize?.(
            address,
            turnId,
            responseSizeBytes,
          ),
        onAssistantSettled: (turnId, ...settlement) => {
          finishTurn(turnId);
          handlers.onAssistantSettled?.(address, turnId, ...settlement);
        },
        onAssistantRecovered: (turnId) => {
          finishTurn(turnId);
          handlers.onAssistantRecovered?.(address, turnId);
        },
        onContextUsageUpdated: (usage) =>
          handlers.onContextUsageUpdated?.(address, usage),
        onAssistantUsageUpdated: (turnId, usage) =>
          handlers.onAssistantUsageUpdated?.(address, turnId, usage),
        onAssistantGenerationStarted: (turnId) =>
          handlers.onAssistantGenerationStarted?.(address, turnId),
        onAssistantToolSettled: (turnId) =>
          handlers.onAssistantToolSettled?.(address, turnId),
        onSubagentActivity: (payload) =>
          handlers.onSubagentActivity?.(address, payload),
        onRuntimeTaskTitleUpdated: (payload) =>
          handlers.onRuntimeTaskTitleUpdated?.(address, payload),
        onRuntimeGoalUpdated: (payload) =>
          handlers.onRuntimeGoalUpdated?.(address, payload),
        onRuntimeGoalCleared: (payload) =>
          handlers.onRuntimeGoalCleared?.(address, payload),
        onRuntimeSupervisorUpdated: (payload) =>
          handlers.onRuntimeSupervisorUpdated?.(address, payload),
        onRuntimeTaskHandoff: (payload) =>
          handlers.onRuntimeTaskHandoff?.(address, payload),
        onRuntimeTurnUpdated: (payload) =>
          handlers.onRuntimeTurnUpdated?.(address, payload),
        onRuntimePlanUpdated: (payload) =>
          handlers.onRuntimePlanUpdated?.(address, payload),
        onGuidanceApplied: (payload) =>
          handlers.onGuidanceApplied?.(address, payload),
      },
      diagnostics,
    );
    const created = { address, handlers: streamHandlers };
    taskHandlers.set(key, created);
    settled.add(key);
    recent = created;
    return created;
  };

  let dispatchDepth = 0;
  const forward = (
    payload: { deviceId?: string; taskId?: string },
    dispatch: (streamHandlers: ChatStreamHandlers) => void,
  ) => {
    const entry = resolve(payload);
    if (!entry) return;
    // A prompt callback can dispatch another task before this turn becomes active.
    dispatchDepth++;
    try {
      dispatch(entry.handlers);
    } finally {
      dispatchDepth--;
      if (!dispatchDepth) evictSettledTaskHandlers();
    }
  };

  return {
    onChatStart: (payload) =>
      forward(payload, (entry) => entry.onChatStart?.(payload)),
    onChatChunk: (payload) =>
      forward(payload, (entry) => entry.onChatChunk?.(payload)),
    onChatDone: (payload) =>
      forward(payload, (entry) => entry.onChatDone?.(payload)),
    onChatError: (payload) =>
      forward(payload, (entry) => entry.onChatError?.(payload)),
    onChatRecovered: (payload) =>
      forward(payload, (entry) => entry.onChatRecovered?.(payload)),
    onBlockCreated: (payload) =>
      forward(payload, (entry) => entry.onBlockCreated?.(payload)),
    acceptsToolSnapshotUpdates: true,
    onBlockUpdated: (payload, snapshot) =>
      forward(payload, (entry) => entry.onBlockUpdated?.(payload, snapshot)),
    onSubagentActivity: (payload) =>
      forward(payload, (entry) => entry.onSubagentActivity?.(payload)),
    onRuntimeTaskTitleUpdated: (payload) =>
      forward(payload, (entry) => entry.onRuntimeTaskTitleUpdated?.(payload)),
    onRuntimeGoalUpdated: (payload) =>
      forward(payload, (entry) => entry.onRuntimeGoalUpdated?.(payload)),
    onRuntimeGoalCleared: (payload) =>
      forward(payload, (entry) => entry.onRuntimeGoalCleared?.(payload)),
    onRuntimeSupervisorUpdated: (payload) =>
      forward(payload, (entry) => entry.onRuntimeSupervisorUpdated?.(payload)),
    onRuntimeTaskHandoff: (payload) =>
      forward(payload, (entry) => entry.onRuntimeTaskHandoff?.(payload)),
    onRuntimeTurnUpdated: (payload) =>
      forward(payload, (entry) => entry.onRuntimeTurnUpdated?.(payload)),
    onRuntimePlanUpdated: (payload) =>
      forward(payload, (entry) => entry.onRuntimePlanUpdated?.(payload)),
    onGuidanceApplied: (payload) =>
      forward(payload, (entry) => entry.onGuidanceApplied?.(payload)),
    onRuntimeTransportReplaced: (payload) =>
      handlers.onRuntimeTransportReplaced?.(payload),
  };
}

export function hasSettledRuntimeReply(
  turns: RuntimeConversationTurn[] | undefined,
  turnId: string,
): boolean {
  const turn = turns?.[findHistoryTurn(turns, turnId)];
  return turn !== undefined && isRuntimeReplySettled(turn);
}

export function createRuntimeTaskStreamHandlers(
  address: RuntimeTaskAddress,
  handlers: RuntimeTaskStreamHandlers,
  diagnostics?: RuntimeStreamDiagnostics,
): ChatStreamHandlers {
  const streamedFileChanges = new Map<
    string,
    Map<string, TurnFileChangesSummary>
  >();
  const firstTokenSent = new Set<string>();
  const unsettledAssistantTurnIds = new Set<string>();
  const settledAssistantTurnIds = new Set<string>();
  const blockKinds = new Map<string, "thinking" | "text" | "tool">();
  const settledToolBlocks = new Set<string>();
  // Blocks whose output must not contribute to model-call timing: nested
  // subagent output and synthetic runtime retry status blocks.
  const excludedBlocks = createSubtaskBlockSet();
  const observedToolBlocks = createSubtaskBlockSet();
  const toolInputBlocks = createSubtaskBlockSet();
  const startedTurnIds = new Set<string>();
  const startAssistantTurn = (turnId: string) => {
    if (startedTurnIds.has(turnId)) return;
    startedTurnIds.add(turnId);
    while (startedTurnIds.size > MAX_RUNTIME_SETTLED_ASSISTANT_TURN_IDS) {
      const oldest = startedTurnIds.values().next().value;
      if (oldest === undefined) break;
      startedTurnIds.delete(oldest);
    }
    handlers.onAssistantStart?.(turnId);
  };
  let generationKey = "";
  const generationStarted = (subtaskId: string) => {
    if (generationKey === subtaskId) return;
    generationKey = subtaskId;
    handlers.onAssistantGenerationStarted?.(subtaskId);
  };
  const clearTokenMetricBlockState = () => {
    blockKinds.clear();
    generationKey = "";
  };
  // Turns within one task can overlap: a subagent turn can settle while the
  // host turn is still streaming. Resetting the generation tracking would make
  // the host turn's next delta start a spurious new model call, so the
  // state is only cleared when the settling turn owns the current generation.
  const clearTokenMetricBlockStateForTurn = (turnId: string) => {
    if (generationKey !== turnId) return;
    clearTokenMetricBlockState();
  };
  const rememberBlockKind = (
    blockId: string,
    type: "thinking" | "text" | "tool",
  ) => {
    blockKinds.delete(blockId);
    blockKinds.set(blockId, type);
    while (blockKinds.size > MAX_TRACKED_STREAM_BLOCKS) {
      const oldest = blockKinds.keys().next().value;
      if (oldest === undefined) break;
      blockKinds.delete(oldest);
    }
  };
  const markToolSettled = (subtaskId: string, blockId: string) => {
    const key = subtaskId + ":" + blockId;
    if (settledToolBlocks.has(key)) return;
    settledToolBlocks.add(key);
    while (settledToolBlocks.size > MAX_TRACKED_STREAM_BLOCKS) {
      const oldest = settledToolBlocks.values().next().value;
      if (oldest === undefined) break;
      settledToolBlocks.delete(oldest);
    }
    handlers.onAssistantToolSettled?.(subtaskId);
  };
  const recordBlockCreatedOutput = (
    subtaskId: string,
    block: ProcessingBlock,
  ) => {
    if (block.status === "done" || block.status === "error") return;
    if (block.type === "thinking" && block.content)
      handlers.onAssistantOutputDelta?.(subtaskId, {
        text: "",
        reasoning: block.content,
        contentMode: "delta",
      });
    else if (block.type === "text" && block.content)
      handlers.onAssistantOutputDelta?.(subtaskId, {
        text: block.content,
        reasoning: "",
        contentMode: "delta",
      });
    else if (block.type === "tool")
      // Tool arguments are model output. The recorder only needs the
      // observation boundary, so avoid copying a large structured input.
      handlers.onAssistantOutputObserved?.(subtaskId);
  };
  const recordToolInputDelta = (
    subtaskId: string,
    toolInputDelta: string | undefined,
  ) => {
    if (!toolInputDelta) return;
    handlers.onAssistantOutputDelta?.(subtaskId, {
      text: toolInputDelta,
      reasoning: "",
      contentMode: "delta",
    });
  };
  const recordBlockOutputDelta = (
    subtaskId: string,
    blockId: string,
    contentDelta: string | undefined,
  ) => {
    const knownKind = blockKinds.get(blockId);
    if (contentDelta) {
      if (knownKind === "text")
        handlers.onAssistantOutputDelta?.(subtaskId, {
          text: contentDelta,
          reasoning: "",
          contentMode: "delta",
        });
      else if (knownKind !== "tool")
        handlers.onAssistantOutputDelta?.(subtaskId, {
          text: "",
          reasoning: contentDelta,
          contentMode: "delta",
        });
      return;
    }
  };
  const rememberSettledAssistantTurn = (turnId: string) => {
    settledAssistantTurnIds.delete(turnId);
    settledAssistantTurnIds.add(turnId);
    while (
      settledAssistantTurnIds.size > MAX_RUNTIME_SETTLED_ASSISTANT_TURN_IDS
    ) {
      const oldestTurnId = settledAssistantTurnIds.values().next().value;
      if (oldestTurnId === undefined) return;
      settledAssistantTurnIds.delete(oldestTurnId);
    }
  };
  const isReplayedStart = (turnId: string) => {
    if (
      unsettledAssistantTurnIds.has(turnId) ||
      settledAssistantTurnIds.has(turnId)
    )
      return true;
    if (!hasSettledRuntimeReply(handlers.getTurns?.(), turnId)) return false;
    // An earlier chunk can start metrics before the opening event. A tracked
    // turn still needs its own settlement even if history already completed.
    if (!startedTurnIds.has(turnId)) rememberSettledAssistantTurn(turnId);
    return true;
  };
  // Providers can start a turn under a provisional id and finish it under a
  // canonical one. Both the start and the settlement of a turn must resolve to
  // the same lifecycle id, otherwise the metrics turn never settles.
  const resolveLifecycleTurnId = (
    terminalTurnId: string,
    allowProviderAlias: boolean,
  ): string => {
    if (unsettledAssistantTurnIds.has(terminalTurnId)) return terminalTurnId;
    if (allowProviderAlias && unsettledAssistantTurnIds.size > 0)
      return unsettledAssistantTurnIds.values().next().value ?? terminalTurnId;
    return terminalTurnId;
  };
  const settleAssistantTurn = (
    terminalTurnId: string,
    outcome: "succeeded" | "failed" | "cancelled",
    allowProviderAlias = true,
    errorType?: ChatErrorType,
  ) => {
    if (settledAssistantTurnIds.has(terminalTurnId)) return;

    let lifecycleTurnId = terminalTurnId;
    if (unsettledAssistantTurnIds.has(terminalTurnId)) {
      unsettledAssistantTurnIds.delete(terminalTurnId);
    } else if (allowProviderAlias && unsettledAssistantTurnIds.size > 0) {
      lifecycleTurnId =
        unsettledAssistantTurnIds.values().next().value ?? terminalTurnId;
      unsettledAssistantTurnIds.delete(lifecycleTurnId);
    }
    firstTokenSent.delete(terminalTurnId);
    firstTokenSent.delete(lifecycleTurnId);
    startedTurnIds.delete(terminalTurnId);
    startedTurnIds.delete(lifecycleTurnId);
    clearTokenMetricBlockStateForTurn(lifecycleTurnId);
    clearTokenMetricBlockStateForTurn(terminalTurnId);
    excludedBlocks.clear(lifecycleTurnId);
    excludedBlocks.clear(terminalTurnId);
    observedToolBlocks.clear(lifecycleTurnId);
    observedToolBlocks.clear(terminalTurnId);
    toolInputBlocks.clear(lifecycleTurnId);
    toolInputBlocks.clear(terminalTurnId);
    rememberSettledAssistantTurn(terminalTurnId);
    rememberSettledAssistantTurn(lifecycleTurnId);
    if (errorType) {
      handlers.onAssistantSettled?.(lifecycleTurnId, outcome, errorType);
    } else {
      handlers.onAssistantSettled?.(lifecycleTurnId, outcome);
    }
  };
  const recoverAssistantTurn = (turnId: string) => {
    clearTokenMetricBlockStateForTurn(turnId);
    excludedBlocks.clear(turnId);
    observedToolBlocks.clear(turnId);
    toolInputBlocks.clear(turnId);
    unsettledAssistantTurnIds.delete(turnId);
    firstTokenSent.delete(turnId);
    startedTurnIds.delete(turnId);
    rememberSettledAssistantTurn(turnId);
    handlers.onAssistantRecovered?.(turnId);
  };

  const streamHandlers: ChatStreamHandlers = {
    scope: {
      deviceId: address.deviceId,
      taskId: address.taskId,
    },
    onChatStart: (payload) => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return;
      const identity = runtimeStreamTaskSubtaskIdentity(payload);
      if (!identity) {
        warnAndDropRuntimeStreamEvent("chat:start", address, payload);
        return;
      }
      debugRuntimeStreamEvent(
        diagnostics,
        "chat:start",
        address,
        payload,
        true,
      );

      const user = payload.runtimeGeneratedUserMessage;
      if (user && (payload.clientUserMessageId ?? user.id) === user.id) {
        // The start already knows both identities. Never publish an extra
        // unbound turn between receiving the message and attaching it.
        const subtaskId = identity.subtaskId;
        handlers.onMessageAction({
          type: "user_added",
          subtaskId,
          message: {
            id: user.id,
            taskId: address.taskId,
            subtaskId,
            turnId: subtaskId,
            role: "user",
            content: user.message,
            ...(user.attachments?.length ? { attachments: user.attachments } : {}),
            status: "done",
            source: user.source as MessageSource,
            createdAt: new Date(user.createdAt).toISOString(),
          },
        });
        // A late prompt can still fill a gap after the reply has settled.
        if (payload.task?.executionState || isReplayedStart(subtaskId)) return;
      }
      if (payload.task?.executionState) {
        handlers.onMessageAction({
          type: "assistant_bound",
          taskId: payload.taskId,
          subtaskId: identity.subtaskId,
          clientUserMessageId: payload.clientUserMessageId,
          shellType: payload.shellType,
        });
        return;
      }
      if (settledAssistantTurnIds.has(identity.subtaskId)) return;
      unsettledAssistantTurnIds.add(identity.subtaskId);
      startAssistantTurn(identity.subtaskId);
      handlers.onMessageAction({
        type: "assistant_started",
        taskId: payload.taskId,
        subtaskId: identity.subtaskId,
        clientUserMessageId: payload.clientUserMessageId,
        shellType: payload.shellType,
        startedAt: payload.runtimeGeneratedUserMessage?.createdAt ?? Date.now(),
      });
    },
    onChatChunk: (payload) => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return;
      const contextUsage = payload.result?.contextUsage;
      const identity = runtimeStreamTaskSubtaskIdentity(payload);
      const reasoningChunk = getReasoningChunk(payload.result);
      if (!identity) {
        if (contextUsage && !payload.content && !reasoningChunk) {
          // A usage-only chunk can arrive after its turn settled. The
          // consumer identity check would drop it, but the handler also
          // skips settled turns so late usage cannot touch metrics at all.
          if (payload.turnId && !settledAssistantTurnIds.has(payload.turnId))
            handlers.onAssistantUsageUpdated?.(payload.turnId, contextUsage);
          handlers.onContextUsageUpdated?.(contextUsage);
          return;
        }
        warnAndDropRuntimeStreamEvent("chat:chunk", address, payload, {
          hasContent: Boolean(payload.content),
          hasReasoningChunk: Boolean(reasoningChunk),
        });
        return;
      }
      if (payload.discardedItemIds?.length) {
        handlers.onMessageAction({
          type: "assistant_items_discarded",
          subtaskId: identity.subtaskId,
          itemIds: payload.discardedItemIds,
        });
        return;
      }
      if (settledAssistantTurnIds.has(identity.subtaskId)) return;
      startAssistantTurn(identity.subtaskId);
      const blocks = getResultBlocks(identity.subtaskId, payload.result);
      if (
        !payload.content &&
        !reasoningChunk &&
        (!blocks || blocks.length === 0)
      ) {
        if (contextUsage) {
          handlers.onAssistantUsageUpdated?.(identity.subtaskId, contextUsage);
          handlers.onContextUsageUpdated?.(contextUsage);
          return;
        }
        warnAndDropEmptyRuntimeChunk(address, payload, {
          reason: "empty_chunk",
          resultKeys: isRecord(payload.result)
            ? Object.keys(payload.result)
            : [],
        });
        return;
      }
      if (contextUsage) {
        handlers.onAssistantUsageUpdated?.(identity.subtaskId, contextUsage);
        handlers.onContextUsageUpdated?.(contextUsage);
      }
      if (payload.content || reasoningChunk) {
        generationStarted(identity.subtaskId);
        handlers.onAssistantOutputDelta?.(identity.subtaskId, {
          text: payload.content ?? "",
          reasoning: reasoningChunk ?? "",
          ...(payload.contentMode && { contentMode: payload.contentMode }),
        });
        if (!firstTokenSent.has(identity.subtaskId)) {
          firstTokenSent.add(identity.subtaskId);
          handlers.onAssistantFirstToken?.(identity.subtaskId);
        }
      }
      debugRuntimeStreamEvent(
        diagnostics,
        "chat:chunk",
        address,
        payload,
        true,
        {
          hasContent: Boolean(payload.content),
          hasReasoningChunk: Boolean(reasoningChunk),
          blockCount: blocks?.length ?? 0,
        },
      );
      handlers.onMessageAction({
        type: "assistant_chunk",
        subtaskId: identity.subtaskId,
        itemId: payload.itemId,
        content: payload.content,
        contentMode: payload.contentMode,
        offset: payload.offset,
        reasoningChunk,
        blocks,
      });
    },
    onChatDone: (payload) => {
      if (!isRuntimeTaskStreamPayload(address, payload)) {
        warnAndDropMismatchedRuntimeTerminalEvent(
          "chat:done",
          address,
          payload,
        );
        return;
      }
      const identity = runtimeStreamTaskSubtaskIdentity(payload);
      if (!identity) {
        warnAndDropRuntimeStreamEvent("chat:done", address, payload);
        return;
      }
      const native = payload.task?.executionState;
      if (
        native &&
        (native.latestTurnId !== identity.subtaskId ||
          native.outcome !== "succeeded")
      ) {
        return;
      }
      if (settledAssistantTurnIds.has(identity.subtaskId)) return;
      const blocks = getResultBlocks(identity.subtaskId, payload.result);
      const fileChanges =
        normalizeTurnFileChanges(payload.result.fileChanges) ??
        fileChangesFromBlocks(blocks) ??
        mergeTurnFileChanges([
          ...(streamedFileChanges.get(identity.subtaskId)?.values() ?? []),
        ]);
      streamedFileChanges.delete(identity.subtaskId);
      debugRuntimeStreamEvent(
        diagnostics,
        "chat:done",
        address,
        payload,
        true,
        {
          hasFileChanges: Boolean(fileChanges),
          blockCount: blocks?.length ?? 0,
        },
      );
      logAcceptedRuntimeTerminalEvent("chat:done", address, payload, {
        hasFileChanges: Boolean(fileChanges),
        blockCount: blocks?.length ?? 0,
      });
      const allowProviderAlias = !payload.task?.executionState;
      const lifecycleTurnId = resolveLifecycleTurnId(
        identity.subtaskId,
        allowProviderAlias,
      );
      startAssistantTurn(lifecycleTurnId);
      if (payload.result.contextUsage) {
        // Usage belongs to the same lifecycle identity that started the turn,
        // or the identity check in the consumer drops it.
        handlers.onAssistantUsageUpdated?.(
          lifecycleTurnId,
          payload.result.contextUsage,
        );
        handlers.onContextUsageUpdated?.(payload.result.contextUsage);
      }
      handlers.onMessageAction({
        type: "assistant_done",
        connectorAuth: connectorAuthRequest(payload.result.connectorAuth),
        subtaskId: identity.subtaskId,
        turnId:
          typeof payload.result.turnId === "string"
            ? payload.result.turnId
            : typeof payload.result.turn_id === "string"
              ? payload.result.turn_id
              : undefined,
        itemId:
          typeof payload.result.itemId === "string"
            ? payload.result.itemId
            : typeof payload.result.item_id === "string"
              ? payload.result.item_id
              : undefined,
        ...(typeof payload.result.value === "string" &&
          payload.result.value.trim() && { content: payload.result.value }),
        blocks,
        fileChanges,
        completedAt:
          typeof payload.result.completedAt === "number"
            ? payload.result.completedAt
            : (native?.completedAt ?? undefined),
        ...((typeof payload.result.durationMs === "number" ||
          typeof payload.result.duration_ms === "number") && {
          durationMs:
            typeof payload.result.durationMs === "number"
              ? payload.result.durationMs
              : (payload.result.duration_ms as number),
        }),
        ...((typeof payload.result.startedAt === "number" ||
          typeof payload.result.started_at === "number") && {
          startedAt:
            typeof payload.result.startedAt === "number"
              ? payload.result.startedAt
              : (payload.result.started_at as number),
        }),
      });
      const assistantText =
        typeof payload.result?.value === "string" && payload.result.value.trim()
          ? payload.result.value
          : undefined;
      if (assistantText) {
        handlers.onAssistantResponseSize?.(
          identity.subtaskId,
          new TextEncoder().encode(assistantText).byteLength,
        );
      }
      settleAssistantTurn(identity.subtaskId, "succeeded", allowProviderAlias);
    },
    onChatError: (payload) => {
      if (!isRuntimeTaskStreamPayload(address, payload)) {
        warnAndDropMismatchedRuntimeTerminalEvent(
          "chat:error",
          address,
          payload,
        );
        return;
      }
      const identity = runtimeStreamTaskSubtaskIdentity(payload);
      if (!identity) {
        warnAndDropRuntimeStreamEvent("chat:error", address, payload, {
          errorType: payload.type,
        });
        return;
      }
      debugRuntimeStreamEvent(
        diagnostics,
        "chat:error",
        address,
        payload,
        true,
        {
          error: payload.error,
          errorType: payload.type,
        },
      );
      logAcceptedRuntimeTerminalEvent("chat:error", address, payload, {
        errorType: payload.type ?? null,
      });
      const cancelled = isCancelledRuntimeError(payload);
      if (cancelled) {
        handlers.onMessageAction({
          type: "assistant_cancelled",
          subtaskId: identity.subtaskId,
          startedAt: payload.startedAt,
          durationMs: payload.durationMs,
        });
      } else {
        handlers.onMessageAction({
          type: "assistant_error",
          connectorAuth: connectorAuthRequest(payload.connectorAuth),
          subtaskId: identity.subtaskId,
          error: payload.error,
          errorType: payload.type,
          startedAt: payload.startedAt,
          errorInfo: payload.errorInfo,
          durationMs: payload.durationMs,
        });
      }
      settleAssistantTurn(
        identity.subtaskId,
        cancelled ? "cancelled" : "failed",
        !payload.task?.executionState,
        cancelled
          ? undefined
          : parseChatError(payload.error, payload.type, payload.errorInfo).type,
      );
      streamedFileChanges.delete(identity.subtaskId);
    },
    onChatRecovered: (payload) => {
      if (!isRuntimeTaskStreamPayload(address, payload)) {
        warnAndDropMismatchedRuntimeTerminalEvent(
          "chat:recovered",
          address,
          payload,
        );
        return;
      }
      const identity = runtimeStreamTaskSubtaskIdentity(payload);
      if (!identity) {
        warnAndDropRuntimeStreamEvent("chat:recovered", address, payload);
        return;
      }
      recoverAssistantTurn(identity.subtaskId);
      handlers.onMessageAction({
        type: "assistant_done",
        subtaskId: identity.subtaskId,
      });
    },
    onBlockCreated: (payload) => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return;
      const identity = runtimeStreamTaskSubtaskIdentity(payload);
      if (!identity) {
        warnAndDropRuntimeStreamEvent("block:created", address, payload, {
          rawBlockType: isRecord(payload.block) ? payload.block.type : null,
        });
        return;
      }
      const block = normalizeChatBlock(identity.subtaskId, payload.block);
      debugRuntimeStreamEvent(
        diagnostics,
        "block:created",
        address,
        payload,
        true,
        {
          rawBlockType: isRecord(payload.block) ? payload.block.type : null,
          normalizedBlockType: block?.type ?? null,
        },
      );
      // A completed tool or file-change block also ends a model call. Read this
      // from the raw payload because a partially normalized block can still be
      // dropped.
      const rawBlock: Record<string, unknown> = isRecord(payload.block)
        ? payload.block
        : {};
      const parentToolUseId =
        block?.parentToolUseId ||
        (typeof rawBlock.parent_tool_use_id === "string"
          ? rawBlock.parent_tool_use_id
          : typeof rawBlock.parentToolUseId === "string"
            ? rawBlock.parentToolUseId
            : "");
      const nested = parentToolUseId.length > 0;
      const retryStatus =
        (block?.type === "tool" &&
          block.toolName === RUNTIME_RECONNECTING_TOOL_NAME) ||
        (rawBlock.type === "tool" &&
          (rawBlock.toolName === RUNTIME_RECONNECTING_TOOL_NAME ||
            rawBlock.tool_name === RUNTIME_RECONNECTING_TOOL_NAME));
      const terminalBlock =
        rawBlock.status === "done" ||
        rawBlock.status === "error" ||
        block?.status === "done" ||
        block?.status === "error";
      const excluded = nested || retryStatus;
      if (excluded) {
        const excludedBlockId =
          block?.id ??
          (typeof rawBlock.id === "string" ? rawBlock.id : undefined);
        if (excludedBlockId) {
          if (terminalBlock)
            excludedBlocks.delete(identity.subtaskId, excludedBlockId);
          else excludedBlocks.add(identity.subtaskId, excludedBlockId);
        }
      }
      const completesModelCall =
        rawBlock.type === "file_changes" ||
        (rawBlock.type === "tool" &&
          (rawBlock.status === "done" || rawBlock.status === "error"));
      const completionBlockId =
        typeof rawBlock.id === "string" ? rawBlock.id : null;
      const settled = settledAssistantTurnIds.has(identity.subtaskId);
      // A late completed block from an already settled turn must not clear
      // the generation key: that would make the next delta of the currently
      // streaming turn start a new model call.
      if (completesModelCall && !settled && !excluded) generationKey = "";
      if (
        completesModelCall &&
        !settled &&
        !excluded &&
        completionBlockId &&
        terminalBlock
      )
        markToolSettled(identity.subtaskId, completionBlockId);
      if (!block) return;
      // A settled turn must not be reopened by a block that arrives late, but
      // background terminals keep streaming blocks after the assistant turn
      // completes, so those updates still have to reach the message layer.
      if (!settled) startAssistantTurn(identity.subtaskId);
      if (
        !settled &&
        !excluded &&
        (block.type === "thinking" ||
          block.type === "text" ||
          block.type === "tool")
      ) {
        const isTool = block.type === "tool";
        const hasToolInput =
          isTool &&
          block.toolInput !== undefined &&
          Object.keys(block.toolInput).length > 0;
        const repeatedToolSnapshot =
          isTool &&
          observedToolBlocks.has(identity.subtaskId, block.id) &&
          (toolInputBlocks.has(identity.subtaskId, block.id) ||
            !hasToolInput ||
            block.status === "done" ||
            block.status === "error");
        if (!repeatedToolSnapshot) {
          rememberBlockKind(block.id, block.type);
          generationStarted(identity.subtaskId);
          recordBlockCreatedOutput(identity.subtaskId, block);
          if (isTool) {
            observedToolBlocks.add(identity.subtaskId, block.id);
            if (hasToolInput) toolInputBlocks.add(identity.subtaskId, block.id);
          }
        }
      }
      if (block.type === "file_changes") {
        rememberStreamedFileChanges(
          streamedFileChanges,
          identity.subtaskId,
          block.id,
          block.fileChanges,
        );
      }
      handlers.onMessageAction({
        type: "block_created",
        subtaskId: identity.subtaskId,
        block,
        replaceAssistantTextItemId: payload.replacesItemId,
      });
      if (isStandaloneCompletedContextCompaction(identity.subtaskId, block)) {
        handlers.onMessageAction({
          type: "assistant_done",
          subtaskId: identity.subtaskId,
        });
        settleAssistantTurn(identity.subtaskId, "succeeded", false);
      }
    },
    onBlockUpdated: (payload, snapshot) => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return;
      const identity = runtimeStreamTaskSubtaskIdentity(payload);
      if (!identity) {
        warnAndDropRuntimeStreamEvent("block:updated", address, payload, {
          blockId: payload.blockId,
          status: payload.status ?? null,
        });
        return;
      }
      // A settled turn must not be reopened by a block that arrives late, but
      // background terminals keep streaming blocks after the assistant turn
      // completes, so those updates still have to reach the message layer.
      const settled = settledAssistantTurnIds.has(identity.subtaskId);
      if (!settled) startAssistantTurn(identity.subtaskId);
      const snapshotBlock =
        snapshot && normalizeChatBlock(identity.subtaskId, snapshot);
      const completed = payload.status === "done" || payload.status === "error";
      const retryStatus =
        snapshotBlock?.type === "tool" &&
        snapshotBlock.toolName === RUNTIME_RECONNECTING_TOOL_NAME;
      const excluded =
        (payload.parentToolUseId?.length ?? 0) > 0 ||
        (snapshotBlock?.parentToolUseId?.length ?? 0) > 0 ||
        retryStatus ||
        excludedBlocks.has(identity.subtaskId, payload.blockId);
      if (excluded) {
        if (completed)
          excludedBlocks.delete(identity.subtaskId, payload.blockId);
        else excludedBlocks.add(identity.subtaskId, payload.blockId);
      }
      if (!excluded) {
        // The decoder permits a first tool snapshot to reach onBlockUpdated
        // without a prior block.created event.
        if (snapshotBlock?.type === "tool" && !blockKinds.has(payload.blockId))
          rememberBlockKind(payload.blockId, "tool");
        if (!snapshot && payload.content !== undefined) {
          const normalized = normalizeChatBlock(identity.subtaskId, {
            id: payload.blockId,
            type: "text",
          });
          if (normalized) rememberBlockKind(payload.blockId, "text");
        }
        if (payload.contentDelta && !blockKinds.has(payload.blockId))
          rememberBlockKind(payload.blockId, "thinking");
        if (payload.toolInputDelta && !blockKinds.has(payload.blockId))
          rememberBlockKind(payload.blockId, "tool");
      }
      const completedToolBlock =
        !settled &&
        !excluded &&
        blockKinds.get(payload.blockId) === "tool" &&
        completed;
      if (completedToolBlock) {
        generationKey = "";
        markToolSettled(identity.subtaskId, payload.blockId);
      }
      if (completed)
        toolInputBlocks.delete(identity.subtaskId, payload.blockId);
      debugRuntimeStreamEvent(
        diagnostics,
        "block:updated",
        address,
        payload,
        true,
        {
          blockId: payload.blockId,
          status: payload.status ?? null,
          hasContent: payload.content !== undefined,
          hasContentDelta: payload.contentDelta !== undefined,
          contentDeltaLength: payload.contentDelta?.length,
          hasToolInput: payload.toolInput !== undefined,
          hasToolOutput: payload.toolOutput !== undefined,
          hasToolOutputDelta: payload.toolOutputDelta !== undefined,
          hasToolOutputTruncated: payload.toolOutputTruncated !== undefined,
          hasRenderPayload: payload.renderPayload !== undefined,
          hasFileChanges: payload.fileChanges !== undefined,
          hasCompletedAt: payload.completedAt !== undefined,
          hasDurationMs: payload.durationMs !== undefined,
        },
      );
      const fileChanges = normalizeTurnFileChanges(payload.fileChanges);
      if (!settled && !excluded) {
        // A provider can resume the next model call by streaming into an
        // existing block, without a new block.created and without chat chunks.
        // Real output on a block therefore also marks the generation start,
        // so the next model-call boundary is observed after the tool ended.
        if (payload.contentDelta || payload.toolInputDelta) {
          generationStarted(identity.subtaskId);
          recordBlockOutputDelta(
            identity.subtaskId,
            payload.blockId,
            payload.contentDelta,
          );
          recordToolInputDelta(identity.subtaskId, payload.toolInputDelta);
          if (payload.toolInputDelta) {
            observedToolBlocks.add(identity.subtaskId, payload.blockId);
            toolInputBlocks.add(identity.subtaskId, payload.blockId);
          }
        } else if (
          payload.toolInput !== undefined &&
          blockKinds.get(payload.blockId) === "tool" &&
          payload.status !== "done" &&
          payload.status !== "error" &&
          !toolInputBlocks.has(identity.subtaskId, payload.blockId)
        ) {
          generationStarted(identity.subtaskId);
          handlers.onAssistantOutputObserved?.(identity.subtaskId);
          observedToolBlocks.add(identity.subtaskId, payload.blockId);
          toolInputBlocks.add(identity.subtaskId, payload.blockId);
        }
      }
      if (fileChanges) {
        rememberStreamedFileChanges(
          streamedFileChanges,
          identity.subtaskId,
          payload.blockId,
          fileChanges,
        );
      }
      handlers.onMessageAction({
        type: "block_updated",
        subtaskId: identity.subtaskId,
        blockId: payload.blockId,
        ...(snapshotBlock && { snapshotBlock }),
        updates: {
          ...(payload.content !== undefined && { content: payload.content }),
          ...(payload.contentDelta !== undefined && {
            contentDelta: payload.contentDelta,
          }),
          ...(payload.contentOffset !== undefined && {
            contentOffset: payload.contentOffset,
          }),
          ...(payload.toolInput !== undefined && {
            toolInput: payload.toolInput,
          }),
          ...(payload.toolOutput !== undefined && {
            toolOutput: payload.toolOutput,
          }),
          ...(payload.toolOutputDelta !== undefined && {
            toolOutputDelta: payload.toolOutputDelta,
          }),
          ...(payload.toolOutputTruncated !== undefined && {
            toolOutputTruncated: payload.toolOutputTruncated,
          }),
          ...(payload.renderPayload !== undefined && {
            renderPayload: payload.renderPayload,
          }),
          ...(payload.fileChanges !== undefined && {
            fileChanges,
          }),
          ...(payload.output !== undefined && { output: payload.output }),
          ...(payload.summary !== undefined && { summary: payload.summary }),
          ...(payload.parentToolUseId !== undefined && {
            parentToolUseId: payload.parentToolUseId,
          }),
          ...(payload.agentStatus !== undefined && {
            agentStatus: payload.agentStatus,
          }),
          ...(payload.status && {
            status: normalizeWorkbenchBlockStatus(payload.status),
          }),
          ...(payload.completedAt !== undefined && {
            completedAt: payload.completedAt,
          }),
          ...(payload.durationMs !== undefined && {
            durationMs: payload.durationMs,
          }),
        },
      });
    },
    onSubagentActivity: (payload) => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return;
      debugRuntimeStreamEvent(
        diagnostics,
        "subagent:activity",
        address,
        payload,
        true,
        {
          agentPath: payload.agentPath,
          status: payload.status ?? null,
          kind: payload.kind ?? null,
        },
      );
      handlers.onSubagentActivity?.(payload);
    },
    onRuntimeWorkChanged: (payload) => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return;
      handlers.onRuntimeWorkChanged?.(payload);
    },
    onRuntimeTaskTitleUpdated: (payload) => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return;
      handlers.onRuntimeTaskTitleUpdated?.(payload);
    },
    onRuntimeGoalUpdated: (payload) => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return;
      handlers.onRuntimeGoalUpdated?.(payload);
    },
    onRuntimeGoalCleared: (payload) => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return;
      handlers.onRuntimeGoalCleared?.(payload);
    },
    onRuntimeSupervisorUpdated: (payload) => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return;
      handlers.onRuntimeSupervisorUpdated?.(payload);
    },
    onRuntimeTaskHandoff: (payload) => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return;
      handlers.onRuntimeTaskHandoff?.(payload);
    },
    onRuntimeTurnUpdated: (payload) => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return;
      handlers.onRuntimeTurnUpdated?.(payload);
      const state = payload.task?.executionState;
      if (
        payload.status === "started" &&
        payload.turnId &&
        state?.turnId === payload.turnId &&
        !isReplayedStart(payload.turnId)
      ) {
        unsettledAssistantTurnIds.add(payload.turnId);
        startAssistantTurn(payload.turnId);
        handlers.onMessageAction({
          type: "assistant_started",
          taskId: payload.taskId,
          subtaskId: payload.turnId,
          clientUserMessageId: null,
          startedAt: state.startedAt ?? undefined,
        });
      }
    },
    onRuntimePlanUpdated: (payload) => {
      const matched = isRuntimeTaskStreamPayload(address, payload);
      debugRuntimeStreamEvent(
        diagnostics,
        "plan:updated",
        address,
        payload,
        matched,
        {
          threadId: payload.threadId ?? null,
          turnId: payload.turnId ?? null,
          stepCount: payload.plan.length,
        },
      );
      if (diagnostics?.isDevelopment) {
        console.info("[Wework] Runtime task plan scoped", {
          matched,
          currentTaskId: address.taskId,
          eventTaskId: payload.taskId ?? null,
          stepCount: payload.plan.length,
        });
      }
      if (!matched) return;
      handlers.onRuntimePlanUpdated?.(payload);
    },
    onGuidanceApplied: (payload) => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return;
      handlers.onGuidanceApplied?.(payload);
    },
    onRuntimeTransportReplaced: (payload) => {
      handlers.onRuntimeTransportReplaced?.(payload);
    },
  };
  return streamHandlers;
}
