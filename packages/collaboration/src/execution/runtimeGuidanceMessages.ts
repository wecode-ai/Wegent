import { asyncQuestionReplies } from '@wegent/chat-core/runtime-user-input'
import type { RuntimeGuidanceAppliedPayload } from '@wegent/chat-core/runtime-stream-types'
import type { RuntimePaneQueuedMessage } from '@wegent/chat-core/conversation-queue'
import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import { persistAttachmentReferences } from '../composer/attachmentFiles'

export interface AppliedRuntimeGuidanceMessage extends WorkbenchMessage {
  role: 'user'
  status: 'done'
  createdAt: string
  runtimeGuidance: true
}

export function createOptimisticRuntimeGuidanceMessage(
  guidanceMessage: RuntimePaneQueuedMessage
): WorkbenchMessage & { role: 'user'; runtimeGuidance: true } {
  return {
    id: guidanceMessage.id,
    role: 'user',
    content: guidanceMessage.content,
    questionReplies: asyncQuestionReplies(guidanceMessage.requestUserInputResponse),
    ...(guidanceMessage.attachments && {
      attachments: persistAttachmentReferences(guidanceMessage.attachments),
    }),
    status: 'pending',
    createdAt: guidanceMessage.createdAt,
    runtimeGuidance: true,
    ...(guidanceMessage.runtimeGoalRequest && { runtimeGoalRequest: true }),
    ...(guidanceMessage.codeComments?.length && { codeComments: guidanceMessage.codeComments }),
  }
}

export function createAppliedRuntimeGuidanceMessage(
  guidanceMessage: RuntimePaneQueuedMessage,
  payload: RuntimeGuidanceAppliedPayload
): AppliedRuntimeGuidanceMessage {
  const appliedAtMs = Number.isFinite(payload.appliedAtMs) ? payload.appliedAtMs : Date.now()

  return {
    id: guidanceMessage.id,
    role: 'user',
    content: guidanceMessage.content,
    questionReplies: asyncQuestionReplies(guidanceMessage.requestUserInputResponse),
    ...(guidanceMessage.attachments && {
      attachments: persistAttachmentReferences(guidanceMessage.attachments),
    }),
    status: 'done',
    createdAt: new Date(appliedAtMs).toISOString(),
    runtimeGuidance: true,
    ...(payload.source && { source: payload.source }),
    ...(guidanceMessage.runtimeGoalRequest && { runtimeGoalRequest: true }),
    ...(guidanceMessage.codeComments?.length && { codeComments: guidanceMessage.codeComments }),
  }
}
