import type { Attachment } from './runtime'
import type { ModelOptions } from './models'
import type {
  RuntimeAdditionalContext,
  RuntimeExecutionState,
  RuntimeGoalCreateInput,
  RuntimeSendRequest,
  RuntimeTaskSummary,
} from './runtime-task-api-types'
import type { CodeCommentContext } from './code-comment'
import type { ProjectChatMention } from './project-chat'
export type QueuedMessageStatus = 'queued' | 'sending' | 'failed'
export type GuidanceMessageStatus = 'sending' | 'queued' | 'applied' | 'expired' | 'failed'

export function runtimeSnapshotTurnPhase(execution: RuntimeExecutionState) {
  if (execution.turnId) return 'streaming'
  return execution.phase === 'starting' ? 'awaiting' : 'idle'
}

export function isOtherRuntimeTurn(
  activeTurnId: string | null | undefined,
  eventTurnId: string | null | undefined
): boolean {
  return Boolean(activeTurnId && eventTurnId && activeTurnId !== eventTurnId)
}

/** A goal can keep the task busy between model turns. */
export function hasRuntimeGuidanceTarget(
  lifecycle:
    | {
        turn: { active: boolean }
        execution: { running: boolean }
        task?: Pick<RuntimeTaskSummary, 'executionState' | 'running'> | null
        goalStatus?: RuntimeTaskSummary['goalStatus']
      }
    | null
    | undefined
): boolean {
  return Boolean(
    lifecycle?.turn.active ||
    (!lifecycle?.task?.executionState &&
      lifecycle?.execution.running &&
      lifecycle.task?.running &&
      lifecycle.goalStatus !== 'active')
  )
}

export interface QueuedWorkbenchMessage {
  id: string
  content: string
  status: QueuedMessageStatus
  runtimeQueued?: boolean
  sequenceTransfer?: boolean
  sequenceTransferRevision?: number
  runtimeQueuePosition?: number | null
  runtimeTurnIdsBeforeStart?: string[]
  deliveryMode?: 'message' | 'guidance'
  awaitingTurnStart?: boolean
  awaitingGuidanceAcceptance?: boolean
  createdAt: string
  error?: string
  /** Why a message restored after a reload needs the user. Translated where it is shown. */
  restoreIssue?: 'unconfirmed' | 'attachment_missing'
  notice?: string
}

export interface RuntimePaneQueuedMessage extends QueuedWorkbenchMessage {
  /** Display only. The executor owns the original retry prompt and attachments. */
  handoffRetry?: { segmentId: string; firstTurnId: string }
  sequenceFollower?: boolean
  interactionId?: string
  attachments?: Attachment[]
  mentions?: ProjectChatMention[]
  displayContent?: string
  imageMarkupDraftText?: string
  codeComments?: CodeCommentContext[]
  appendAcceptedMessage?: boolean
  guidanceCorrection?: RuntimeSendRequest['guidanceCorrection']
  modelId?: string
  modelType?: RuntimeSendRequest['modelType']
  modelOptions?: ModelOptions
  startNewSession?: RuntimeSendRequest['startNewSession']
  expectedThreadId?: RuntimeSendRequest['expectedThreadId']
  runtimeGoalRequest?: boolean
  initialGoal?: RuntimeGoalCreateInput
  additionalContext?: RuntimeAdditionalContext
  cloudProjectId?: RuntimeSendRequest['cloudProjectId']
  origin?: RuntimeSendRequest['origin']
  conversationContext?: RuntimeSendRequest['conversationContext']
  assistantPrompt?: RuntimeSendRequest['assistantPrompt']
  requestUserInputResponse?: RuntimeSendRequest['requestUserInputResponse']
}

export interface GuidanceWorkbenchMessage {
  id: string
  content: string
  status: GuidanceMessageStatus
  createdAt: string
  error?: string
}

export function canReorderQueuedMessage(message: QueuedWorkbenchMessage): boolean {
  return (
    message.status === 'queued' && !message.runtimeQueued && !message.awaitingGuidanceAcceptance
  )
}

export function reorderLocalQueuedMessages<Message extends QueuedWorkbenchMessage>(
  messages: Message[],
  sourceId: string,
  targetId: string
): Message[] {
  const local = messages.filter(canReorderQueuedMessage)
  const source = local.findIndex(message => message.id === sourceId)
  const target = local.findIndex(message => message.id === targetId)
  if (source < 0 || target < 0 || source === target) return messages
  const [moved] = local.splice(source, 1)
  local.splice(target, 0, moved)
  let next = 0
  return messages.map(message => (canReorderQueuedMessage(message) ? local[next++] : message))
}
