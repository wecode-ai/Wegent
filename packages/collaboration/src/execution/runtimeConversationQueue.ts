import type { RuntimePaneQueuedMessage } from "@wegent/chat-core/conversation-queue";
import type { RuntimeSendRequest } from "@wegent/chat-core/runtime-task-api-types";
import type { RuntimeGuidanceAppliedPayload } from "@wegent/chat-core/runtime-stream-types";
import {
  localRuntimeAttachments,
  remoteAttachmentIds,
} from "@wegent/chat-core/runtime-attachments";

export interface RuntimeConversationQueuePort<Lifecycle = unknown> {
  send(
    message: RuntimePaneQueuedMessage,
  ): Promise<{ sent: boolean; error?: string | null; guided?: boolean }>;
  guide(
    message: RuntimePaneQueuedMessage,
  ): Promise<{ sent: boolean; error?: string | null }>;
  lifecycle(): Lifecycle;
  lifecycleChanged(previous: Lifecycle): boolean;
  isBusyError(error: string | null): boolean;
  sendFailedText: string;
  guidanceFailedText: string;
}

/** The same pending-message state machine is used in PC and browser side conversations. */
export class RuntimeConversationQueue<Lifecycle = unknown> {
  private messages = new Map<string, RuntimePaneQueuedMessage>();
  private snapshot?: RuntimePaneQueuedMessage[];
  // A queue of untouched drafts can hand off its immutable snapshot directly.
  private draftsOnly = true;
  private listeners = new Set<() => void>();
  private blocked = new Map<string, Lifecycle>();
  private awaitingNextTurn: { lifecycle: Lifecycle } | null = null;
  get size() {
    return this.messages.size;
  }
  getSnapshot = () => (this.snapshot ??= Array.from(this.messages.values()));
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private changed() {
    this.snapshot = undefined;
    if (!this.messages.size) this.draftsOnly = true;
    this.notify();
  }
  private notify() {
    this.listeners.forEach((listener) => listener());
  }
  enqueue(
    message: RuntimePaneQueuedMessage,
    blockedLifecycle?: { value: Lifecycle },
  ) {
    if (this.messages.has(message.id)) return;
    if (message.status !== "queued" || blockedLifecycle) this.draftsOnly = false;
    if (blockedLifecycle) this.blocked.set(message.id, blockedLifecycle.value);
    this.messages.set(message.id, message);
    this.changed();
  }
  moveQueuedTo(target: RuntimeConversationQueue<Lifecycle>) {
    if (this === target || !this.messages.size) return;
    if (this.draftsOnly && !target.messages.size) {
      target.messages = this.messages;
      target.snapshot = this.snapshot;
      this.messages = new Map();
    } else {
      let moved = false;
      let added = false;
      for (const [id, message] of this.messages) {
        if (message.status !== "queued") continue;
        this.messages.delete(id);
        this.blocked.delete(id);
        moved = true;
        if (target.messages.has(id)) continue;
        target.messages.set(id, message);
        added = true;
      }
      if (!moved) return;
      if (!added) return this.changed();
      target.snapshot = undefined;
    }
    // Either subscriber can synchronously read both queues.
    this.changed();
    target.notify();
  }
  take(id: string) {
    const message = this.messages.get(id);
    if (!message || message.status === "sending") return null;
    this.remove(id);
    return message;
  }
  revise(id: string, content?: string) {
    const message = this.messages.get(id);
    if (!message || message.status === "sending") return false;
    if (content !== undefined && !content.trim()) return false;
    this.blocked.delete(id);
    this.patch(id, {
      content: content ?? message.content,
      status: "queued",
      error: undefined,
    });
    return true;
  }
  cancel(id: string) {
    this.take(id);
  }
  async pump(port: RuntimeConversationQueuePort<Lifecycle>, busy: boolean) {
    // Observe active turns before they return to an identical idle snapshot.
    if (
      this.awaitingNextTurn &&
      port.lifecycleChanged(this.awaitingNextTurn.lifecycle)
    ) {
      this.awaitingNextTurn = null;
    }
    if (busy || this.getSnapshot().some((message) => message.status === "sending"))
      return;
    if (this.awaitingNextTurn) return;
    const message = this.getSnapshot().find((item) => item.status === "queued");
    if (!message) return;
    if (
      this.blocked.has(message.id) &&
      !port.lifecycleChanged(this.blocked.get(message.id) as Lifecycle)
    )
      return;
    await this.send(message.id, port);
  }
  async send(
    id: string,
    port: RuntimeConversationQueuePort<Lifecycle>,
  ): Promise<boolean> {
    const message = this.messages.get(id);
    if (
      !message ||
      this.awaitingNextTurn ||
      this.getSnapshot().some((item) => item.status === "sending")
    )
      return false;
    const lifecycleBeforeSend = port.lifecycle();
    this.awaitingNextTurn = { lifecycle: lifecycleBeforeSend };
    this.patch(id, {
      status: "sending",
      error: undefined,
      deliveryMode: "message",
    });
    try {
      const result = await port.send(message);
      if (result.sent) {
        if (result.guided) this.awaitingNextTurn = null;
        this.remove(id);
        return true;
      }
      this.awaitingNextTurn = null;
      this.rejectSend(
        id,
        result.error || port.sendFailedText,
        port,
        lifecycleBeforeSend,
      );
    } catch (cause) {
      this.awaitingNextTurn = null;
      this.rejectSend(
        id,
        cause instanceof Error ? cause.message : port.sendFailedText,
        port,
        lifecycleBeforeSend,
      );
    }
    return false;
  }
  async guide(
    id: string,
    port: RuntimeConversationQueuePort<Lifecycle>,
    busy: boolean,
  ): Promise<boolean> {
    if (!busy) return this.send(id, port);
    const message = this.messages.get(id);
    if (!message || message.status === "sending") return false;
    this.blocked.delete(id);
    this.patch(id, {
      status: "sending",
      deliveryMode: "guidance",
      error: undefined,
    });
    try {
      const result = await port.guide(message);
      if (result.sent) return true;
      this.fail(id, result.error || port.guidanceFailedText);
    } catch (cause) {
      this.fail(
        id,
        cause instanceof Error ? cause.message : port.guidanceFailedText,
      );
    }
    return false;
  }
  applyGuidance(payload: RuntimeGuidanceAppliedPayload) {
    const message = this.getSnapshot().find(
      (item) =>
        item.status === "sending" &&
        item.deliveryMode === "guidance" &&
        (payload.clientGuidanceId
          ? item.id === payload.clientGuidanceId
          : item.content === payload.message),
    );
    if (message) this.remove(message.id);
    return message ?? null;
  }
  reconcileGuidance(appliedMessageIds: ReadonlySet<string>) {
    for (const message of this.getSnapshot()) {
      if (
        message.deliveryMode === "guidance" &&
        appliedMessageIds.has(message.id)
      )
        this.remove(message.id);
    }
  }
  private patch(id: string, patch: Partial<RuntimePaneQueuedMessage>) {
    const message = this.messages.get(id);
    if (!message) return;
    this.draftsOnly = false;
    this.messages.set(id, { ...message, ...patch });
    this.changed();
  }
  private remove(id: string) {
    this.blocked.delete(id);
    if (this.messages.delete(id)) this.changed();
  }
  private fail(id: string, error: string) {
    this.blocked.delete(id);
    this.patch(id, {
      status: "failed",
      deliveryMode: undefined,
      notice: undefined,
      error,
    });
  }
  private rejectSend(
    id: string,
    error: string,
    port: RuntimeConversationQueuePort<Lifecycle>,
    lifecycleBeforeSend: Lifecycle,
  ) {
    if (port.isBusyError(error)) {
      if (port.lifecycleChanged(lifecycleBeforeSend)) this.blocked.delete(id);
      else this.blocked.set(id, lifecycleBeforeSend);
      this.patch(id, { status: "queued", error: undefined });
    } else {
      this.fail(id, error);
    }
  }
}

export function runtimeQueuedMessageRequest(
  context: Omit<RuntimeSendRequest, "message" | "clientUserMessageId">,
  message: RuntimePaneQueuedMessage,
): RuntimeSendRequest {
  const attachmentIds = remoteAttachmentIds(message.attachments ?? []);
  const attachments = localRuntimeAttachments(message.attachments ?? []);
  const modelId = message.modelId ?? context.modelId;
  const modelType = message.modelType ?? context.modelType;
  const modelOptions = message.modelOptions ?? context.modelOptions;
  return {
    ...context,
    // Public (undefined) is also captured intent, never inherited from a later pane.
    conversationContext: message.conversationContext,
    assistantPrompt: message.assistantPrompt,
    ...(message.origin ? { origin: message.origin } : {}),
    ...(message.cloudProjectId
      ? { cloudProjectId: message.cloudProjectId }
      : {}),
    ...(message.additionalContext
      ? { additionalContext: message.additionalContext }
      : {}),
    message: message.content,
    clientUserMessageId: message.id,
    ...(message.modelId
      ? { modelId: message.modelId, modelType: message.modelType }
      : {}),
    ...(message.modelOptions ? { modelOptions: message.modelOptions } : {}),
    ...(message.startNewSession !== undefined
      ? { startNewSession: message.startNewSession }
      : {}),
    ...(message.expectedThreadId !== undefined
      ? { expectedThreadId: message.expectedThreadId }
      : {}),
    ...(modelId
      ? {
          modelSelection: {
            modelName: modelId,
            modelType,
            options: modelOptions ?? {},
          },
        }
      : {}),
    ...(attachmentIds.length ? { attachmentIds } : {}),
    ...(attachments.length ? { attachments } : {}),
  };
}

export function isRuntimeQueueBusyError(
  error: string | null,
  localizedMessage: string,
): boolean {
  const normalized = error?.trim().toLowerCase();
  return (
    normalized?.includes("runtime task is already running") === true ||
    normalized === localizedMessage.trim().toLowerCase()
  );
}
