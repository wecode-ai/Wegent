import { resolveRuntimeProvider, supportsRuntimeCapability } from '@/providers'
import { formatOperationError } from '@/lib/operation-error'
import { reduceWorkbenchMessages } from '@wegent/chat-core'
import { syncRuntimeGoal } from '@/features/workbench/runtimeTaskLifecycle/goalSynchronization'
import { includeDraftAttachmentGroup } from '@wegent/collaboration/composer'

import i18n from '@/i18n'

import { isRuntimeConversationArchived } from '@/features/workbench/runtimeConversationCacheStore'
import { isRuntimeTaskBusyError } from '@/features/workbench/runtimePaneStatus'
import {
  enqueueSequenceFollower,
  readSequenceAdmission,
} from '@/features/workbench/runtimeMessageSequenceAdmission'
import {
  cacheRuntimeConversationQueuedMessages,
  getRuntimeConversationQueuedMessages,
  hasWaitingSequenceFollowers,
} from '@/features/workbench/runtimeConversationCache'
import { hasPendingRuntimeMessageSequence } from '@/features/workbench/runtimeMessageSequenceStore'
import { getRuntimeConversationQueueController } from '@/features/workbench/runtimeConversationQueueController'
import { runtimeTaskLifecycleTransitionChanged } from '@/features/workbench/runtimeTaskLifecycle'

import type {
  RuntimeTaskLaunchBatch,
  SendCurrentInputOptions,
} from '@/features/workbench/workbenchContextTypes'
import { inferRuntimeName, resolveAutomaticModel } from '@/features/workbench/runtimeModelSelection'
import { toSelectionConfig } from '@/features/workbench/workbenchModelSelection'
import { getRuntimeTaskChatScopeKey } from '@/features/workbench/workbenchProviderHelpers'
import { persistAttachmentReferences } from '@/lib/attachments'

import { debugComposerEvent, textMetrics } from '@/components/chat/composer/composerDebug'
import {
  composeImageMarkupMessage,
  hasImageMarkupComments,
} from '@/components/chat/image-preview/imageEdit'
import { runtimeGoalCreateInput } from '@/lib/runtime-goal'
import { appendCodeCommentContexts } from '@/lib/code-comment-context'
import { appendConversationMentionContext } from '@/lib/conversation-mentions'

import type { RuntimeTaskAddress } from '@/types/api'

import type { RuntimePaneQueuedMessage, WorkbenchMessage } from '@/types/workbench'

import { createRuntimeUserMessage } from '@/features/workbench/runtimeUserMessage'

import {
  runtimeTranscriptPaneKey,
  runtimeTranscriptPaneIdentityKey,
  isUnboundPendingGoalState,
  seedRuntimePaneGoal,
  clearRuntimePaneGoalSeed,
  runtimeAddressDebug,
  createQueuedMessageId,
  summarizeWorkbenchMessages,
  debugRuntimePaneMessageFlow,
  isRuntimeTaskAddress,
  createPendingRuntimeGoal,
} from './workbenchPaneSessionHelpers'
import type { RuntimePaneSendOptions } from './workbenchPaneSessionTypes'
import type { PaneCommandContext } from './workbenchPaneCommandContext'
import { readUnsentCodeComments, returnCodeComments } from './returnedCodeComments'

function createBlankDraftMessageLifecycle(
  optimisticMessage: WorkbenchMessage & { role: 'user' },
  inputScopeKey: string,
  sessionOwner: PaneCommandContext
) {
  const { setDraftMessages } = sessionOwner.actions
  const pendingMessage: WorkbenchMessage = {
    ...optimisticMessage,
    status: 'pending',
  }
  return {
    admit() {
      setDraftMessages?.(
        current =>
          reduceWorkbenchMessages(current, {
            type: 'user_added',
            message: pendingMessage,
          }) as WorkbenchMessage[]
      )
    },
    remove() {
      setDraftMessages?.(current => current.filter(message => message.id !== optimisticMessage.id))
    },
    finalizeLocal() {
      if (!setDraftMessages) return false
      setDraftMessages(current => {
        if (current.some(message => message.id === optimisticMessage.id)) {
          return current.map(message =>
            message.id === optimisticMessage.id ? optimisticMessage : message
          )
        }
        if (sessionOwner.live.activeInputScope !== inputScopeKey) return current
        return reduceWorkbenchMessages(current, {
          type: 'user_added',
          message: optimisticMessage,
        }) as WorkbenchMessage[]
      })
      return true
    },
  }
}

export function createPaneSubmissionCommands(sessionOwner: PaneCommandContext) {
  const send: (
    inputOverride?: string,
    options?: RuntimePaneSendOptions
  ) => Promise<boolean> = async (inputOverride, options = {}) => {
    const {
      attachmentState,
      codeCommentContexts: draftCodeComments,
      compactRuntimePaneTask,
      currentRuntimeTask,
      draftStore,
      goalDraftActive,
      getInput,
      getInputRevisionForScope,
      inputScopeKey,
      lifecycleStore,
      pendingGoalState,
      addExistingAttachmentForScope,
      projectChat,
      projectId,
      queuedMessageBusyBlocks,
      resetAttachments: resetDraftAttachments,
      sendCurrentInput,
      sendRuntimePaneMessage,
      moveGoalDraftToScope,
      setGoalDraftActiveForScope,
      setRuntimeGoal,
    } = sessionOwner.frame
    const { setPendingGoalState } = sessionOwner.actions
    const {
      appendLocalUserMessage,
      clearCodeCommentsAfterCommit,
      getRuntimeModelFields,
      setGoalDraftActive,
      interruptAndSendQueuedMessage,
      readCurrentPaneBusy,
      retainRuntimeQueuedMessage,
      sendQueuedMessageAsGuidance,
      sendRuntimeMessage,
      setErrorForScope,
      setError,
      setInput,
      replaceInputForScope,
      setQueuedMessages,
    } = sessionOwner.commands

    const sequenceAdmission = options.sequenceDraftScope
      ? readSequenceAdmission(draftStore, options.sequenceDraftScope)
      : undefined
    if (options.sequenceDraftScope && !sequenceAdmission?.scopes.has(inputScopeKey)) {
      throw new Error(i18n.t('workbench.message_sequence_submit_failed'))
    }
    if (options.parallelModels?.length && readSequenceAdmission(draftStore, inputScopeKey)) {
      setErrorForScope(inputScopeKey, i18n.t('workbench.parallel_models_sequence_starting'))
      return false
    }

    const { attachments: draftAttachments, captureAttachments } = attachmentState
    const { getDraftEditVersion } = sessionOwner.commands

    const input = getInput()
    const standalone = options.standaloneAttachments !== undefined
    const codeCommentContexts =
      options.initialSequenceCodeComments ?? (standalone ? [] : draftCodeComments)
    const resetAttachments = () => {
      if (!standalone) resetDraftAttachments()
    }
    const submittedAttachmentSourceId = standalone ? options.draftAttachmentSourceId : undefined
    const restoreAttachments = (
      scope: string,
      attachments: ReturnType<typeof captureAttachments>
    ) => {
      if (standalone) return
      // resetAttachments revokes blob preview URLs before async delivery; strip dead object URLs
      // so restored image badges reload from local_path or remote attachment download.
      persistAttachmentReferences(attachments).forEach(attachment =>
        addExistingAttachmentForScope(scope, attachment)
      )
    }
    // A rolled-back task takes its composer and queue with it. Keep what was added there meanwhile.
    let restoreNewerInput = () => false
    let restoreRolledBackContext = () => {}
    let rolledBack = false
    const takeNewerInput = (address: RuntimeTaskAddress) => {
      const taskScope = getRuntimeTaskChatScopeKey(address)
      const queued = getRuntimeConversationQueuedMessages(address)
      const texts = [
        ...queued.map(
          message => message.imageMarkupDraftText ?? message.displayContent ?? message.content
        ),
        draftStore.read(taskScope).value,
      ]
      const attachments = persistAttachmentReferences([
        ...queued.flatMap(message => message.attachments ?? []),
        ...(projectChat?.captureAttachmentsForScope(taskScope) ?? []),
      ])
      const codeComments = [
        ...queued.flatMap(message => message.codeComments ?? []),
        ...readUnsentCodeComments(draftStore, taskScope),
      ]
      const queuedGoal = queued.some(message => message.runtimeGoalRequest)
      if (queued.length) cacheRuntimeConversationQueuedMessages(address, [])
      draftStore.replace(taskScope, '')
      moveGoalDraftToScope(taskScope, texts.at(-1)?.trim() ? inputScopeKey : null)
      rolledBack = true
      restoreRolledBackContext = () => options.onRuntimeTaskSubmissionRestored?.()
      restoreNewerInput = () => {
        texts.forEach(text => draftStore.append(inputScopeKey, text))
        attachments.forEach(attachment => addExistingAttachmentForScope(inputScopeKey, attachment))
        returnCodeComments(draftStore, inputScopeKey, codeComments)
        if (queuedGoal) setGoalDraftActiveForScope(inputScopeKey, true)
        return texts.some(text => text.trim()) || attachments.length > 0 || codeComments.length > 0
      }
    }
    const reportScopeError = (scopeKey: string, cause: unknown) => {
      const message =
        cause instanceof Error && cause.message.trim()
          ? cause.message
          : i18n.t('workbench.project_chat_send_failed')
      if (setErrorForScope) setErrorForScope(scopeKey, message)
      else setError(message)
    }
    const resolveSubmissionModelSelection = () => {
      if (Object.prototype.hasOwnProperty.call(options, 'modelSelection')) {
        return { modelSelection: options.modelSelection }
      }
      if (currentRuntimeTask || !projectChat?.resolveBlankPaneModelSelection) {
        return {}
      }
      const blankSelection = projectChat.resolveBlankPaneModelSelection(inputScopeKey, projectId)
      const effectiveModel =
        blankSelection.selectedModel ?? resolveAutomaticModel(projectChat.models)
      if (!effectiveModel) {
        return projectChat.activeModelDeviceId && !blankSelection.selectionReady
          ? { modelSelection: null }
          : {}
      }
      return {
        modelSelection: toSelectionConfig(effectiveModel, blankSelection.selectedModelOptions),
        ...(!options.runtime ? { runtime: inferRuntimeName(effectiveModel) } : {}),
      }
    }
    const submittedInput = (inputOverride ?? input).trim()
    const sharedInputRevision = getInputRevisionForScope(inputScopeKey)
    const submittedDraftEditVersion = options.draftEditVersion ?? getDraftEditVersion()
    const restoreRevisions = new Map([
      [
        inputScopeKey,
        {
          shared: sharedInputRevision,
          edits: submittedDraftEditVersion,
        },
      ],
    ])
    // Capture draft and pane ownership before asynchronous submission preparation.
    let submittedInputRevision = sessionOwner.live.inputRevision
    let submittedSharedInputRevision = sharedInputRevision
    const ownsSubmittedInput = () =>
      getInputRevisionForScope(inputScopeKey) === submittedSharedInputRevision &&
      sessionOwner.live.inputRevision === submittedInputRevision &&
      sessionOwner.live.activeInputScope === inputScopeKey &&
      getDraftEditVersion() === submittedDraftEditVersion
    const clearSubmittedInput = () => {
      if (standalone || !sessionOwner.live.mounted || !ownsSubmittedInput()) return
      setInput('')
      submittedInputRevision = sessionOwner.live.inputRevision
      submittedSharedInputRevision = getInputRevisionForScope(inputScopeKey)
      restoreRevisions.set(inputScopeKey, {
        shared: submittedSharedInputRevision,
        edits: submittedDraftEditVersion,
      })
    }
    const restoreSubmittedInput = (scopeKey: string, value: string) => {
      // The blank pane that held these comments was replaced when the task opened, and a sequence
      // clears them on admission, so a retry must find them in the composer again.
      if (rolledBack || (sequenceAdmission && scopeKey === inputScopeKey)) {
        returnCodeComments(draftStore, scopeKey, codeCommentContexts)
      }
      if (standalone) return
      const revision = restoreRevisions.get(scopeKey)
      if (
        revision &&
        getInputRevisionForScope(scopeKey) === revision.shared &&
        (sessionOwner.live.draftEditVersions.get(scopeKey) ?? 0) === revision.edits
      ) {
        replaceInputForScope(scopeKey, value)
      } else if (rolledBack && value) {
        // Its task is gone, so the draft typed meanwhile must not hide the submitted message.
        const newerDraft = draftStore.read(scopeKey).value
        draftStore.replace(scopeKey, value)
        draftStore.append(scopeKey, newerDraft)
      }
    }
    const currentAttachments = options.standaloneAttachments
      ? includeDraftAttachmentGroup({
          submittedAttachments: options.standaloneAttachments,
          draftAttachments,
          sourceAttachmentId: submittedAttachmentSourceId,
        })
      : captureAttachments()
    const hasCodeComments = codeCommentContexts.length > 0
    const paneIsBusy = readCurrentPaneBusy()
    // Guidance and interruption deliberately address an active turn.
    const ordinarySubmission =
      !currentRuntimeTask || !paneIsBusy || (!options.interruptWhenBusy && !options.guideWhenBusy)
    const followsSequence =
      ordinarySubmission && currentRuntimeTask && hasWaitingSequenceFollowers(currentRuntimeTask)
    const enqueueFollower = (message: RuntimePaneQueuedMessage) =>
      ordinarySubmission &&
      enqueueSequenceFollower(draftStore, inputScopeKey, message, address =>
        getRuntimeConversationQueueController(address).attach({
          lifecycleStore,
          sendRuntimePaneMessage,
        })
      )
    debugComposerEvent('pane-send-called', {
      hasSubmittedValue: inputOverride !== undefined,
      submittedValue: textMetrics(inputOverride),
      stateInput: textMetrics(input),
      submittedInput: textMetrics(submittedInput),
      attachmentsCount: currentAttachments.length,
      codeCommentsCount: codeCommentContexts.length,
      hasCodeComments,
      goalDraftActive,
      guideWhenBusy: options.guideWhenBusy === true,
      interruptWhenBusy: options.interruptWhenBusy === true,
      hasCurrentRuntimeTask: Boolean(currentRuntimeTask),
      paneBusy: paneIsBusy,
    })

    // Compaction always addresses the bound session, even with a pending Goal or tool switch.
    const compact = submittedInput === '/compact'
    const handoff = compact ? undefined : options.handoff
    if (
      handoff &&
      (readSequenceAdmission(draftStore, inputScopeKey) ||
        (currentRuntimeTask && hasPendingRuntimeMessageSequence(currentRuntimeTask)))
    ) {
      setError(i18n.t('workbench.handoff_sequence_pending'))
      return false
    }
    if (!compact && goalDraftActive && !standalone) {
      const goalRuntime =
        handoff?.target.runtime ??
        (currentRuntimeTask
          ? (sessionOwner.frame.taskLifecycle?.task?.runtime ?? sessionOwner.frame.currentRuntime)
          : options.runtime)
      if (goalRuntime && !supportsRuntimeCapability(goalRuntime, 'supportsGoal')) {
        setError(i18n.t('todo.automation_goal_provider_unavailable'))
        return false
      }
      if (!submittedInput) {
        setError(i18n.t('workbench.goal_objective_required'))
        return false
      }
      if (hasCodeComments) {
        setError(i18n.t('workbench.runtime_task_code_comments_not_supported'))
        return false
      }

      const goalMessage = composeImageMarkupMessage(submittedInput, currentAttachments)
      const goalContext = appendConversationMentionContext(
        submittedInput,
        options.additionalContext
      )
      // Errors belong to the previous action; a new goal submission starts fresh.
      setError(null)
      const draftGoal = createPendingRuntimeGoal(submittedInput)
      const initialGoal = runtimeGoalCreateInput(draftGoal)
      if (currentRuntimeTask || readSequenceAdmission(draftStore, inputScopeKey)) {
        const baseMessage: RuntimePaneQueuedMessage = {
          id: createQueuedMessageId(),
          content: goalMessage.content,
          status: 'queued',
          createdAt: new Date().toISOString(),
          attachments: persistAttachmentReferences(currentAttachments),
          ...(hasImageMarkupComments(currentAttachments)
            ? { imageMarkupDraftText: submittedInput }
            : {}),
          runtimeGoalRequest: true,
          additionalContext: goalContext,
          cloudProjectId: options.cloudProjectId,
          origin: options.origin,
          ...getRuntimeModelFields(),
        }

        resetAttachments()
        clearSubmittedInput()
        const queuedMessage: RuntimePaneQueuedMessage = { ...baseMessage, initialGoal }
        if (enqueueFollower(queuedMessage)) {
          setGoalDraftActive(false)
          return true
        }
        if (!currentRuntimeTask) return false
        if (!handoff && followsSequence) {
          setGoalDraftActive(false)
          setQueuedMessages(messages => [...messages, { ...queuedMessage, sequenceFollower: true }])
          return true
        }
        if (!handoff && paneIsBusy && options.guideWhenBusy) {
          setQueuedMessages(messages => [...messages, { ...baseMessage, status: 'sending' }])
          const response = await setRuntimeGoal({
            address: currentRuntimeTask,
            objective: submittedInput,
            status: 'active',
          }).catch((cause: unknown) => ({
            accepted: false,
            error: cause instanceof Error ? cause.message : String(cause),
            goal: null,
          }))
          setQueuedMessages(messages => messages.filter(message => message.id !== baseMessage.id))
          if (!response.accepted) {
            restoreSubmittedInput(inputScopeKey, submittedInput)
            restoreAttachments(inputScopeKey, currentAttachments)
            setError(formatOperationError(response, i18n.t('workbench.goal_set_failed')))
            return false
          }
          syncRuntimeGoal(lifecycleStore, currentRuntimeTask, response.goal)
          setGoalDraftActive(false)
          setQueuedMessages(messages => [...messages, baseMessage])
          await sendQueuedMessageAsGuidance(baseMessage)
          return true
        }

        if (!handoff && paneIsBusy) {
          syncRuntimeGoal(lifecycleStore, currentRuntimeTask, draftGoal)
          setGoalDraftActive(false)
          setQueuedMessages(messages => [...messages, queuedMessage])
          return true
        }

        let sendError: string | null = null
        const result = await sendRuntimeMessage(queuedMessage, {
          initialGoal,
          handoff,
          onError: nextError => {
            sendError = nextError
          },
        })
        if (result.queued && !result.sequenceQueued) {
          retainRuntimeQueuedMessage(queuedMessage, result.queuePosition)
        }
        if (result.accepted) {
          syncRuntimeGoal(lifecycleStore, currentRuntimeTask, draftGoal)
          setGoalDraftActive(false)
          clearCodeCommentsAfterCommit('send_success', codeCommentContexts)
        } else {
          restoreSubmittedInput(inputScopeKey, submittedInput)
          restoreAttachments(inputScopeKey, currentAttachments)
          setErrorForScope(inputScopeKey, sendError ?? i18n.t('workbench.project_chat_send_failed'))
        }
        return result.accepted
      }

      const optimisticMessage = createRuntimeUserMessage(
        goalMessage.content,
        goalMessage.attachments,
        {
          id: `runtime-local-pane-${crypto.randomUUID()}`,
          runtimeGoalRequest: true,
        }
      )
      const draftMessage = createBlankDraftMessageLifecycle(
        optimisticMessage,
        inputScopeKey,
        sessionOwner
      )
      // Record the local message synchronously before any async model/workspace preparation.
      draftMessage.admit()
      clearSubmittedInput()
      resetAttachments()
      setPendingGoalState({ goal: draftGoal, targetKey: null, targetIdentityKey: null })
      setGoalDraftActive(false)
      let seededGoalAddress: RuntimeTaskAddress | null = null
      let errorScopeKey = inputScopeKey
      let submissionScopeKey = inputScopeKey
      let reportedError = false
      let sent: boolean | RuntimeTaskAddress = false
      try {
        sent = await sendCurrentInput(goalMessage.content, {
          forceNewTask: true,
          attachments: goalMessage.attachments,
          preserveAttachments: true,
          optimisticUserMessage: optimisticMessage,
          initialGoal,
          additionalContext: goalContext,
          cloudProjectId: options.cloudProjectId,
          origin: options.origin,
          initialSupervisor: options.initialSupervisor,
          ...(options.runtime ? { runtime: options.runtime } : {}),
          ...(options.runtimeExecutablePath
            ? { runtimeExecutablePath: options.runtimeExecutablePath }
            : {}),
          ...(options.runtimePermissionMode
            ? { runtimePermissionMode: options.runtimePermissionMode }
            : {}),
          ...(options.wegentTeamId ? { wegentTeamId: options.wegentTeamId } : {}),
          ...resolveSubmissionModelSelection(),
          onError: nextError => {
            reportedError = true
            setErrorForScope(errorScopeKey, nextError)
          },
          onRuntimeTaskOptimisticOpen: (address, context) => {
            errorScopeKey = getRuntimeTaskChatScopeKey(address)
            submissionScopeKey = errorScopeKey
            restoreRevisions.set(submissionScopeKey, {
              shared: getInputRevisionForScope(submissionScopeKey),
              edits: sessionOwner.live.draftEditVersions.get(submissionScopeKey) ?? 0,
            })
            options.onRuntimeTaskCreated?.(address)
            setPendingGoalState(current =>
              current
                ? {
                    ...current,
                    targetKey: runtimeTranscriptPaneKey(address),
                    targetIdentityKey: runtimeTranscriptPaneIdentityKey(address),
                  }
                : current
            )
            seedRuntimePaneGoal(address, draftGoal, sessionOwner.ownerKey)
            seededGoalAddress = address
            debugRuntimePaneMessageFlow('seed-goal-first-open', {
              address: runtimeAddressDebug(address),
              previousAddress: context?.previousAddress
                ? runtimeAddressDebug(context.previousAddress)
                : null,
              seededMessages: summarizeWorkbenchMessages([optimisticMessage]),
            })
          },
          onRuntimeTaskOptimisticRemoved: address => {
            takeNewerInput(address)
            draftMessage.remove()
            errorScopeKey = inputScopeKey
            submissionScopeKey = inputScopeKey
          },
        })
      } catch (error) {
        draftMessage.remove()
        if (seededGoalAddress) {
          clearRuntimePaneGoalSeed(seededGoalAddress, sessionOwner.ownerKey)
        }
        restoreSubmittedInput(submissionScopeKey, submittedInput)
        restoreAttachments(submissionScopeKey, currentAttachments)
        restoreNewerInput()
        restoreRolledBackContext()
        setGoalDraftActiveForScope(submissionScopeKey, true)
        setPendingGoalState(null)
        if (!reportedError) {
          reportScopeError(errorScopeKey, error)
        }
        throw error
      } finally {
        if (!sent && seededGoalAddress) options.onRuntimeTaskCreationAbandoned?.(seededGoalAddress)
      }
      if (sent) {
        clearSubmittedInput()
        if (!isRuntimeTaskAddress(sent)) {
          if (!draftMessage.finalizeLocal()) {
            appendLocalUserMessage(goalMessage.content, goalMessage.attachments, {
              id: optimisticMessage.id,
              runtimeGoalRequest: true,
            })
          }
        } else {
          draftMessage.remove()
          options.onRuntimeTaskReady?.(sent)
          setPendingGoalState(current =>
            current
              ? {
                  ...current,
                  targetKey: runtimeTranscriptPaneKey(sent),
                  targetIdentityKey: runtimeTranscriptPaneIdentityKey(sent),
                }
              : current
          )
        }
      } else {
        draftMessage.remove()
        if (seededGoalAddress) {
          clearRuntimePaneGoalSeed(seededGoalAddress, sessionOwner.ownerKey)
        }
        restoreSubmittedInput(submissionScopeKey, submittedInput)
        restoreAttachments(submissionScopeKey, currentAttachments)
        restoreNewerInput()
        restoreRolledBackContext()
        setGoalDraftActiveForScope(submissionScopeKey, true)
        setPendingGoalState(null)
      }
      return Boolean(sent)
    }

    if (compact) {
      if (!currentRuntimeTask) {
        setError(i18n.t('workbench.compact_context_not_ready'))
        return false
      }
      if (paneIsBusy) {
        setError('当前回复进行中，完成后再压缩上下文')
        return false
      }
      if (currentAttachments.length > 0 || hasCodeComments) {
        setError('/compact 不能和附件或代码评论一起发送')
        return false
      }
      const { compactMode } = resolveRuntimeProvider(currentRuntimeTask.runtime).conversationPolicy
      if (compactMode === 'rpc') {
        const compacted = await compactRuntimePaneTask(currentRuntimeTask, {
          onError: setError,
        })
        if (compacted) clearSubmittedInput()
        return compacted
      }
    }

    const firstSequenceStep = options.initialMessageSequence?.steps[0]
    const sequenceGoal =
      firstSequenceStep?.mode === 'goal'
        ? { objective: firstSequenceStep.content, status: 'active' as const }
        : null
    const pendingInitialGoal =
      sequenceGoal ??
      (!standalone &&
      !currentRuntimeTask &&
      pendingGoalState &&
      isUnboundPendingGoalState(pendingGoalState)
        ? runtimeGoalCreateInput(pendingGoalState.goal)
        : null)
    const effectiveSubmittedInput = submittedInput || pendingInitialGoal?.objective.trim() || ''
    if (
      !effectiveSubmittedInput &&
      currentAttachments.length === 0 &&
      !firstSequenceStep?.attachmentIds?.length &&
      !options.prepareInitialMessageSequence &&
      !hasCodeComments
    ) {
      void sendCurrentInput('', {
        ...(!currentRuntimeTask ? { forceNewTask: true } : {}),
        attachments: [],
        preserveAttachments: true,
        codeCommentContexts,
        additionalContext: options.additionalContext,
        cloudProjectId: options.cloudProjectId,
        origin: options.origin,
        ...(options.runtime ? { runtime: options.runtime } : {}),
        ...(options.runtimeExecutablePath
          ? { runtimeExecutablePath: options.runtimeExecutablePath }
          : {}),
        ...(options.runtimePermissionMode
          ? { runtimePermissionMode: options.runtimePermissionMode }
          : {}),
        ...(options.wegentTeamId ? { wegentTeamId: options.wegentTeamId } : {}),
        ...resolveSubmissionModelSelection(),
        onError: nextError => setErrorForScope(inputScopeKey, nextError),
      })
      return true
    }

    const resolvedAdditionalContext = appendConversationMentionContext(
      effectiveSubmittedInput,
      options.additionalContext
    )
    // Do not keep an earlier action error visible once the user sends a new message.
    setError(null)
    const visibleSubmittedInput =
      effectiveSubmittedInput || (hasCodeComments ? i18n.t('workbench.code_comment_fallback') : '')
    const { content: messageInput, attachments: messageAttachments } = composeImageMarkupMessage(
      visibleSubmittedInput,
      currentAttachments
    )
    const makeQueuedMessage = (): RuntimePaneQueuedMessage => ({
      id: createQueuedMessageId(),
      content: hasCodeComments
        ? appendCodeCommentContexts(messageInput, codeCommentContexts)
        : messageInput,
      ...(hasCodeComments
        ? { displayContent: messageInput, codeComments: codeCommentContexts }
        : {}),
      status: 'queued',
      createdAt: new Date().toISOString(),
      attachments: persistAttachmentReferences(currentAttachments),
      ...(hasImageMarkupComments(currentAttachments)
        ? { imageMarkupDraftText: visibleSubmittedInput }
        : {}),
      additionalContext: resolvedAdditionalContext,
      cloudProjectId: options.cloudProjectId,
      origin: options.origin,
      ...getRuntimeModelFields(),
    })
    if (
      !sequenceAdmission &&
      readSequenceAdmission(draftStore, inputScopeKey) &&
      enqueueFollower(makeQueuedMessage())
    ) {
      resetAttachments()
      clearSubmittedInput()
      if (!standalone) clearCodeCommentsAfterCommit('send_success', codeCommentContexts)
      return true
    }
    if (!currentRuntimeTask || sequenceAdmission) {
      let errorScopeKey = inputScopeKey
      let submissionScopeKey = inputScopeKey
      let reportedError = false
      const optimisticMessage = createRuntimeUserMessage(messageInput, messageAttachments, {
        id: firstSequenceStep?.id ?? `runtime-local-pane-${crypto.randomUUID()}`,
        runtimeGoalRequest: Boolean(pendingInitialGoal),
        codeComments: codeCommentContexts,
      })
      const draftMessage = createBlankDraftMessageLifecycle(
        optimisticMessage,
        inputScopeKey,
        sessionOwner
      )
      // Record the local message synchronously before any async model/workspace preparation.
      draftMessage.admit()
      if (sequenceAdmission && codeCommentContexts.length) {
        clearCodeCommentsAfterCommit('send_success', codeCommentContexts)
      }
      clearSubmittedInput()
      resetAttachments()
      const parallelModels = options.onParallelTasksReady ? (options.parallelModels ?? []) : []
      const launchBatch: RuntimeTaskLaunchBatch | undefined = parallelModels.length
        ? { attachmentsByDevice: new Map() }
        : undefined
      const submissionModel = resolveSubmissionModelSelection()
      if (sequenceAdmission) {
        sequenceAdmission.relaunch = async () => {
          let address: RuntimeTaskAddress | undefined
          await sessionOwner.commands.send(inputOverride, {
            ...options,
            ...submissionModel,
            initialSequenceCodeComments: codeCommentContexts,
            onRuntimeTaskReady: ready => {
              address = ready
              options.onRuntimeTaskReady?.(ready)
            },
          })
          if (!address) throw new Error(i18n.t('workbench.message_sequence_submit_failed'))
          return address
        }
      }
      const launchOptions: SendCurrentInputOptions = {
        launchBatch,
        forceNewTask: true,
        attachments: messageAttachments,
        preserveAttachments: true,
        optimisticUserMessage: optimisticMessage,
        codeCommentContexts,
        initialGoal: pendingInitialGoal,
        additionalContext: resolvedAdditionalContext,
        cloudProjectId: options.cloudProjectId,
        origin: options.origin,
        initialSupervisor: options.initialSupervisor,
        ...(options.runtime ? { runtime: options.runtime } : {}),
        ...(options.runtimeExecutablePath
          ? { runtimeExecutablePath: options.runtimeExecutablePath }
          : {}),
        ...(options.runtimePermissionMode
          ? { runtimePermissionMode: options.runtimePermissionMode }
          : {}),
        ...(options.wegentTeamId ? { wegentTeamId: options.wegentTeamId } : {}),
        ...submissionModel,
      }
      const launchParallelModel = async ({ label, selection }: (typeof parallelModels)[number]) => {
        let error = ''
        try {
          const address = await sendCurrentInput(messageInput, {
            ...launchOptions,
            openInMainPane: false,
            modelSelection: selection,
            optimisticUserMessage: {
              ...optimisticMessage,
              id: `runtime-local-pane-${crypto.randomUUID()}`,
            },
            onError: message => {
              error = message
            },
          })
          if (isRuntimeTaskAddress(address)) return { address }
        } catch (cause) {
          error = cause instanceof Error ? cause.message : ''
        }
        return { error: `${label} · ${error || i18n.t('workbench.project_chat_send_failed')}` }
      }
      let parallelLaunches: ReturnType<typeof launchParallelModel>[] = []
      let sent: boolean | RuntimeTaskAddress = false
      let primaryError = ''
      let primaryAddress: RuntimeTaskAddress | undefined
      try {
        options.onSequenceModelSelection?.(submissionModel.modelSelection)
        const primaryLaunch = sendCurrentInput(messageInput, {
          ...launchOptions,
          initialMessageSequence: options.initialMessageSequence,
          prepareInitialMessageSequence: options.prepareInitialMessageSequence,
          onError: nextError => {
            reportedError = true
            if (launchBatch) primaryError = nextError
            else setErrorForScope(errorScopeKey, nextError)
          },
          onRuntimeTaskOptimisticOpen: (address, context) => {
            primaryAddress = address
            errorScopeKey = getRuntimeTaskChatScopeKey(address)
            submissionScopeKey = errorScopeKey
            restoreRevisions.set(submissionScopeKey, {
              shared: getInputRevisionForScope(submissionScopeKey),
              edits: sessionOwner.live.draftEditVersions.get(submissionScopeKey) ?? 0,
            })
            options.onRuntimeTaskCreated?.(address)
            if (pendingInitialGoal) {
              setPendingGoalState(current =>
                current
                  ? {
                      ...current,
                      targetKey: runtimeTranscriptPaneKey(address),
                      targetIdentityKey: runtimeTranscriptPaneIdentityKey(address),
                    }
                  : current
              )
            }
            if (pendingInitialGoal && pendingGoalState) {
              seedRuntimePaneGoal(address, pendingGoalState.goal, sessionOwner.ownerKey)
            }
            debugRuntimePaneMessageFlow('seed-optimistic-open', {
              address: runtimeAddressDebug(address),
              previousAddress: context?.previousAddress
                ? runtimeAddressDebug(context.previousAddress)
                : null,
              seededMessages: summarizeWorkbenchMessages([optimisticMessage]),
            })
          },
          onRuntimeTaskOptimisticRemoved: address => {
            takeNewerInput(address)
            draftMessage.remove()
            errorScopeKey = inputScopeKey
            submissionScopeKey = inputScopeKey
          },
        })
        parallelLaunches = parallelModels.map(launchParallelModel)
        sent = await primaryLaunch
      } catch (error) {
        if (!parallelLaunches.length) {
          draftMessage.remove()
          restoreSubmittedInput(submissionScopeKey, visibleSubmittedInput)
          restoreAttachments(submissionScopeKey, currentAttachments)
          restoreNewerInput()
          restoreRolledBackContext()
          if (!reportedError) reportScopeError(errorScopeKey, error)
          throw error
        }
        primaryError = formatOperationError(error, i18n.t('workbench.project_chat_send_failed'))
      } finally {
        // Rejected launches can leave a failed optimistic row without creating an executor task.
        if (!sent && primaryAddress) options.onRuntimeTaskCreationAbandoned?.(primaryAddress)
      }
      if (parallelLaunches.length) {
        const outcomes = await Promise.all(parallelLaunches)
        const secondaryAddresses = outcomes.flatMap(({ address }) =>
          address && !isRuntimeConversationArchived(address) ? [address] : []
        )
        const addresses = [
          ...(isRuntimeTaskAddress(sent) && !isRuntimeConversationArchived(sent) ? [sent] : []),
          ...secondaryAddresses,
        ]
        for (const address of secondaryAddresses) {
          options.onParallelTaskReady?.(address, error => {
            reportScopeError(getRuntimeTaskChatScopeKey(address), error)
          })
        }
        if (addresses[0]) {
          options.onParallelTasksReady?.(addresses)
          launchBatch?.reconcile?.(addresses[0])
        }
        const errors = outcomes.flatMap(outcome => (outcome.error ? [outcome.error] : []))
        if (primaryError) errors.unshift(primaryError)
        if (!sent && addresses.length) {
          errors.unshift(i18n.t('workbench.parallel_primary_failed'))
          draftMessage.remove()
          clearCodeCommentsAfterCommit('send_success', codeCommentContexts)
        }
        if (errors.length) {
          const scope = addresses[0] ? getRuntimeTaskChatScopeKey(addresses[0]) : errorScopeKey
          setErrorForScope(scope, errors.join('\n'))
        }
        if (!sent && addresses.length) {
          // The other tasks carry the submission. Only a newer draft still needs its selection.
          if (restoreNewerInput()) restoreRolledBackContext()
          return true
        }
      }
      if (sent) {
        if (!isRuntimeTaskAddress(sent)) {
          if (!draftMessage.finalizeLocal()) {
            appendLocalUserMessage(messageInput, messageAttachments, {
              id: optimisticMessage.id,
              runtimeGoalRequest: Boolean(pendingInitialGoal),
              codeComments: codeCommentContexts,
            })
          }
        } else {
          draftMessage.remove()
          options.onRuntimeTaskReady?.(sent)
          if (pendingInitialGoal) {
            setPendingGoalState(current =>
              current
                ? {
                    ...current,
                    targetKey: runtimeTranscriptPaneKey(sent),
                    targetIdentityKey: runtimeTranscriptPaneIdentityKey(sent),
                  }
                : current
            )
          }
        }
        if (!sequenceAdmission) clearCodeCommentsAfterCommit('send_success', codeCommentContexts)
      } else {
        draftMessage.remove()
        restoreSubmittedInput(submissionScopeKey, visibleSubmittedInput)
        restoreAttachments(submissionScopeKey, currentAttachments)
        restoreNewerInput()
        restoreRolledBackContext()
      }
      return Boolean(sent)
    }

    const queuedMessage = makeQueuedMessage()

    resetAttachments()
    clearSubmittedInput()
    if (!handoff && (paneIsBusy || followsSequence)) {
      if (paneIsBusy && options.interruptWhenBusy) {
        const sent = await interruptAndSendQueuedMessage(queuedMessage)
        if (!sent) {
          restoreSubmittedInput(inputScopeKey, submittedInput)
          restoreAttachments(inputScopeKey, currentAttachments)
        } else {
          clearCodeCommentsAfterCommit('send_success', codeCommentContexts)
        }
        return sent
      }
      setQueuedMessages(messages => [
        ...messages,
        followsSequence ? { ...queuedMessage, sequenceFollower: true } : queuedMessage,
      ])
      clearCodeCommentsAfterCommit('send_success', codeCommentContexts)
      if (paneIsBusy && options.guideWhenBusy) {
        await sendQueuedMessageAsGuidance(queuedMessage)
      }
      return true
    }

    let sendError: string | null = null
    const lifecycleBeforeSend = currentRuntimeTask
      ? lifecycleStore.getTask(currentRuntimeTask)
      : null
    const result = await sendRuntimeMessage(queuedMessage, {
      handoff,
      onError: nextError => {
        sendError = nextError
      },
    })
    if (result.queued && !result.sequenceQueued) {
      retainRuntimeQueuedMessage(queuedMessage, result.queuePosition)
    }
    if (result.accepted) {
      clearCodeCommentsAfterCommit('send_success', codeCommentContexts)
    } else if (!handoff && isRuntimeTaskBusyError(sendError)) {
      const lifecycleAfterSend = currentRuntimeTask
        ? lifecycleStore.getTask(currentRuntimeTask)
        : null
      if (runtimeTaskLifecycleTransitionChanged(lifecycleBeforeSend, lifecycleAfterSend)) {
        queuedMessageBusyBlocks.delete(queuedMessage.id)
      } else {
        queuedMessageBusyBlocks.set(queuedMessage.id, lifecycleBeforeSend)
      }
      setQueuedMessages(messages => [...messages, queuedMessage])
      clearCodeCommentsAfterCommit('send_success', codeCommentContexts)
    } else {
      restoreSubmittedInput(inputScopeKey, submittedInput)
      restoreAttachments(inputScopeKey, currentAttachments)
      setErrorForScope(inputScopeKey, sendError ?? i18n.t('workbench.project_chat_send_failed'))
    }
    return result.accepted || (!handoff && isRuntimeTaskBusyError(sendError))
  }

  return { send }
}
export type PaneSubmissionCommands = ReturnType<typeof createPaneSubmissionCommands>
