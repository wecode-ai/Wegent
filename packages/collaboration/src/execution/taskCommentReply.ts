import type { ProjectChatMessage, ProjectChatClient } from '../../../chat-core/src/project-chat'
import type { RuntimeTaskAddress } from '../../../chat-core/src/runtime'
import type { RuntimePaneQueuedMessage } from '../../../chat-core/src/conversation-queue'
import { remoteAttachmentIds } from '../../../chat-core/src/runtime-attachments'
import { sendProjectComment } from './projectComment'

export { isCommentOnly } from './projectComment'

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
    const text =
      !triggerMessageId && input.prepareComment
        ? await input.prepareComment(input.reply.content, attachments)
        : input.reply.content
    await sendProjectComment({
      client: input.client,
      projectId: input.projectId,
      taskId: input.taskId,
      clientMessageId: input.reply.id,
      persistedMessageId: triggerMessageId,
      sendFailedText: input.sendFailedText,
      text,
      mentions: input.reply.mentions,
      replyToMessageId: input.rootMessageId,
      externalAgentId: input.externalAgentId,
      humanRequestId: input.humanRequestId,
      attachmentIds: remoteAttachmentIds(attachments),
      onPersisted(message) {
        triggerMessageId = message.messageId
        input.onPersisted?.(message)
      },
      onMessages: input.onMessages,
    })
    return { ok: true, persisted: true }
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : input.sendFailedText
    input.onError(error)
    return { ok: false, persisted: !!triggerMessageId, error }
  }
}
