import { type PluginTrialGuide } from '@wegent/chat-core/composer-plugin-trial'
import type { MessageQuoteDraft } from '@/features/todo/standInMessageQuote'
import { includeDraftAttachmentGroup } from '@wegent/collaboration/composer'
import {
  attachExternalApproval,
  type ExternalApproval,
} from '@/features/todo/standInExternalApproval'
import { runtimePaneQueue } from './runtimePaneQueues'
import { pendingRequestUserInputPayload } from '@/components/layout/requestUserInputOverlay'
import type { ChatSubmitOptions } from '@/components/chat/ChatInput'
import {
  composeImageMarkupMessage,
  hasImageMarkupComments,
} from '@/components/chat/image-preview/imageEdit'
import type { RuntimePaneSendOptions } from '../workbenchPaneSessionTypes'
import type { useWorkbenchAttachments } from '@/features/workbench/useWorkbenchAttachments'
import { selectedModelExecutionFields } from '@/features/workbench/runtimeModelSelection'
import { isRuntimeTaskBusyError } from '@/features/workbench/runtimePaneStatus'
import {
  appendAcceptedRuntimeConversationMessage,
  applyRuntimeConversationAction,
  getRuntimeConversationMessages,
  getRuntimeConversationTurnIds,
  removeRuntimeConversationTurn,
} from '@/features/workbench/runtimeConversationCache'
import { localRuntimeAttachments, remoteAttachmentIds } from '@/lib/runtime-attachments'
import { appendConversationMentionContext } from '@/lib/conversation-mentions'
import { appendAssistantExecutionMentionContext } from '@/lib/assistant-execution-mention-context'
import { formatOperationError } from '@/lib/operation-error'
import { isImageAttachment, persistAttachmentReferences } from '@/lib/attachments'
import { runtimeGoalCreateInput } from '@/lib/runtime-goal'
import { createRuntimeUserMessage } from '@/features/workbench/runtimeUserMessage'
import type {
  Attachment,
  ProjectWithTasks,
  RuntimeSendRequest,
  RuntimeSendResponse,
  RuntimeTaskAddress,
} from '@/types/api'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import type { Dispatch, SetStateAction } from 'react'
import type { TFunction } from 'i18next'

import type { WorkbenchPaneContextValue } from '@/features/workbench/workbenchContextTypes'
import type { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle'

import type { TemporaryChatPanelProps } from './temporaryChatPanelTypes'
import type { TemporaryChatSessionCommands } from './temporaryChatSession'

interface TemporaryChatSendContext extends Pick<
  WorkbenchPaneContextValue,
  | 'createTemporaryRuntimeTask'
  | 'sendRuntimePaneGuidance'
  | 'sendRuntimePaneMessage'
  | 'interruptAndSendRuntimePaneMessage'
> {
  address: RuntimeTaskAddress | null
  opening?: boolean
  source: RuntimeTaskAddress | null
  nativeFork?: boolean
  active: boolean
  readOnly: boolean
  nativeConversation: boolean
  isAssistantView?: boolean
  draft: TemporaryChatPanelProps['draft']
  historySource: TemporaryChatPanelProps['historySource']
  scopedHistory: { available: boolean }
  paneStatus: { isBusy: boolean }
  taskModelIdentityPending: boolean
  sendConversationMessage(
    message: RuntimePaneQueuedMessage,
    interrupt?: boolean
  ): Promise<{ sent: boolean; error: string | null }>
  t: TFunction<'common'>
  goalDraftActive: boolean
  createTask: TemporaryChatPanelProps['createTask']
  lifecycleStore: RuntimeTaskLifecycleStore
  currentProject: ProjectWithTasks | null
  input: string
  busy: boolean
  conversationQueue: ReturnType<typeof runtimePaneQueue>
  queuePort: Parameters<ReturnType<typeof runtimePaneQueue>['send']>[1]
  instanceId: string
  attachmentSelection: Pick<
    ReturnType<typeof useWorkbenchAttachments>,
    'attachments' | 'resetAttachments' | 'captureAttachmentsForScope' | 'mergeAttachmentsForScope'
  >
  selectedModelFields: ReturnType<typeof selectedModelExecutionFields>
  temporaryExecutionModel?: ReturnType<typeof selectedModelExecutionFields>
  runtimeContext: TemporaryChatPanelProps['runtimeContext']
  sendQueuedMessageAsGuidance(
    message: RuntimePaneQueuedMessage,
    forceActiveTurn?: boolean
  ): Promise<boolean>
  sendEphemeral: boolean
  canSendWithCurrentModel(): boolean
  sessionStartFields: Pick<RuntimeSendRequest, 'startNewSession' | 'expectedThreadId'>
  replaceConversation?: RuntimeTaskAddress
  updateAddress(address: RuntimeTaskAddress | null): void
  setInput: TemporaryChatSessionCommands['setInput']
  setError: TemporaryChatSessionCommands['setError']
  setTrialGuide: Dispatch<SetStateAction<PluginTrialGuide | null>>
  setSending: TemporaryChatSessionCommands['setSending']
  setMessages: TemporaryChatSessionCommands['setMessages']
  setAddress(address: RuntimeTaskAddress): void
  setGoalDraftActive: Dispatch<SetStateAction<boolean>>
  setAcceptedSourceMessageIds: TemporaryChatSessionCommands['setAcceptedSourceMessageIds']
  sessionCommands: TemporaryChatSessionCommands
  readDraftRevision(): number
  takeExternalApproval?(): ExternalApproval | undefined
  quoteDraft?: MessageQuoteDraft
  onValidatedSubmit?(): void
  onValidSubmit?(): void
  onComposerMessageAdmitted?(id: string): void
}

const draftsWithImages = new WeakMap<readonly Attachment[], boolean>()

// Both the buffered editor and the sender must see edits made by a remounted editor.
export function createTemporaryChatDraftRevision(
  session: TemporaryChatSessionCommands,
  quote: MessageQuoteDraft | undefined,
  readAttachments: ReturnType<typeof useWorkbenchAttachments>['getSnapshot']
) {
  let revision = 0
  let previous:
    | { edits: number; quote: number; files: ReturnType<typeof readAttachments> }
    | undefined
  return () => {
    const edits = session.getDraftEditVersion()
    const source = quote?.revision() ?? 0
    const files = readAttachments()
    if (
      !previous ||
      edits !== previous.edits ||
      source !== previous.quote ||
      files !== previous.files
    ) {
      previous = { edits, quote: source, files }
      revision += 1
    }
    return revision
  }
}

export function temporaryChatRequiresText(
  goalDraftActive: boolean,
  attachments: readonly Attachment[]
) {
  if (goalDraftActive || !attachments.length) return true
  let hasImage = draftsWithImages.get(attachments)
  if (hasImage === undefined) {
    hasImage = attachments.some(isImageAttachment)
    draftsWithImages.set(attachments, hasImage)
  }
  return !hasImage
}

export async function sendTemporaryChatMessage(
  context: TemporaryChatSendContext,
  valueOverride?: string,
  options: ChatSubmitOptions &
    Pick<RuntimePaneSendOptions, 'standaloneAttachments' | 'draftAttachmentSourceId'> = {}
): Promise<boolean> {
  const {
    address,
    active,
    readOnly,
    nativeConversation,
    isAssistantView,
    draft,
    historySource,
    scopedHistory,
    paneStatus,
    sendConversationMessage,
    t,
    goalDraftActive,
    createTask,
    lifecycleStore,
    createTemporaryRuntimeTask,
    currentProject,
    input,
    busy,
    conversationQueue,
    queuePort,
    instanceId,
    attachmentSelection,
    temporaryExecutionModel,
    runtimeContext,
    sendQueuedMessageAsGuidance,
    sendRuntimePaneMessage,
    interruptAndSendRuntimePaneMessage,
    source,
    sendEphemeral,
    canSendWithCurrentModel,
    updateAddress,
    setInput,
    setError,
    setTrialGuide,
    setSending,
    setMessages,
    setAddress,
    setGoalDraftActive,
    setAcceptedSourceMessageIds,
    sessionCommands,
  } = context

  if (runtimeContext?.conversationContext === 'private_discussion') {
    console.debug('[runtime-v2] private conversation submit', {
      taskId: address?.taskId,
      active,
      readOnly,
      historyAvailable: !historySource || scopedHistory.available,
      nativeSubmissionPending: sessionCommands.nativeSubmissionPending(),
      modelIdentityPending: context.taskModelIdentityPending,
    })
  }
  if (!active || readOnly || !sessionCommands.isCurrent()) return false
  const draftValue = valueOverride ?? input
  const draftText = draftValue.trim()
  // A session command does not submit any part of the composer's pending context.
  const compact = draftText === '/compact' && !options.standaloneAttachments
  const standaloneAttachments = compact ? [] : options.standaloneAttachments
  const { selectedModelFields, sessionStartFields, replaceConversation } = compact
    ? { selectedModelFields: {}, sessionStartFields: {}, replaceConversation: undefined }
    : context
  const standalone = standaloneAttachments !== undefined
  const quoteDraft = standalone ? undefined : context.quoteDraft
  if (quoteDraft?.invalid()) return false
  if (
    !draftText &&
    (standalone
      ? !standaloneAttachments.length
      : temporaryChatRequiresText(goalDraftActive, attachmentSelection.attachments))
  )
    return false
  if (historySource && !scopedHistory.available) return false
  if (nativeConversation && address && sessionCommands.nativeSubmissionPending()) return false
  if (!canSendWithCurrentModel()) return false
  context.onValidatedSubmit?.()
  if (!standalone) context.onValidSubmit?.()
  setError(null)
  const transactionalDraft =
    !standalone && nativeConversation && address && !context.opening && !replaceConversation
      ? draft?.beginSubmission
      : undefined
  const submittedQuote = quoteDraft?.take()
  let quote = typeof submittedQuote === 'string' ? submittedQuote : ''
  if (!standalone && !transactionalDraft) setInput('')
  if (!standalone) setTrialGuide(null)

  const currentAttachments = standaloneAttachments
    ? includeDraftAttachmentGroup({
        submittedAttachments: standaloneAttachments,
        draftAttachments: attachmentSelection.attachments,
        sourceAttachmentId: options.draftAttachmentSourceId,
      })
    : attachmentSelection.captureAttachmentsForScope(instanceId)
  const { content, attachments: messageAttachments } = composeImageMarkupMessage(
    draftText,
    currentAttachments
  )
  // Only the new draft can introduce execution and conversation references.
  const externalApproval = standalone ? undefined : context.takeExternalApproval?.()
  const reply = externalApproval
    ? attachExternalApproval(content, externalApproval, t('standIn.external.summary'))
    : content
  const composeMessage = () => (quote ? [quote, reply].filter(Boolean).join('\n\n') : reply)
  const draftAttachments = persistAttachmentReferences(currentAttachments)
  if (!standalone) attachmentSelection.resetAttachments()
  const submittedRevision = context.readDraftRevision()
  const restoreSubmittedDraft = () => {
    // Check once before restoring any part of the draft. Each write can change its revision.
    if (standalone || !sessionCommands.isCurrent()) return false
    if (context.readDraftRevision() !== submittedRevision) return false
    if (quote) quoteDraft?.replace(quote)
    if (!transactionalDraft) setInput(draftValue)
    attachmentSelection.mergeAttachmentsForScope(instanceId, draftAttachments)
    return true
  }
  const initialGoal =
    !standalone && goalDraftActive
      ? runtimeGoalCreateInput({
          objective: draftText,
          status: 'active',
          tokenBudget: null,
        })
      : undefined
  const referenceContext = appendConversationMentionContext(
    draftText,
    runtimeContext?.additionalContext
  )
  const additionalContext = isAssistantView
    ? appendAssistantExecutionMentionContext(draftText, referenceContext)
    : referenceContext
  const submissionContext = {
    ...runtimeContext,
    ...(additionalContext ? { additionalContext } : {}),
  }
  const queuedMessage: RuntimePaneQueuedMessage = {
    id: `queued-side-chat-${crypto.randomUUID()}`,
    content: composeMessage(),
    status: 'queued',
    createdAt: new Date().toISOString(),
    attachments: draftAttachments,
    ...(hasImageMarkupComments(currentAttachments) ? { imageMarkupDraftText: draftText } : {}),
    ...selectedModelFields,
    ...sessionStartFields,
    ...submissionContext,
  }
  let submission: ReturnType<NonNullable<typeof transactionalDraft>> | undefined
  if (transactionalDraft) {
    try {
      submission = transactionalDraft(draftValue)
      queuedMessage.id = submission.clientMessageId
    } catch (cause) {
      setError(formatOperationError(cause, t('workbench.project_chat_send_failed')))
      restoreSubmittedDraft()
      return false
    }
  }
  const preparing = submittedQuote instanceof Promise
  const notifyAdmission = () => {
    if (!standalone) context.onComposerMessageAdmitted?.(queuedMessage.id)
  }
  const enqueue = () => {
    if (preparing) return
    conversationQueue.enqueue(queuedMessage)
    notifyAdmission()
  }
  if (preparing) {
    const finish = conversationQueue.beginPreparation(queuedMessage, t('standIn.quote_preparing'))
    const retainFailedReply = (error: string) => {
      finish({ content: queuedMessage.content, status: 'failed', error })
      // The queue owns the reply. Rejecting it would also restore the old editor's draft.
      return true
    }
    notifyAdmission()
    const result = await submittedQuote
    if (typeof result !== 'string') {
      submission?.release()
      if (!restoreSubmittedDraft()) return retainFailedReply(t('standIn.quote_' + result.error))
      finish()
      quoteDraft?.replace(result)
      return false
    }
    quote = result
    queuedMessage.content = composeMessage()
    if (replaceConversation && !sessionCommands.isCurrent()) {
      return retainFailedReply(t('workbench.project_chat_send_failed'))
    }
    finish(replaceConversation ? undefined : queuedMessage)
    if (!sessionCommands.isCurrent()) {
      submission?.clearIfUnchanged()
      submission?.release()
      return true
    }
  }
  if (context.opening || (!address && sessionCommands.nativeSubmissionPending())) {
    // An optimistic address can change or disappear. Keep one ordered draft
    // queue until creation confirms the task that may consume it.
    enqueue()
    return true
  }
  if (nativeConversation && address && !replaceConversation) {
    sessionCommands.setNativeSubmissionPending(true)
    setSending(true)
    try {
      const guideCurrentTurn =
        !externalApproval &&
        !queuedMessage.startNewSession &&
        paneStatus.isBusy &&
        options.guideWhenBusy
      enqueue()
      const interrupt =
        !queuedMessage.startNewSession && paneStatus.isBusy && options.interruptWhenBusy
      const sent = guideCurrentTurn
        ? await conversationQueue.guide(queuedMessage.id, queuePort, true)
        : await conversationQueue.send(
            queuedMessage.id,
            { ...queuePort, send: pending => sendConversationMessage(pending, Boolean(interrupt)) },
            interrupt ? 'interrupt' : 'ordered'
          )
      const pending = conversationQueue.get(queuedMessage.id)
      if (!sent && pending?.status !== 'queued') {
        setError(pending?.error || t('workbench.project_chat_send_failed'))
        const restored = restoreSubmittedDraft()
        if (externalApproval && restored) conversationQueue.cancel(queuedMessage.id)
        return false
      }
      submission?.clearIfUnchanged()
      if (sessionCommands.isCurrent() && historySource)
        setAcceptedSourceMessageIds(ids => [...ids, queuedMessage.id])
      return true
    } catch (cause) {
      setError(formatOperationError(cause, t('workbench.project_chat_send_failed')))
      restoreSubmittedDraft()
      return false
    } finally {
      submission?.release()
      sessionCommands.setNativeSubmissionPending(false)
      setSending(false)
    }
  }
  if (address && !replaceConversation && busy && !options.interruptWhenBusy) {
    conversationQueue.enqueue(queuedMessage)
    if (options.guideWhenBusy) {
      return sendQueuedMessageAsGuidance(queuedMessage)
    }
    return true
  }

  const message = queuedMessage.content
  setSending(true)
  const attachmentIds = remoteAttachmentIds(messageAttachments)
  const attachments = localRuntimeAttachments(messageAttachments)
  let sendError: string | null = null
  const handleError = (errorMessage: string) => {
    sendError = errorMessage
    setError(errorMessage)
    setSending(false)
  }
  const rejectDirectSend = () => {
    if (!restoreSubmittedDraft() && !standalone) {
      // Direct sends have no queue entry to edit once the optimistic turn is removed.
      conversationQueue.enqueue({
        ...queuedMessage,
        status: 'failed',
        error: sendError || t('workbench.project_chat_send_failed'),
      })
    }
    return false
  }

  let targetAddress: RuntimeTaskAddress | false | null = replaceConversation ? null : address
  let optimisticAddress: RuntimeTaskAddress | null = null
  if (targetAddress && !sessionCommands.isCurrent()) return true
  if (!targetAddress) {
    const optimisticUserMessage = createRuntimeUserMessage(message, messageAttachments, {
      id: queuedMessage.id,
    })
    setMessages(current => [...current, optimisticUserMessage])
    if (!preparing) notifyAdmission()
    const handleOptimisticOpen = (nextAddress: RuntimeTaskAddress) => {
      if (!sessionCommands.isCurrent()) return
      optimisticAddress = nextAddress
      sessionCommands.markCreatedAddress(nextAddress)
      setMessages(getRuntimeConversationMessages(nextAddress))
      setAddress(nextAddress)
    }
    sessionCommands.setNativeSubmissionPending(true)
    try {
      targetAddress = createTask
        ? await createTask(message, {
            attachments: messageAttachments,
            ...(additionalContext ? { additionalContext } : {}),
            initialGoal,
            executionModel: selectedModelFields,
            optimisticUserMessage,
            replaceConversation,
            onError: handleError,
            onRuntimeTaskOptimisticOpen: handleOptimisticOpen,
          })
        : await createTemporaryRuntimeTask(message, {
            project: currentProject,
            source,
            nativeFork: context.nativeFork,
            executionModel: temporaryExecutionModel,
            attachments: messageAttachments,
            ...(additionalContext ? { additionalContext } : {}),
            optimisticUserMessage,
            onError: handleError,
            onRuntimeTaskOptimisticOpen: handleOptimisticOpen,
          })
    } finally {
      sessionCommands.setNativeSubmissionPending(false)
    }
  }

  if (!targetAddress) {
    setMessages(
      optimisticAddress
        ? removeRuntimeConversationTurn(optimisticAddress, {
            clientUserMessageId: queuedMessage.id,
          })
        : current => current.filter(currentMessage => currentMessage.id !== queuedMessage.id)
    )
    updateAddress(replaceConversation ? address : null)
    setSending(false)
    return rejectDirectSend()
  }
  if (!address || replaceConversation) {
    if (!sessionCommands.isCurrent()) return true
    if (!address) {
      const bound = runtimePaneQueue(lifecycleStore, targetAddress, instanceId)
      conversationQueue.moveDraftsTo(bound)
    }
    setMessages(getRuntimeConversationMessages(targetAddress))
    updateAddress(targetAddress)
    if (!standalone) setGoalDraftActive(false)
    setSending(false)
    return true
  }

  const deferLocalMessage = Boolean(
    pendingRequestUserInputPayload(getRuntimeConversationMessages(targetAddress))
  )
  const turnIdsBeforeSend = deferLocalMessage ? getRuntimeConversationTurnIds(targetAddress) : null
  if (!turnIdsBeforeSend) {
    applyRuntimeConversationAction(targetAddress, {
      type: 'user_added',
      message: createRuntimeUserMessage(message, messageAttachments, {
        id: queuedMessage.id,
      }),
    })
    setMessages(getRuntimeConversationMessages(targetAddress))
  }
  let queued = false
  let receipt: RuntimeSendResponse | undefined
  const sendMessage =
    busy && options.interruptWhenBusy ? interruptAndSendRuntimePaneMessage : sendRuntimePaneMessage
  const lifecycleBeforeSend = lifecycleStore.getTaskRevision(targetAddress)
  const sent = await sendMessage(
    {
      address: targetAddress,
      message,
      clientUserMessageId: queuedMessage.id,
      ...(sendEphemeral ? { ephemeral: true } : {}),
      ...selectedModelFields,
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...submissionContext,
    },
    {
      onAccepted: response => {
        receipt = response
      },
      onError: errorMessage => {
        sendError = errorMessage
      },
      onQueued: () => {
        queued = true
      },
    }
  )
  if (sent) {
    if (turnIdsBeforeSend && receipt && !queued) {
      setMessages(
        appendAcceptedRuntimeConversationMessage(
          targetAddress,
          createRuntimeUserMessage(message, messageAttachments, { id: queuedMessage.id }),
          lifecycleStore.getTask(targetAddress)?.turn.id ?? null,
          turnIdsBeforeSend
        )
      )
      if (!receipt.replayed) sessionCommands.followSentMessage(queuedMessage.id)
    }
    setSending(false)
    return true
  }
  if (!deferLocalMessage) {
    setMessages(
      removeRuntimeConversationTurn(targetAddress, {
        clientUserMessageId: queuedMessage.id,
      })
    )
  }
  if (isRuntimeTaskBusyError(sendError)) {
    conversationQueue.enqueue(queuedMessage, {
      value: lifecycleBeforeSend,
    })
    if (options.guideWhenBusy) {
      setSending(false)
      return sendQueuedMessageAsGuidance(queuedMessage, true)
    }
  } else {
    handleError(sendError || t('workbench.project_chat_send_failed'))
    return rejectDirectSend()
  }
  setSending(false)
  return true
}
