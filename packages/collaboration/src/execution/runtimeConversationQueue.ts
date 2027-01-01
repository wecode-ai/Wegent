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
  private incomplete = new WeakSet<RuntimePaneQueuedMessage>()
  // Preserve admission order independently of preparation completion order.
  private waiting = new Set<string>()
  private delivering = new Set<string>()
  private snapshot?: RuntimePaneQueuedMessage[];
  // A queue of untouched drafts can hand off its immutable snapshot directly.
  private draftsOnly = true;
  private listeners = new Set<() => void>();
  private blocked = new Map<string, Lifecycle>();
  private awaitingNextTurn: { lifecycle: Lifecycle } | null = null;
  get size() {
    return this.messages.size;
  }
  get hasQueuedMessage() {
    // A turn can finish before the sending message receives its acknowledgement.
    return this.waiting.size > this.delivering.size
  }
  get(id: string) {
    return this.messages.get(id)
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
  private put(message: RuntimePaneQueuedMessage) {
    const { id, status } = message
    if (status === 'sending' || this.incomplete.has(message)) this.draftsOnly = false
    this.messages.set(id, message)
    if (status === 'failed') this.waiting.delete(id)
    else this.waiting.add(id)
    if (status === 'sending' && !this.incomplete.has(message)) this.delivering.add(id)
    else this.delivering.delete(id)
  }
  enqueue(
    message: RuntimePaneQueuedMessage,
    blockedLifecycle?: { value: Lifecycle },
  ) {
    if (this.messages.has(message.id)) return;
    if (blockedLifecycle) {
      this.draftsOnly = false
      this.blocked.set(message.id, blockedLifecycle.value)
    }
    this.put(message)
    this.changed();
  }
  // Reserve the original position while required content is prepared. The queue
  // cannot deliver, edit or move the incomplete message, even after a remount.
  beginPreparation(message: RuntimePaneQueuedMessage, notice: string) {
    const pending: RuntimePaneQueuedMessage = { ...message, status: 'sending', notice }
    this.incomplete.add(pending)
    this.enqueue(pending)
    return (prepared?: Pick<RuntimePaneQueuedMessage, 'content' | 'status' | 'error'>) => {
      if (this.messages.get(message.id) !== pending) return
      if (!prepared) return this.remove(message.id)
      const completed = { ...message, ...prepared, id: pending.id }
      if (completed.status === 'failed') this.incomplete.add(completed)
      this.put(completed)
      this.changed()
    }
  }
  canDeliver = (id: string) => {
    const message = this.messages.get(id)
    return !!message && !this.incomplete.has(message)
  }
  // Bind unsent drafts to the opened chat. Failed drafts stay editable and out of the pump.
  moveDraftsTo(target: RuntimeConversationQueue<Lifecycle>) {
    if (this === target || !this.messages.size) return;
    if (this.draftsOnly && !target.messages.size) {
      target.messages = this.messages;
      target.waiting = this.waiting
      this.waiting = new Set()
      target.snapshot = this.snapshot;
      this.messages = new Map();
    } else {
      let moved = false;
      let added = false;
      for (const [id, message] of this.messages) {
        if (message.status === 'sending') continue
        this.messages.delete(id);
        this.waiting.delete(id)
        this.blocked.delete(id);
        moved = true;
        if (target.messages.has(id)) continue;
        if (this.incomplete.has(message)) target.incomplete.add(message)
        target.put(message)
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
    if (!message || message.status === 'sending' || this.incomplete.has(message)) return false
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
    if (busy || this.awaitingNextTurn || this.delivering.size) return
    const id = this.waiting.values().next().value
    if (id === undefined) return
    if (
      this.blocked.has(id) &&
      !port.lifecycleChanged(this.blocked.get(id) as Lifecycle)
    )
      return;
    await this.send(id, port)
  }
  async send(
    id: string,
    port: RuntimeConversationQueuePort<Lifecycle>,
    mode: 'ordered' | 'interrupt' = 'ordered'
  ): Promise<boolean> {
    const message = this.messages.get(id);
    if (!message || this.awaitingNextTurn || this.delivering.size || this.incomplete.has(message))
      return false
    if (mode === 'ordered' && message.status === 'queued' && id !== this.waiting.values().next().value)
      return false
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
    if (!message || message.status === 'sending' || this.incomplete.has(message)) return false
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
    this.put({ ...message, ...patch })
    this.changed();
  }
  private remove(id: string) {
    this.blocked.delete(id);
    this.waiting.delete(id)
    this.delivering.delete(id)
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
