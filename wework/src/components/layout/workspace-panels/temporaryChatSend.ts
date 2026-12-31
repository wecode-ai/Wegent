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
  captureAttachmentsForScope: ReturnType<
    typeof useWorkbenchAttachments
  >['captureAttachmentsForScope']
  instanceId: string
  sideChatProjectChat: Pick<
    ReturnType<typeof useWorkbenchAttachments>,
    'attachments' | 'resetAttachments' | 'addExistingAttachment'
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
  takeExternalApproval?(): ExternalApproval | undefined
  quoteDraft?: MessageQuoteDraft
  onValidatedSubmit?(): void
  onValidSubmit?(): void
  onComposerMessageAdmitted?(id: string): void
}

const draftsWithImages = new WeakMap<readonly Attachment[], boolean>()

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
    captureAttachmentsForScope,
    instanceId,
    sideChatProjectChat,
    selectedModelFields,
    temporaryExecutionModel,
    runtimeContext,
    sendQueuedMessageAsGuidance,
    sendRuntimePaneMessage,
    interruptAndSendRuntimePaneMessage,
    source,
    sendEphemeral,
    canSendWithCurrentModel,
    sessionStartFields,
    replaceConversation,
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
  const { standaloneAttachments } = options
  const standalone = standaloneAttachments !== undefined
  if (!standalone && context.quoteDraft?.read() === null) return false
  if (
    !draftText &&
    (standalone
      ? !standaloneAttachments.length
      : temporaryChatRequiresText(goalDraftActive, sideChatProjectChat.attachments))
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
  const quote = standalone ? undefined : context.quoteDraft?.take()
  const quoteRevision = context.quoteDraft?.revision()
  if (!standalone && !transactionalDraft) setInput('')
  if (!standalone) setTrialGuide(null)

  const currentAttachments = standaloneAttachments
    ? includeDraftAttachmentGroup({
        submittedAttachments: standaloneAttachments,
        draftAttachments: sideChatProjectChat.attachments,
        sourceAttachmentId: options.draftAttachmentSourceId,
      })
    : captureAttachmentsForScope(instanceId)
  const { content, attachments: messageAttachments } = composeImageMarkupMessage(
    draftText,
    currentAttachments
  )
  // Only the new draft can introduce execution and conversation references.
  const body = quote ? [quote, content].filter(Boolean).join('\n\n') : content
  const externalApproval = standalone ? undefined : context.takeExternalApproval?.()
  const message = externalApproval
    ? attachExternalApproval(body, externalApproval, t('standIn.external.summary'))
    : body
  const resetAttachments = () => {
    if (!standalone) sideChatProjectChat.resetAttachments()
  }
  const restoreAttachments = () => {
    if (!standalone) {
      persistAttachmentReferences(currentAttachments).forEach(attachment =>
        sideChatProjectChat.addExistingAttachment(attachment)
      )
    }
  }
  const submittedDraftEditVersion = sessionCommands.getDraftEditVersion()
  const restoreInput = () => {
    if (standalone || sessionCommands.getDraftEditVersion() !== submittedDraftEditVersion) return
    if (context.quoteDraft?.revision() !== quoteRevision || !sessionCommands.isCurrent()) return
    if (quote) context.quoteDraft?.replace(quote)
    setInput(draftValue)
  }
  resetAttachments()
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
    content: message,
    status: 'queued',
    createdAt: new Date().toISOString(),
    attachments: persistAttachmentReferences(currentAttachments),
    ...(hasImageMarkupComments(currentAttachments) ? { imageMarkupDraftText: draftText } : {}),
    ...selectedModelFields,
    ...sessionStartFields,
    ...submissionContext,
  }
  if (context.opening || (!address && sessionCommands.nativeSubmissionPending())) {
    // An optimistic address can change or disappear. Keep one ordered draft
    // queue until creation confirms the task that may consume it.
    conversationQueue.enqueue(queuedMessage)
    if (!standalone) context.onComposerMessageAdmitted?.(queuedMessage.id)
    return true
  }
  if (nativeConversation && address && !replaceConversation) {
    sessionCommands.setNativeSubmissionPending(true)
    setSending(true)
    let submission: ReturnType<NonNullable<typeof transactionalDraft>> | undefined
    try {
      if (transactionalDraft) {
        submission = transactionalDraft(draftValue)
        queuedMessage.id = submission.clientMessageId
      }
      const guideCurrentTurn =
        !externalApproval &&
        !queuedMessage.startNewSession &&
        paneStatus.isBusy &&
        options.guideWhenBusy
      conversationQueue.enqueue(queuedMessage)
      if (!standalone) context.onComposerMessageAdmitted?.(queuedMessage.id)
      const interrupt =
        !queuedMessage.startNewSession && paneStatus.isBusy && options.interruptWhenBusy
      const sent = guideCurrentTurn
        ? await conversationQueue.guide(queuedMessage.id, queuePort, true)
        : await conversationQueue.send(queuedMessage.id, {
            ...queuePort,
            send: pending => sendConversationMessage(pending, Boolean(interrupt)),
          })
      const pending = conversationQueue.getSnapshot().find(item => item.id === queuedMessage.id)
      if (!sent && pending?.status !== 'queued') {
        if (externalApproval) conversationQueue.cancel(queuedMessage.id)
        setError(pending?.error || t('workbench.project_chat_send_failed'))
        if (!transactionalDraft) restoreInput()
        restoreAttachments()
        return false
      }
      submission?.clearIfUnchanged()
      if (sessionCommands.isCurrent() && historySource)
        setAcceptedSourceMessageIds(ids => [...ids, queuedMessage.id])
      return true
    } catch (cause) {
      setError(formatOperationError(cause, t('workbench.project_chat_send_failed')))
      if (!transactionalDraft) restoreInput()
      restoreAttachments()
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

  setSending(true)
  const attachmentIds = remoteAttachmentIds(messageAttachments)
  const attachments = localRuntimeAttachments(messageAttachments)
  const handleError = (errorMessage: string) => {
    setError(errorMessage)
    setSending(false)
  }

  let targetAddress: RuntimeTaskAddress | false | null = replaceConversation ? null : address
  let optimisticAddress: RuntimeTaskAddress | null = null
  if (targetAddress && !sessionCommands.isCurrent()) return true
  if (!targetAddress) {
    const optimisticUserMessage = createRuntimeUserMessage(message, messageAttachments, {
      id: queuedMessage.id,
    })
    setMessages(current => [...current, optimisticUserMessage])
    if (!standalone) context.onComposerMessageAdmitted?.(queuedMessage.id)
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
    if (nativeConversation) restoreInput()
    setSending(false)
    restoreAttachments()
    return false
  }
  if (!address || replaceConversation) {
    if (!sessionCommands.isCurrent()) return true
    if (!address) {
      const bound = runtimePaneQueue(lifecycleStore, targetAddress, instanceId)
      conversationQueue.moveQueuedTo(bound)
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
  let sendError: string | null = null
  let queued = false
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
      onError: errorMessage => {
        sendError = errorMessage
      },
      onQueued: () => {
        queued = true
      },
    }
  )
  if (sent) {
    if (turnIdsBeforeSend && !queued) {
      setMessages(
        appendAcceptedRuntimeConversationMessage(
          targetAddress,
          createRuntimeUserMessage(message, messageAttachments, { id: queuedMessage.id }),
          lifecycleStore.getTask(targetAddress)?.turn.id ?? null,
          turnIdsBeforeSend
        )
      )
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
    handleError(sendError || '发送失败')
    restoreAttachments()
    return false
  }
  setSending(false)
  return true
}
