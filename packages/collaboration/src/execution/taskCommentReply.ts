import type { ProjectChatMessage, ProjectChatClient } from '../../../chat-core/src/project-chat'
import type { RuntimeTaskAddress } from '../../../chat-core/src/runtime'
import type { RuntimePaneQueuedMessage } from '../../../chat-core/src/conversation-queue'
import { remoteAttachmentIds } from '../../../chat-core/src/runtime-attachments'

export function isCommentOnly(message: ProjectChatMessage) {
  return message.metadata?.execution_dispatch === 'comment_only'
}

export interface TaskReplyCard {
  root: ProjectChatMessage
  replies: ProjectChatMessage[]
}
export interface TaskCardDispatchResult {
  ok: boolean
  persisted: boolean
  error?: string
}
export function cardSessionAddress(card: TaskReplyCard): RuntimeTaskAddress | null {
  const message = [card.root, ...card.replies]
    .filter(
      message =>
        message.sender.type === 'agent' &&
        message.runtimeAddress?.deviceId &&
        message.runtimeAddress.taskId
    )
    .at(-1)
  return message?.runtimeAddress ?? null
}
/** Server-owned comment continuation, shared by Issue composers and the global inbox. */
export async function dispatchTaskCommentReply(input: {
  client: Pick<ProjectChatClient, 'send' | 'executeTaskComment'>
  projectId: string
  taskId: string
  rootMessageId: string
  externalAgentId?: string
  reply: RuntimePaneQueuedMessage
  humanRequestId?: string
  /** Resume execution after an acknowledged reply without publishing it again. */
  persistedMessageId?: string
  prepareComment?(
    text: string,
    attachments: NonNullable<RuntimePaneQueuedMessage['attachments']>
  ): Promise<string>
  onMessages(messages: ProjectChatMessage[]): void
  onPersisted?(message: ProjectChatMessage): void
  onError(error: string): void
  sendFailedText: string
}): Promise<TaskCardDispatchResult> {
  let triggerMessageId = input.persistedMessageId
  try {
    if (!input.reply.content.trim() || !input.client.executeTaskComment)
      throw new Error(input.sendFailedText)
    const attachments = input.reply.attachments ?? []
    if (!triggerMessageId) {
      const text = input.prepareComment
        ? await input.prepareComment(input.reply.content, attachments)
        : input.reply.content
      const message = await input.client.send({
        projectId: input.projectId,
        taskId: input.taskId,
        clientMessageId: input.reply.id,
        text,
        mentions: (input.reply.mentions ?? []).filter(
          mention =>
            mention.type === 'user' ||
            (mention.type === 'agent' && mention.id === input.externalAgentId)
        ),
        replyToMessageId: input.rootMessageId,
        model: null,
      })
      if (!message.messageId) throw new Error(input.sendFailedText)
      triggerMessageId = message.messageId
      input.onPersisted?.(message)
      input.onMessages([message])
      if (isCommentOnly(message)) return { ok: true, persisted: true }
    }
    input.onMessages(
      await input.client.executeTaskComment({
        ...(input.humanRequestId ? { humanRequestId: input.humanRequestId } : {}),
        projectId: input.projectId,
        taskId: input.taskId,
        triggerMessageId,
        attachmentIds: remoteAttachmentIds(attachments),
      })
    )
    return { ok: true, persisted: true }
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : input.sendFailedText
    input.onError(error)
    return { ok: false, persisted: !!triggerMessageId, error }
  }
}
