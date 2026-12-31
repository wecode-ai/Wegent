import type {
  RuntimeGoal,
  RuntimeSupervisorEventPayload,
  RuntimeTurnUpdatedPayload,
  RuntimeSupervisorState,
  RuntimeTaskTitleUpdatedPayload,
} from "./runtime-stream-types";

import type { ChatStreamHandlers } from "./runtime-stream-types";

import {
  type ResponseApiStreamState,
  asRecord,
  stringField,
  idField,
  optionalNumberField,
  recordField,
  eventBase,
  eventResult,
  eventContent,
  eventOffset,
  completedResult,
  normalizeContextUsage,
  contextUsageFromResponseData,
  emitBlockCreated,
  emitToolArgumentsUpdate,
  emitToolDone,
  emitImageGenerationPartial,
  emitResponseBlockCreated,
  emitResponseBlockUpdated,
  warnDroppedResponseDelta,
  emitSubagentActivity,
  errorMessage,
} from "./response-api-decoder";
export {
  createResponseApiStreamState,
  handlesResponseApiEvent,
  normalizeContextUsage,
  recordField,
  RESPONSE_API_STREAM_EVENTS,
} from "./response-api-decoder";
export type { ResponseApiStreamState } from "./response-api-decoder";

const chunkEvents = new Set([
  "response.output_text.delta",
  "response.refusal.delta",
  "response.output_text.done",
  "response.output_text.discarded",
  "response.refusal.done",
  "response.reasoning_summary_text.delta",
  "thread/tokenUsage/updated",
  "thread.tokenUsage.updated",
]);

export function emitResponseApiEvent(
  handlers: ChatStreamHandlers,
  eventName: string,
  rawPayload: unknown,
  state: ResponseApiStreamState,
  diagnostics?: { isDevelopment?: boolean },
): void {
  if (!handlers.onChatChunk && chunkEvents.has(eventName)) return;
  emitDecodedResponseApiEvent(
    handlers,
    eventName,
    decodeResponseApiPayload(rawPayload),
    state,
    diagnostics,
  );
}

export function decodeResponseApiPayload(rawPayload: unknown) {
  const payload = asRecord(rawPayload);
  const data = eventResult(payload);
  return { payload, data, base: eventBase(payload, data) };
}

export function emitDecodedResponseApiEvent(
  handlers: ChatStreamHandlers,
  eventName: string,
  { payload, data, base }: ReturnType<typeof decodeResponseApiPayload>,
  state: ResponseApiStreamState,
  diagnostics?: { isDevelopment?: boolean },
): void {
  if (!handlers.onChatChunk && chunkEvents.has(eventName)) return;

  if (
    eventName === "response.created" ||
    eventName === "response.in_progress"
  ) {
    if (eventName === "response.created") state.toolContexts.clear();
    const generatedUserMessage = asRecord(payload.runtimeGeneratedUserMessage);
    const generatedUserMessageId = stringField(generatedUserMessage, "id");
    const generatedUserMessageContent = stringField(
      generatedUserMessage,
      "message",
    );
    const source = asRecord(generatedUserMessage.source);
    const attachments =
      source.source === "handoff_retry" && Array.isArray(generatedUserMessage.attachments)
        ? generatedUserMessage.attachments.filter(
            (file): file is import("./runtime").Attachment =>
              typeof file?.filename === "string" && file.status === "ready" &&
              typeof file.mime_type === "string" && typeof file.file_extension === "string",
          )
        : undefined;
    handlers.onChatStart?.({
      ...base,
      ...(data.task
        ? { task: data.task as RuntimeTurnUpdatedPayload["task"] }
        : {}),
      shellType: stringField(payload, "runtime"),
      ...(generatedUserMessageId &&
        (generatedUserMessageContent || attachments?.length) && {
          runtimeGeneratedUserMessage: {
            id: generatedUserMessageId,
            message: generatedUserMessageContent ?? "",
            ...(attachments?.length ? { attachments } : {}),
            createdAt:
              optionalNumberField(generatedUserMessage, "createdAt") ??
              Date.now(),
            source,
          },
        }),
    });
    return;
  }

  if (
    eventName === "response.output_text.delta" ||
    eventName === "response.refusal.delta"
  ) {
    const content = eventContent(data);
    if (!content) {
      warnDroppedResponseDelta(eventName, "empty_text_delta", base, data);
      return;
    }
    // Native rendering addresses individual items, unlike whole-response HTTP callbacks.
    const offset =
      optionalNumberField(data, "block_offset") ?? eventOffset(payload, data);
    handlers.onChatChunk?.({
      ...base,
      itemId: idField(data, "itemId") ?? idField(data, "item_id"),
      content,
      ...(offset !== undefined && {
        offset,
      }),
      result: data,
    });
    return;
  }

  if (
    eventName === "response.output_text.done" ||
    eventName === "response.refusal.done"
  ) {
    const content =
      stringField(data, "text") ??
      stringField(data, "value") ??
      stringField(data, "output_text") ??
      stringField(data, "refusal");
    const itemId = idField(data, "itemId") ?? idField(data, "item_id");
    if (!content || !itemId) {
      warnDroppedResponseDelta(
        eventName,
        "missing_completed_text_identity",
        base,
        data,
      );
      return;
    }
    handlers.onChatChunk?.({
      ...base,
      itemId,
      content,
      contentMode: "snapshot",
      result: data,
    });
    return;
  }

  if (eventName === "response.output_text.discarded") {
    const itemIds = Array.isArray(data.item_ids)
      ? data.item_ids.filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        )
      : [];
    if (itemIds.length > 0) {
      handlers.onChatChunk?.({
        ...base,
        content: "",
        discardedItemIds: itemIds,
      });
    }
    return;
  }

  if (eventName === "response.reasoning_summary_text.delta") {
    const content = stringField(data, "delta") ?? "";
    if (!content) {
      warnDroppedResponseDelta(eventName, "empty_reasoning_delta", base, data);
      return;
    }
    const offset = eventOffset(payload, data);
    handlers.onChatChunk?.({
      ...base,
      content: "",
      ...(offset !== undefined && { offset }),
      result: { reasoningChunk: content },
    });
    return;
  }

  if (eventName === "response.block.created") {
    emitResponseBlockCreated(handlers, base, data);
    return;
  }

  if (eventName === "response.block.updated") {
    emitResponseBlockUpdated(handlers, base, data);
    return;
  }

  if (eventName === "response.subagent.activity") {
    emitSubagentActivity(handlers, base, data);
    return;
  }

  if (eventName === "response.guidance.applied") {
    const source = recordField(data, "source");
    const sourceKind = source && stringField(source, "source");
    handlers.onGuidanceApplied?.({
      ...base,
      guidanceId:
        stringField(data, "guidanceId") ??
        stringField(data, "guidance_id") ??
        "guidance",
      clientGuidanceId:
        stringField(data, "clientGuidanceId") ??
        stringField(data, "client_guidance_id"),
      message: stringField(data, "message") ?? "",
      ...(sourceKind && { source: { ...source, source: sourceKind } }),
      appliedAtMs:
        optionalNumberField(data, "appliedAtMs") ??
        optionalNumberField(data, "applied_at_ms") ??
        Date.now(),
    });
    return;
  }

  if (eventName === "runtime.task.title.updated") {
    const title = stringField(data, "title");
    if (!title) return;
    handlers.onRuntimeTaskTitleUpdated?.({
      ...base,
      title,
    } as RuntimeTaskTitleUpdatedPayload);
    return;
  }

  if (eventName === "runtime.work.changed") {
    const taskId = base.taskId;
    if (!taskId) return;
    const cleanup = asRecord(data.archiveCleanup);
    const workspacePath = stringField(cleanup, "workspacePath");
    const binding = asRecord(data.bindingChanged);
    const bindingType = stringField(binding, "type");
    const bindingProjectStore = stringField(binding, "projectStore");
    const bindingProjectId = stringField(binding, "projectId");
    const bindingItemId = stringField(binding, "itemId");
    handlers.onRuntimeWorkChanged?.({
      taskId,
      ...(base.deviceId ? { deviceId: base.deviceId } : {}),
      ...(data.transcriptChanged === true ? { transcriptChanged: true } : {}),
      ...(typeof data.archived === "boolean"
        ? { archived: data.archived }
        : {}),
      ...(workspacePath && Array.isArray(cleanup.errors)
        ? {
            archiveCleanup: {
              workspacePath,
              errors: cleanup.errors.filter(
                (error): error is string => typeof error === "string",
              ),
            },
          }
        : {}),
      ...((bindingType === "bound" || bindingType === "unbound") &&
      (bindingProjectStore === "local" || bindingProjectStore === "backend") &&
      bindingProjectId
        ? {
            bindingChanged: {
              type: bindingType,
              projectStore: bindingProjectStore,
              projectId: bindingProjectId,
              ...(bindingItemId ? { itemId: bindingItemId } : {}),
            },
          }
        : {}),
    });
    return;
  }

  if (eventName === "runtime.sequence.updated") {
    handlers.onRuntimeMessageSequenceChanged?.({
      ...base,
      deliveredAttempt: stringField(data, "deliveredAttempt"),
    });
    return;
  }

  if (eventName === "runtime.goal.updated") {
    handlers.onRuntimeGoalUpdated?.({
      ...base,
      threadId: stringField(data, "thread_id") ?? stringField(data, "threadId"),
      turnId: stringField(data, "turn_id") ?? stringField(data, "turnId"),
      goal: (data.goal ?? null) as RuntimeGoal | null,
    });
    return;
  }

  if (eventName === "runtime.goal.cleared") {
    handlers.onRuntimeGoalCleared?.({
      ...base,
      threadId: stringField(data, "thread_id") ?? stringField(data, "threadId"),
      goal: null,
    });
    return;
  }

  if (eventName === "runtime.supervisor.updated") {
    handlers.onRuntimeSupervisorUpdated?.({
      ...base,
      ...(data.task && typeof data.task === "object"
        ? { task: data.task as RuntimeSupervisorEventPayload["task"] }
        : {}),
      supervisor: (data.supervisor ?? null) as RuntimeSupervisorState | null,
    });
    return;
  }

  if (eventName === "runtime.task.handoff") {
    handlers.onRuntimeTaskHandoff?.({
      ...base,
      ...(data.task && typeof data.task === "object"
        ? { task: data.task as RuntimeSupervisorEventPayload["task"] }
        : {}),
      segment:
        data.segment && typeof data.segment === "object"
          ? (data.segment as import("./runtime-task-api-types").HandoffSegmentRecord)
          : null,
      ...(Array.isArray(data.segments)
        ? {
            segments:
              data.segments as import("./runtime-task-api-types").HandoffSegmentRecord[],
          }
        : {}),
    });
    return;
  }

  if (eventName === "runtime.turn.updated") {
    const status = stringField(data, "status");
    if (status !== "started" && status !== "settled") return;
    handlers.onRuntimeTurnUpdated?.({
      ...base,
      task: data.task as RuntimeTurnUpdatedPayload["task"],
      threadId: stringField(data, "thread_id") ?? stringField(data, "threadId"),
      turnId: stringField(data, "turn_id") ?? stringField(data, "turnId"),
      status,
    } as RuntimeTurnUpdatedPayload);
    return;
  }

  if (eventName === "runtime.plan.updated") {
    const plan = data.plan;
    if (!Array.isArray(plan)) return;
    const normalizedPlan = plan.flatMap((item) => {
      const step = asRecord(item);
      const text = stringField(step, "step");
      const status = stringField(step, "status");
      if (
        !text ||
        !["pending", "inProgress", "completed"].includes(status ?? "")
      )
        return [];
      return [
        {
          step: text,
          status: status as "pending" | "inProgress" | "completed",
        },
      ];
    });
    const payload = {
      ...base,
      threadId: stringField(data, "threadId") ?? stringField(data, "thread_id"),
      turnId: stringField(data, "turnId") ?? stringField(data, "turn_id"),
      explanation: stringField(data, "explanation"),
      plan: normalizedPlan,
    };
    if (diagnostics?.isDevelopment) {
      console.warn("[Wework] Runtime task plan parsed", {
        taskId: payload.taskId ?? null,
        deviceId: payload.deviceId ?? null,
        threadId: payload.threadId ?? null,
        stepCount: payload.plan.length,
      });
    }
    handlers.onRuntimePlanUpdated?.(payload);
    return;
  }

  if (
    eventName === "thread/tokenUsage/updated" ||
    eventName === "thread.tokenUsage.updated"
  ) {
    const contextUsage =
      normalizeContextUsage(recordField(data, "tokenUsage")) ??
      normalizeContextUsage(recordField(data, "token_usage")) ??
      contextUsageFromResponseData(data);
    if (!contextUsage) return;
    const nativeTurnId =
      stringField(data, "turnId") ?? stringField(data, "turn_id");

    handlers.onChatChunk?.({
      ...base,
      content: "",
      result: { contextUsage },
      ...(nativeTurnId ? { turnId: nativeTurnId } : {}),
    });
    return;
  }

  if (eventName === "response.output_item.added") {
    emitBlockCreated(handlers, base, data, state);
    return;
  }

  if (eventName === "image_generation.partial_image") {
    emitImageGenerationPartial(handlers, base, data);
    return;
  }

  if (
    eventName === "response.function_call_arguments.delta" ||
    eventName === "response.mcp_call_arguments.delta"
  ) {
    emitToolArgumentsUpdate(
      handlers,
      base,
      data,
      state,
      "generating_arguments",
    );
    return;
  }

  if (
    eventName === "response.function_call_arguments.done" ||
    eventName === "response.mcp_call_arguments.done"
  ) {
    emitToolArgumentsUpdate(handlers, base, data, state, "pending");
    return;
  }

  if (
    eventName === "response.output_item.done" ||
    eventName === "response.mcp_call.completed" ||
    eventName === "response.mcp_call.failed"
  ) {
    emitToolDone(handlers, base, data, state);
    return;
  }

  if (eventName === "response.completed") {
    state.toolContexts.clear();
    const offset = eventOffset(payload, data);
    handlers.onChatDone?.({
      ...base,
      task: data.task as RuntimeTurnUpdatedPayload["task"],
      ...(offset !== undefined && { offset }),
      result: completedResult(data),
    });
    return;
  }

  if (eventName === "response.recovered") {
    state.toolContexts.clear();
    const turnId =
      stringField(data, "turnId") ??
      stringField(data, "turn_id") ??
      base.subtaskId;
    if (!turnId) return;
    handlers.onChatRecovered?.({
      ...base,
      subtaskId: turnId,
      turnId,
    });
    return;
  }

  if (
    eventName === "response.incomplete" ||
    eventName === "response.failed" ||
    eventName === "error"
  ) {
    state.toolContexts.clear();
    handlers.onChatError?.({
      ...base,
      task: data.task as RuntimeTurnUpdatedPayload["task"],
      error: errorMessage(payload, data),
      ...(data.connectorAuth !== undefined && { connectorAuth: data.connectorAuth }),
      type:
        stringField(asRecord(data.error), "code") ??
        stringField(asRecord(payload.error), "code") ??
        stringField(data, "code") ??
        stringField(data, "type") ??
        stringField(payload, "type") ??
        eventName,
      errorInfo: (data.error_info ?? payload.error_info) as
        | import("./api-types").ChatErrorInfo
        | undefined,
      shellType:
        stringField(payload, "runtime") ?? stringField(data, "runtime"),
      startedAt:
        optionalNumberField(data, "startedAt") ??
        optionalNumberField(data, "started_at"),
      durationMs:
        optionalNumberField(data, "durationMs") ??
        optionalNumberField(data, "duration_ms"),
    });
  }
}
