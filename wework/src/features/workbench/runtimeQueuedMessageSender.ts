import { asyncQuestionReplies } from '@wegent/chat-core/runtime-user-input'
import i18n from '@/i18n'
import { confirmsRuntimeHandoff } from '@/api/runtimeRequest'
import { localRuntimeAttachments, remoteAttachmentIds } from '@/lib/runtime-attachments'
import {
  markRuntimeTerminalAdditionalContextDelivered,
  readRuntimeTerminalAdditionalContext,
} from '@/lib/runtime-terminal-context'
import type {
  HandoffTargetPayload,
  RuntimeGoalCreateInput,
  RuntimeSendRequest,
  RuntimeSendResponse,
  RuntimeTaskAddress,
} from '@/types/api'
import type { RuntimePaneQueuedMessage, WorkbenchMessage } from '@/types/workbench'
import {
  appendAcceptedRuntimeConversationMessage,
  appendOptimisticRuntimeConversationGuidance,
  beginRuntimeConversationOperation,
  cacheRuntimeConversationQueuedMessages,
  getRuntimeConversationHandoffSegments,
  getRuntimeConversationQueuedMessages,
  getRuntimeConversationTurnIds,
  runtimeConversationMessageHasStartedTurn,
} from './runtimeConversationCache'
import { retryMessageId } from './runtimeHandoffIndex'
import type { RuntimeTaskLifecycleSnapshot } from './runtimeTaskLifecycle/types'
import { isStartupFailureFor } from './runtimeTaskLifecycle/projection'
import type { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle/RuntimeTaskLifecycleStore'
import { createRuntimeUserMessage } from './runtimeUserMessage'
import type { RuntimePaneActionOptions } from './workbenchContextTypes'
import { logRuntimeQueueStage } from './runtimeQueueDiagnostics'

export interface RuntimeQueuedMessageSenderDependencies {
  lifecycleStore: Pick<RuntimeTaskLifecycleStore, 'getTask'>
  sendRuntimePaneMessage: (
    request: RuntimeSendRequest,
    options?: RuntimePaneActionOptions
  ) => Promise<boolean>
}

export interface RuntimeHandoffSubmission {
  target: HandoffTargetPayload
  onAccepted: (address: RuntimeTaskAddress) => void
}

export interface SendRuntimeQueuedMessageOptions {
  isCurrent?: () => boolean
  appendAcceptedMessage?: boolean
  onError?: (error: string) => void
  initialGoal?: RuntimeGoalCreateInput | null
  silentBusyRetry?: boolean
  handoff?: RuntimeHandoffSubmission
}

export interface RuntimeQueuedMessageSendResult {
  accepted: boolean
  queued: boolean
  sequenceQueued?: boolean
  sequenceRevision?: number
  queuePosition?: number | null
  guidanceTurnId?: string
}

export function createRuntimeQueuedUserMessage(
  message: RuntimePaneQueuedMessage
): WorkbenchMessage & { role: 'user' } {
  const user = createRuntimeUserMessage(
    message.displayContent ?? message.content,
    message.attachments,
    {
      id: message.id,
      createdAt: message.createdAt,
      runtimeGoalRequest: message.runtimeGoalRequest,
      codeComments: message.codeComments,
    }
  )
  return { ...user, questionReplies: asyncQuestionReplies(message.requestUserInputResponse) }
}

export async function sendRuntimeQueuedMessage(
  address: RuntimeTaskAddress,
  message: RuntimePaneQueuedMessage,
  { lifecycleStore, sendRuntimePaneMessage }: RuntimeQueuedMessageSenderDependencies,
  options: SendRuntimeQueuedMessageOptions = {}
): Promise<RuntimeQueuedMessageSendResult> {
  const operation = options.isCurrent ? null : beginRuntimeConversationOperation(address)
  const isCurrent = options.isCurrent ?? operation!.isCurrent
  const appendAcceptedMessage = options.appendAcceptedMessage ?? message.appendAcceptedMessage
  try {
    if (!isCurrent()) return { accepted: false, queued: false }
    const messageAttachments = message.attachments ?? []
    const attachmentIds = remoteAttachmentIds(messageAttachments)
    const attachments = localRuntimeAttachments(messageAttachments)
    const terminalContext = readRuntimeTerminalAdditionalContext(address)
    const additionalContext = { ...message.additionalContext, ...terminalContext }
    const turnIdsBeforeSend =
      appendAcceptedMessage === false ? null : getRuntimeConversationTurnIds(address)
    let queued = false
    let sequenceQueued = false
    let sequenceRevision: number | undefined
    let queuePosition: number | null | undefined
    let guidanceTurnId: string | undefined
    let handoffReceipt: RuntimeSendResponse | undefined
    const accepted = await sendRuntimePaneMessage(
      {
        address,
        message: message.content,
        clientUserMessageId: message.id,
        ...(message.guidanceCorrection ? { guidanceCorrection: message.guidanceCorrection } : {}),
        ...(message.requestUserInputResponse
          ? { requestUserInputResponse: message.requestUserInputResponse }
          : {}),
        ...(message.modelId ? { modelId: message.modelId, modelType: message.modelType } : {}),
        ...(message.modelOptions ? { modelOptions: message.modelOptions } : {}),
        ...(message.startNewSession !== undefined
          ? { startNewSession: message.startNewSession }
          : {}),
        ...(message.expectedThreadId !== undefined
          ? { expectedThreadId: message.expectedThreadId }
          : {}),
        ...(options.initialGoal ? { initialGoal: options.initialGoal } : {}),
        ...(options.handoff ? { handoffTarget: options.handoff.target } : {}),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(Object.keys(additionalContext).length > 0 ? { additionalContext } : {}),
        ...(message.cloudProjectId ? { cloudProjectId: message.cloudProjectId } : {}),
        ...(message.origin ? { origin: message.origin } : {}),
      },
      {
        isCurrent,
        onError: error => {
          if (isCurrent()) options.onError?.(error)
        },
        onQueued: response => {
          if (!isCurrent()) return
          queued = true
          sequenceQueued = response.sequenceQueued === true
          if (typeof response.sequenceRevision === 'number') {
            sequenceRevision = response.sequenceRevision
          }
          queuePosition = response.queuePosition
        },
        onAccepted: response => {
          if (response.guidanceId) guidanceTurnId = response.turnId ?? response.turn_id
          if (options.handoff) handoffReceipt = response
        },
        silentBusyRetry: options.silentBusyRetry,
      }
    )
    if (!isCurrent()) return { accepted: false, queued: false }
    // A segment receipt confirms the switch even when the executor has no free slot.
    // An uncommitted message sequence has no such receipt.
    if (
      accepted &&
      options.handoff &&
      handoffReceipt &&
      confirmsRuntimeHandoff(
        handoffReceipt,
        address.taskId,
        options.handoff.target,
        lifecycleStore.getTask(address)?.task?.activeSegmentId
      )
    ) {
      options.handoff.onAccepted(address)
    }
    if (accepted && guidanceTurnId) {
      if (appendAcceptedMessage !== false) {
        appendOptimisticRuntimeConversationGuidance(address, guidanceTurnId, message)
      }
    } else if (accepted && !queued && turnIdsBeforeSend !== null) {
      logRuntimeQueueStage(address, 'queue-send-writeback', {
        messageId: message.id,
        runtimeQueued: false,
        lifecyclePresent: lifecycleStore.getTask(address) !== null,
      })
      appendAcceptedRuntimeConversationMessage(
        address,
        createRuntimeQueuedUserMessage(message),
        lifecycleStore.getTask(address)?.turn.id ?? null,
        turnIdsBeforeSend
      )
    }
    if (accepted) markRuntimeTerminalAdditionalContextDelivered(terminalContext)
    return {
      accepted,
      queued,
      ...(sequenceQueued ? { sequenceQueued, sequenceRevision } : {}),
      ...(queued ? { queuePosition } : {}),
      ...(guidanceTurnId ? { guidanceTurnId } : {}),
    }
  } finally {
    operation?.dispose()
  }
}

export function isPendingHandoffRetry(
  address: RuntimeTaskAddress,
  message: RuntimePaneQueuedMessage,
  lifecycle: RuntimeTaskLifecycleSnapshot | null
): boolean {
  const active = getRuntimeConversationHandoffSegments(address).active
  return Boolean(
    active &&
    message.handoffRetry &&
    active.taskId === address.taskId &&
    active.segmentId === message.handoffRetry.segmentId &&
    (lifecycle?.task?.activeSegmentId == null ||
      lifecycle.task.activeSegmentId === active.segmentId) &&
    active.firstTurnId === message.handoffRetry.firstTurnId &&
    retryMessageId(active) === message.id &&
    active.endedAt == null &&
    (active.executionState === 'pending_launch' || active.executionState === 'running') &&
    !active.nativeSessionId &&
    !lifecycle?.execution.running &&
    !lifecycle?.turn.id &&
    lifecycle?.turn.latestId !== active.firstTurnId &&
    !isStartupFailureFor(lifecycle?.task ?? null, message.id) &&
    !runtimeConversationMessageHasStartedTurn(address, message.id)
  )
}

export function retainQueuedHandoffRetry(
  lifecycleStore: RuntimeTaskLifecycleStore,
  address: RuntimeTaskAddress,
  id: string,
  handoffRetry: NonNullable<RuntimePaneQueuedMessage['handoffRetry']>,
  queuePosition?: number | null
) {
  const message: RuntimePaneQueuedMessage = {
    id,
    handoffRetry,
    content: i18n.t('workbench.handoff_retry_button'),
    status: 'queued',
    createdAt: new Date().toISOString(),
    // The native start supplies the user row. No local turn needs to be rebound.
    runtimeTurnIdsBeforeStart: [],
  }
  if (!isPendingHandoffRetry(address, message, lifecycleStore.getTask(address))) return
  lifecycleStore.sendQueued(address, queuePosition, id)
  retainRuntimeQueuedMessage(address, message, queuePosition)
}

export function retainRuntimeQueuedMessage(
  address: RuntimeTaskAddress,
  message: RuntimePaneQueuedMessage,
  queuePosition?: number | null
): void {
  const retainedMessage: RuntimePaneQueuedMessage = {
    ...message,
    status: 'queued',
    runtimeQueued: true,
    runtimeQueuePosition: queuePosition,
    runtimeTurnIdsBeforeStart: message.runtimeTurnIdsBeforeStart ?? [
      ...getRuntimeConversationTurnIds(address),
    ],
    deliveryMode: undefined,
    awaitingTurnStart: undefined,
    error: undefined,
    notice: undefined,
  }
  const messages = getRuntimeConversationQueuedMessages(address)
  const nextMessages = messages.some(item => item.id === message.id)
    ? messages.map(item => (item.id === message.id ? retainedMessage : item))
    : [...messages, retainedMessage]
  cacheRuntimeConversationQueuedMessages(address, nextMessages)
}
