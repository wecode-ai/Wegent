import { RuntimeTaskKeySet } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskKeySet'
import { isRuntimeChatStreamDebugEnabled } from '@/stream/runtimeStreamDiagnostics'
import { isCreatingRuntimeTask } from '@/features/workbench/runtimePaneStatus'
import { createWorkbenchDeviceReconnect } from '@/features/workbench/workbenchDeviceReconnect'
import {
  subscribeWorkbenchWindowActivity,
  type WorkbenchWindowActivity,
} from '@/desktop/workbenchWindowActivity'
import { createPaneSessionDiagnostics } from './workbenchPaneSessionDiagnostics'
import { logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'
import type { SetStateAction } from 'react'
import type { RuntimeTranscriptLoader } from '@/types/workbench'
import { getRuntimeTaskLifecycleKey } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskMachine'
import { advancesHandoffSegment } from '@/features/workbench/runtimeTaskLifecycle/projection'
import {
  getRuntimeConversationMessages,
  getRuntimeConversationMetadata,
  getRuntimeConversationSnapshot,
  isLocalComposerAction,
  isRuntimeConversationArchived,
  runtimeConversationKey,
  subscribeRuntimeConversation,
} from '@/features/workbench/runtimeConversationCache'
import {
  abortableRuntimeRead,
  cancelledRuntimeRead,
} from '@/features/workbench/runtimeConversationReadCancellation'
import {
  createPaneSessionState,
  EMPTY_TRANSCRIPT_PAGE,
  type PaneSessionState,
  type PaneSessionStateActions,
} from './workbenchPaneSessionState'
import {
  createPaneSessionFrame,
  type PaneSessionExternal,
  type PaneTranscriptReader,
} from './workbenchPaneSessionFrame'
import { createPaneSessionView, isSamePaneSessionView } from './workbenchPaneSessionView'
import {
  deferHiddenConversationText,
  isTranscriptOnlyCommandUpdate,
  isTranscriptOnlyStreamingUpdate,
  type PaneTranscript,
} from './workbenchPaneConversationPresentation'
import type {
  PaneCommandContext,
  PaneCommands,
  PaneTransactionState,
} from './workbenchPaneCommandContext'
import { createPaneCoreCommands } from './workbenchPaneCoreCommands'
import { createPaneTranscriptCommands } from './workbenchPaneTranscriptCommands'
import { createPaneMessagesCommands } from './workbenchPaneMessagesCommands'
import { createPaneSubmissionCommands } from './workbenchPaneSubmissionCommands'
import { createPaneQueueGoalCommands } from './workbenchPaneQueueGoalCommands'
import { connectCodeComments } from './returnedCodeComments'
import { createRuntimeConversationSearchSource } from './runtimeConversationSearchSource'
import { hydrateRuntimePaneGoal, hydrateRuntimePaneTranscript } from './workbenchPaneHydration'
import {
  clearRuntimePaneGoalSeed,
  isPendingGoalVisibleForRuntimeTarget,
  runtimeTaskLoadTargetFromAddress,
  runtimeTaskLoadAddressKey,
} from './workbenchPaneSessionHelpers'

/** One pane owns query cancellation, local drafts and the shared conversation subscriptions. */
export function createWorkbenchPaneSessionSource(
  initial: PaneSessionExternal,
  separateTranscript = false
) {
  const reconnect = createWorkbenchDeviceReconnect()
  let external = initial
  let accountId = initial.workbench.state.user?.id
  let state = createPaneSessionState(initial.currentRuntimeTask)
  const lifecycleStore = initial.lifecycleStore
  const ownerKey = JSON.stringify([lifecycleStore.notificationScope, accountId ?? null])
  const listeners = new Set<() => void>()
  const taskSummaryListeners = new Set<() => void>()
  const transcriptListeners = new Set<(textOnly?: boolean) => void>()
  let readerController = new AbortController()
  let goalReaderController = new AbortController()
  let goalReadScope: readonly unknown[] | undefined
  let readScope: readonly unknown[] | undefined
  let waitingForCreation = false
  let queryRevision = 0
  let started = false
  let externalSignature: readonly unknown[] | undefined
  let queueKey: string | null = null
  let queueSend: PaneSessionExternal['workbench']['sendRuntimePaneMessage'] | undefined
  let releaseQueue: (() => void) | undefined
  let conversationKey: string | null | undefined
  let unsubscribeConversation: (() => void) | undefined
  let unsubscribeLifecycle: (() => void) | undefined
  let lifecycleKey: string | undefined
  let unsubscribeSearch: (() => void) | undefined
  let codeCommentScope: readonly unknown[] | undefined
  let disconnectCodeComments: (() => void) | undefined
  let stopWindowActivity: (() => void) | undefined
  let windowActivity: WorkbenchWindowActivity = 'foreground'
  const presentationActivity = (): WorkbenchWindowActivity =>
    external.presentationActive ? windowActivity : 'hidden'
  type Conversation = ReturnType<typeof getRuntimeConversationSnapshot>
  let presentedConversation:
    | { key: string; current: Conversation; visible: Conversation }
    | undefined
  const readPresentedConversation: typeof getRuntimeConversationSnapshot = address => {
    const key = runtimeConversationKey(address)
    const current = getRuntimeConversationSnapshot(address)
    const previous = presentedConversation?.key === key ? presentedConversation : undefined
    if (previous?.current === current && previous.visible === current) return current
    let visible = current
    if (presentationActivity() === 'hidden' && previous) {
      if (previous.current === current) return previous.visible
      visible = deferHiddenConversationText(current, previous.visible)
    }
    presentedConversation = { key, current, visible }
    return visible
  }
  let pendingStreamPresentation = false
  let conversationFrame: number | undefined
  let conversationTimer: ReturnType<typeof setTimeout> | undefined
  const cancelConversationPublication = () => {
    if (conversationFrame !== undefined) cancelAnimationFrame(conversationFrame)
    if (conversationTimer !== undefined) clearTimeout(conversationTimer)
    conversationFrame = undefined
    conversationTimer = undefined
  }
  const flushConversation = (streaming = false) => {
    cancelConversationPublication()
    pendingStreamPresentation = false
    if (isActive() && external.presentationActive) publish(streaming)
  }
  const presentStreamingProgress = () => {
    pendingStreamPresentation = true
    const activity = presentationActivity()
    if (activity === 'foreground') flushConversation(true)
    else if (activity === 'background' && conversationTimer === undefined)
      conversationTimer = setTimeout(() => flushConversation(true), 500)
  }
  const publishConversation = () => {
    if (conversationFrame !== undefined || conversationTimer !== undefined) return
    if (typeof requestAnimationFrame === 'function')
      conversationFrame = requestAnimationFrame(() => flushConversation())
    else conversationTimer = setTimeout(flushConversation, 16)
  }
  let publishing = false
  let publishAgain = false
  let reconciling = false
  let publishAfterReconcile = false

  const isActive = () => listeners.size > 0
  const currentInputScope = () => external.inputScopeKey
  const target = () => {
    const current = external.currentRuntimeTask
      ? runtimeTaskLoadTargetFromAddress(external.currentRuntimeTask)
      : null
    const retained = state.retainedRuntimeTaskLoadTarget
    const candidate = current ?? retained
    return candidate && !isRuntimeConversationArchived(candidate.address) ? candidate : null
  }
  let transcriptReader:
    | {
        controller: AbortController
        read: PaneSessionExternal['workbench']['loadRuntimeTranscriptForPane']
        port: PaneTranscriptReader
      }
    | undefined
  const readPort = () => {
    const controller = readerController
    const read = external.workbench.loadRuntimeTranscriptForPane
    if (transcriptReader?.controller === controller && transcriptReader.read === read)
      return transcriptReader.port
    const isCurrent = () =>
      isActive() && readerController === controller && !controller.signal.aborted
    const readTranscript: RuntimeTranscriptLoader = (address, options = {}) => {
      if (!isCurrent()) return Promise.reject(cancelledRuntimeRead())
      const signal = options.signal
        ? AbortSignal.any([controller.signal, options.signal])
        : controller.signal
      if (signal.aborted) return Promise.reject(cancelledRuntimeRead())
      return abortableRuntimeRead(read(address, { ...options, signal }), signal)
    }
    const port = { read: readTranscript, isCurrent }
    transcriptReader = { controller, read, port }
    return port
  }
  const frame = (readConversation = getRuntimeConversationSnapshot) =>
    createPaneSessionFrame(external, state, readPort(), readConversation)
  const diagnostics = createPaneSessionDiagnostics()
  const live: PaneTransactionState = {
    browserAnnotationCommandSequence: 0,
    draftEditVersions: initial.draftEditVersions,
    loadedRuntimeTranscript: null,
    displayedTranscriptIdentity: null as string | null,
    interruptAndSendInFlight: false,
    continuationInFlight: false,

    get codeCommentContexts() {
      return state.codeCommentContexts
    },
    get mounted() {
      return isActive()
    },
    inputRevision: 0,
    get activeInputScope() {
      return currentInputScope()
    },
    get refreshWorkLists() {
      return external.workbench.refreshWorkLists
    },
    get currentRuntimeTask() {
      return external.currentRuntimeTask
    },
    get runtimeTaskLoadTarget() {
      return target()
    },
    get loadedTranscriptRanges() {
      return state.loadedTranscriptRanges
    },
    get messages() {
      const current = target()
      return current ? getRuntimeConversationMessages(current.address) : state.draftMessages
    },
  }
  const actions = Object.fromEntries(
    (Object.keys(state) as (keyof PaneSessionState)[]).map(key => [
      `set${key[0].toUpperCase()}${key.slice(1)}`,
      (value: SetStateAction<PaneSessionState[typeof key]>) => {
        const next = typeof value === 'function' ? value(state[key] as never) : value
        if (Object.is(next, state[key])) return
        state = { ...state, [key]: next }
        publish()
        if (key === 'transcriptReloadVersion') reconcile()
      },
    ])
  ) as PaneSessionStateActions
  const bind = (): PaneCommandContext => {
    const context: PaneCommandContext = {
      ownerKey,
      frame: frame(),
      actions,
      live,
      get commands() {
        return commands
      },
    }
    const commands = {
      ...createPaneCoreCommands(context),
      ...createPaneTranscriptCommands(context),
      ...createPaneMessagesCommands(context),
      ...createPaneSubmissionCommands(context),
      ...createPaneQueueGoalCommands(context),
    }
    return context
  }
  const searchOptions = () => ({
    target: target(),
    getTarget: () => (isActive() ? target() : null),
    searchTranscript: external.workbench.searchRuntimeTranscriptForPane,
    loadTranscript: readPort().read,
    reloadRevision: queryRevision,
  })
  const search = createRuntimeConversationSearchSource(searchOptions())
  const attachmentCommands: Pick<
    PaneSessionExternal['attachmentState'],
    'handleFileSelect' | 'removeAttachment' | 'dismissAttachmentError'
  > = {
    handleFileSelect: files => external.attachmentState.handleFileSelect(files),
    removeAttachment: id => external.attachmentState.removeAttachment(id),
    dismissAttachmentError: filename => external.attachmentState.dismissAttachmentError(filename),
  }

  const commands: PaneCommands = {
    getInput: () => external.workbench.projectChat.draftStore.read(currentInputScope()).value,
    setQueuedMessages: (...args: Parameters<PaneCommands['setQueuedMessages']>) => {
      return bind().commands.setQueuedMessages(...args)
    },
    setQueuedMessagesPaused: (...args: Parameters<PaneCommands['setQueuedMessagesPaused']>) => {
      return bind().commands.setQueuedMessagesPaused(...args)
    },
    scopedSetInput: (...args: Parameters<PaneCommands['scopedSetInput']>) => {
      return bind().commands.scopedSetInput(...args)
    },
    replaceInputForScope: (...args: Parameters<PaneCommands['replaceInputForScope']>) => {
      return bind().commands.replaceInputForScope(...args)
    },
    replaceInput: (...args: Parameters<PaneCommands['replaceInput']>) => {
      return bind().commands.replaceInput(...args)
    },
    getDraftEditVersion: (...args: Parameters<PaneCommands['getDraftEditVersion']>) => {
      return bind().commands.getDraftEditVersion(...args)
    },
    setErrorForScope: (...args: Parameters<PaneCommands['setErrorForScope']>) => {
      return bind().commands.setErrorForScope(...args)
    },
    setError: (...args: Parameters<PaneCommands['setError']>) => {
      return bind().commands.setError(...args)
    },
    clearError: (...args: Parameters<PaneCommands['clearError']>) => {
      return bind().commands.clearError(...args)
    },
    onDraftEdit: (...args: Parameters<PaneCommands['onDraftEdit']>) => {
      return bind().commands.onDraftEdit(...args)
    },
    clearCodeCommentsAfterCommit: (
      ...args: Parameters<PaneCommands['clearCodeCommentsAfterCommit']>
    ) => {
      return bind().commands.clearCodeCommentsAfterCommit(...args)
    },
    setGoalDraftActive: (...args: Parameters<PaneCommands['setGoalDraftActive']>) => {
      return bind().commands.setGoalDraftActive(...args)
    },
    dispatchMessages: (...args: Parameters<PaneCommands['dispatchMessages']>) => {
      return bind().commands.dispatchMessages(...args)
    },
    readCurrentPaneBusy: (...args: Parameters<PaneCommands['readCurrentPaneBusy']>) => {
      return bind().commands.readCurrentPaneBusy(...args)
    },
    reloadRuntimeTranscript: (...args: Parameters<PaneCommands['reloadRuntimeTranscript']>) => {
      return bind().commands.reloadRuntimeTranscript(...args)
    },
    loadMoreTranscriptBefore: (...args: Parameters<PaneCommands['loadMoreTranscriptBefore']>) => {
      if (!isActive()) return Promise.resolve(undefined)
      return bind().commands.loadMoreTranscriptBefore(...args)
    },
    loadTurnNavigation: () => {
      if (!isActive()) return Promise.resolve(undefined)
      return bind().commands.loadTurnNavigation()
    },
    loadTranscriptTurnNavigationItem: (
      ...args: Parameters<PaneCommands['loadTranscriptTurnNavigationItem']>
    ) => {
      if (!isActive()) return Promise.resolve(undefined)
      return bind().commands.loadTranscriptTurnNavigationItem(...args)
    },
    loadTranscriptGap: (...args: Parameters<PaneCommands['loadTranscriptGap']>) => {
      if (!isActive()) return Promise.resolve(undefined)
      return bind().commands.loadTranscriptGap(...args)
    },
    getRuntimeModelFields: (...args: Parameters<PaneCommands['getRuntimeModelFields']>) => {
      return bind().commands.getRuntimeModelFields(...args)
    },
    appendLocalUserMessage: (...args: Parameters<PaneCommands['appendLocalUserMessage']>) => {
      return bind().commands.appendLocalUserMessage(...args)
    },
    applyLocalRequestUserInputResponses: (
      ...args: Parameters<PaneCommands['applyLocalRequestUserInputResponses']>
    ) => {
      return bind().commands.applyLocalRequestUserInputResponses(...args)
    },
    sendRuntimeMessage: (...args: Parameters<PaneCommands['sendRuntimeMessage']>) => {
      if (!isActive()) return Promise.resolve({ accepted: false, queued: false })
      return bind().commands.sendRuntimeMessage(...args)
    },
    retainRuntimeQueuedMessage: (
      ...args: Parameters<PaneCommands['retainRuntimeQueuedMessage']>
    ) => {
      return bind().commands.retainRuntimeQueuedMessage(...args)
    },
    interruptAndSendQueuedMessage: (
      ...args: Parameters<PaneCommands['interruptAndSendQueuedMessage']>
    ) => {
      if (!isActive()) return Promise.resolve(false)
      return bind().commands.interruptAndSendQueuedMessage(...args)
    },
    dispatchContinuation: (...args: Parameters<PaneCommands['dispatchContinuation']>) => {
      if (!isActive()) return Promise.resolve(false)
      return bind().commands.dispatchContinuation(...args)
    },
    sendContinuation: (...args: Parameters<PaneCommands['sendContinuation']>) => {
      if (!isActive()) return Promise.resolve(false)
      return bind().commands.sendContinuation(...args)
    },
    retryFailedMessageInPane: (...args: Parameters<PaneCommands['retryFailedMessageInPane']>) => {
      if (!isActive()) return Promise.resolve(false)
      return bind().commands.retryFailedMessageInPane(...args)
    },
    editLastUserMessageInPane: (...args: Parameters<PaneCommands['editLastUserMessageInPane']>) => {
      if (!isActive()) return Promise.resolve(false)
      return bind().commands.editLastUserMessageInPane(...args)
    },
    ignoreRequestUserInput: (...args: Parameters<PaneCommands['ignoreRequestUserInput']>) => {
      if (!isActive()) return Promise.resolve(undefined)
      return bind().commands.ignoreRequestUserInput(...args)
    },
    skipRequestUserInput: (...args: Parameters<PaneCommands['skipRequestUserInput']>) => {
      if (!isActive()) return
      return bind().commands.skipRequestUserInput(...args)
    },
    sendQueuedMessage: (...args: Parameters<PaneCommands['sendQueuedMessage']>) => {
      if (!isActive()) return Promise.resolve(undefined)
      return bind().commands.sendQueuedMessage(...args)
    },
    sendQueuedMessageAsGuidance: (
      ...args: Parameters<PaneCommands['sendQueuedMessageAsGuidance']>
    ) => {
      if (!isActive()) return Promise.resolve(false)
      return bind().commands.sendQueuedMessageAsGuidance(...args)
    },
    setDefaultCollaborationMode: (
      ...args: Parameters<PaneCommands['setDefaultCollaborationMode']>
    ) => {
      return bind().commands.setDefaultCollaborationMode(...args)
    },
    sendRequestUserInputResponse: (
      ...args: Parameters<PaneCommands['sendRequestUserInputResponse']>
    ) => {
      if (!isActive()) return Promise.resolve(false)
      return bind().commands.sendRequestUserInputResponse(...args)
    },
    send: (...args: Parameters<PaneCommands['send']>) => {
      if (!isActive()) return Promise.resolve(false)
      return bind().commands.send(...args)
    },
    addCodeComment: (...args: Parameters<PaneCommands['addCodeComment']>) => {
      return bind().commands.addCodeComment(...args)
    },
    replaceBrowserCodeComments: (
      ...args: Parameters<PaneCommands['replaceBrowserCodeComments']>
    ) => {
      return bind().commands.replaceBrowserCodeComments(...args)
    },
    removeBrowserCodeComments: (...args: Parameters<PaneCommands['removeBrowserCodeComments']>) => {
      return bind().commands.removeBrowserCodeComments(...args)
    },
    clearCodeComments: (...args: Parameters<PaneCommands['clearCodeComments']>) => {
      return bind().commands.clearCodeComments(...args)
    },
    cancelQueuedMessage: (...args: Parameters<PaneCommands['cancelQueuedMessage']>) => {
      if (!isActive()) return Promise.resolve(undefined)
      return bind().commands.cancelQueuedMessage(...args)
    },
    forceStartQueuedMessage: (...args: Parameters<PaneCommands['forceStartQueuedMessage']>) => {
      if (!isActive()) return Promise.resolve(undefined)
      return bind().commands.forceStartQueuedMessage(...args)
    },
    retryQueuedMessage: (...args: Parameters<PaneCommands['retryQueuedMessage']>) => {
      if (!isActive()) return
      return bind().commands.retryQueuedMessage(...args)
    },
    resumeQueuedMessages: (...args: Parameters<PaneCommands['resumeQueuedMessages']>) => {
      if (!isActive()) return
      return bind().commands.resumeQueuedMessages(...args)
    },
    resumeQueuedMessagesWithInput: (
      ...args: Parameters<PaneCommands['resumeQueuedMessagesWithInput']>
    ) => {
      if (!isActive()) return Promise.resolve(false)
      return bind().commands.resumeQueuedMessagesWithInput(...args)
    },
    clearQueuedMessages: (...args: Parameters<PaneCommands['clearQueuedMessages']>) => {
      return bind().commands.clearQueuedMessages(...args)
    },
    reorderQueuedMessages: (...args: Parameters<PaneCommands['reorderQueuedMessages']>) => {
      return bind().commands.reorderQueuedMessages(...args)
    },
    editQueuedMessage: (...args: Parameters<PaneCommands['editQueuedMessage']>) => {
      return bind().commands.editQueuedMessage(...args)
    },
    sendQueuedAsGuidance: (...args: Parameters<PaneCommands['sendQueuedAsGuidance']>) => {
      if (!isActive()) return Promise.resolve(undefined)
      return bind().commands.sendQueuedAsGuidance(...args)
    },
    interruptAndSendQueued: (...args: Parameters<PaneCommands['interruptAndSendQueued']>) => {
      if (!isActive()) return Promise.resolve(undefined)
      return bind().commands.interruptAndSendQueued(...args)
    },
    compactContext: (...args: Parameters<PaneCommands['compactContext']>) => {
      if (!isActive()) return Promise.resolve(false)
      return bind().commands.compactContext(...args)
    },
    setCurrentGoal: (...args: Parameters<PaneCommands['setCurrentGoal']>) => {
      if (!isActive()) return Promise.resolve(false)
      return bind().commands.setCurrentGoal(...args)
    },
    cancelGoalDraft: (...args: Parameters<PaneCommands['cancelGoalDraft']>) => {
      return bind().commands.cancelGoalDraft(...args)
    },
    editCurrentGoal: (...args: Parameters<PaneCommands['editCurrentGoal']>) => {
      return bind().commands.editCurrentGoal(...args)
    },
    updateCurrentGoalStatus: (...args: Parameters<PaneCommands['updateCurrentGoalStatus']>) => {
      if (!isActive()) return Promise.resolve(false)
      return bind().commands.updateCurrentGoalStatus(...args)
    },
    pauseCurrentGoal: (...args: Parameters<PaneCommands['pauseCurrentGoal']>) => {
      return bind().commands.pauseCurrentGoal(...args)
    },
    resumeCurrentGoal: (...args: Parameters<PaneCommands['resumeCurrentGoal']>) => {
      if (!isActive()) return Promise.resolve(false)
      return bind().commands.resumeCurrentGoal(...args)
    },
    pauseCurrentResponse: (...args: Parameters<PaneCommands['pauseCurrentResponse']>) => {
      if (!isActive()) return Promise.resolve()
      return bind().commands.pauseCurrentResponse(...args)
    },
    clearCurrentGoal: (...args: Parameters<PaneCommands['clearCurrentGoal']>) => {
      if (!isActive()) return Promise.resolve(false)
      return bind().commands.clearCurrentGoal(...args)
    },
    cancelGuidanceMessage: (...args: Parameters<PaneCommands['cancelGuidanceMessage']>) => {
      return bind().commands.cancelGuidanceMessage(...args)
    },
    setInput: (...args: Parameters<PaneCommands['setInput']>) => {
      return bind().commands.setInput(...args)
    },
  }
  let lastFrame = frame(readPresentedConversation)
  let lastExternal = external
  let lastState = state
  let snapshot = createPaneSessionView(lastFrame, commands, search, attachmentCommands)
  let transcriptSnapshot = { messages: snapshot.messages, turns: snapshot.turns }
  let displaySnapshot = transcriptSnapshot
  let terminalMessages = snapshot.messages
  function hasPlainTextTails(next: typeof transcriptSnapshot) {
    const before = transcriptSnapshot.messages.at(-1)
    const after = next.messages.at(-1)
    return (
      !before?.blocks?.length &&
      !after?.blocks?.length &&
      !before?.error &&
      !after?.error &&
      !before?.connectorAuth &&
      !after?.connectorAuth
    )
  }
  function canReuseDisplayCheck(next: typeof transcriptSnapshot) {
    // Tool output and authorization objects can change without a new snapshot.
    return next === displaySnapshot && hasPlainTextTails(next)
  }
  const transcript: PaneTranscript = {
    getSnapshot: () => transcriptSnapshot,
    readDisplaySnapshot(atDeadline) {
      // Read a queued append for this paint without waking other transcript subscribers.
      if (
        atDeadline &&
        separateTranscript &&
        isActive() &&
        presentationActivity() === 'foreground'
      ) {
        const next = liveTranscriptCandidate()
        if (
          next &&
          !canReuseDisplayCheck(next) &&
          isTranscriptOnlyStreamingUpdate(transcriptSnapshot, next, 'deadline')
        )
          displaySnapshot = next
      }
      return displaySnapshot
    },
    getTerminalMessages: () => terminalMessages,
    subscribe(listener) {
      transcriptListeners.add(listener)
      return () => {
        transcriptListeners.delete(listener)
      }
    },
  }
  const differs = (previous: readonly unknown[] | undefined, next: readonly unknown[]) =>
    !previous || next.some((value, index) => !Object.is(value, previous[index]))
  function liveTranscriptCandidate() {
    const current = lastFrame.runtimeTaskLoadTarget
    if (
      !current ||
      lastExternal !== external ||
      lastState !== state ||
      isRuntimeConversationArchived(current.address) ||
      // Goal projection and its seed reconciliation depend on the current transcript.
      lastFrame.goal ||
      lastFrame.threadGoal ||
      lifecycleStore.getTask(lastFrame.lifecycleAddress) !== lastFrame.taskLifecycle
    ) {
      return null
    }
    const metadata = getRuntimeConversationMetadata(current.address)
    if (
      metadata.goal !== lastFrame.threadGoal ||
      metadata.taskPlan !== lastFrame.taskPlan ||
      metadata.subagentStatuses !== lastFrame.subagentStatuses
    ) {
      return null
    }
    const next = readPresentedConversation(current.address)
    const before = transcriptSnapshot.messages.at(-1)
    const after = next.messages.at(-1)
    if (next.messages === transcriptSnapshot.messages && next.turns === transcriptSnapshot.turns) {
      // An immediate task notification can publish the queued text before its timer fires.
      return before?.role === 'assistant' &&
        before.status === 'streaming' &&
        canReuseDisplayCheck(transcriptSnapshot)
        ? transcriptSnapshot
        : null
    }
    return before &&
      after &&
      before.id === after.id &&
      before.status === after.status &&
      Boolean(before.content) === Boolean(after.content) &&
      Boolean(before.blocks?.length) === Boolean(after.blocks?.length) &&
      next.messages.length === transcriptSnapshot.messages.length
      ? next
      : null
  }
  function publish(streaming = false) {
    // Search and history can both reset synchronously on a target change.
    // Expose the new target only once its page and search state agree.
    if (reconciling) {
      publishAfterReconcile = true
      return
    }
    if (publishing) {
      publishAgain = true
      return
    }
    publishing = true
    try {
      do {
        publishAgain = false
        const streamingTranscript =
          separateTranscript && streaming ? liveTranscriptCandidate() : null
        if (streamingTranscript === transcriptSnapshot) {
          streaming = false
          continue
        }
        if (
          streamingTranscript &&
          (canReuseDisplayCheck(streamingTranscript) ||
            isTranscriptOnlyStreamingUpdate(transcriptSnapshot, streamingTranscript))
        ) {
          transcriptSnapshot = streamingTranscript
          displaySnapshot = streamingTranscript
          if (isActive()) diagnostics.updateMessages(streamingTranscript.messages)
          for (const listener of transcriptListeners) listener(true)
          streaming = false
          continue
        }
        const current = frame(readPresentedConversation)
        if (
          current.runtimeTaskLoadTarget &&
          current.threadGoal &&
          current.threadGoal.threadId !== 'pending'
        ) {
          clearRuntimePaneGoalSeed(current.runtimeTaskLoadTarget.address, ownerKey)
          if (
            state.pendingGoalState &&
            isPendingGoalVisibleForRuntimeTarget(
              state.pendingGoalState,
              current.runtimeTaskLoadTarget.address
            )
          ) {
            state = { ...state, pendingGoalState: null }
            streaming = false
            publishAgain = true
            continue
          }
        }
        const taskChanged = lastFrame.taskLifecycle?.task !== current.taskLifecycle?.task
        lastFrame = current
        lastExternal = external
        lastState = state
        const { messages, turns } = current
        const transcriptChanged =
          messages !== transcriptSnapshot.messages || turns !== transcriptSnapshot.turns
        const nextTranscript = transcriptChanged ? { messages, turns } : transcriptSnapshot
        // A task notification may read a queued append before the stream timer.
        // Preserve immediate delivery without invalidating the pane or the terminal view.
        const textOnly =
          separateTranscript &&
          transcriptChanged &&
          (streaming || hasPlainTextTails(nextTranscript)) &&
          (streamingTranscript?.messages !== messages || streamingTranscript.turns !== turns) &&
          isTranscriptOnlyStreamingUpdate(
            transcriptSnapshot,
            nextTranscript,
            streaming ? 'stream' : 'notification'
          )
        const transcriptOnly =
          separateTranscript &&
          (!transcriptChanged ||
            textOnly ||
            isTranscriptOnlyCommandUpdate(transcriptSnapshot, nextTranscript))
        if (transcriptChanged) {
          if (!textOnly) terminalMessages = messages
          const tail = messages.at(-1)
          const previousTail = transcriptSnapshot.messages.at(-1)
          if (
            tail?.role === 'assistant' &&
            (previousTail?.id !== tail.id ||
              previousTail.status !== tail.status ||
              Boolean(previousTail.content) !== Boolean(tail.content) ||
              Boolean(previousTail.blocks?.length) !== Boolean(tail.blocks?.length)) &&
            isRuntimeChatStreamDebugEnabled()
          ) {
            logRuntimeTaskCreateStage('pane-assistant-published', {
              taskId: current.lifecycleAddress?.taskId ?? null,
              deviceId: current.lifecycleAddress?.deviceId ?? null,
              turnId: tail.turnId ?? tail.subtaskId ?? null,
              status: tail.status,
              hasContent: Boolean(tail.content),
              blockCount: tail.blocks?.length ?? 0,
              windowActivity: presentationActivity(),
            })
          }
        }
        if (transcriptChanged) displaySnapshot = nextTranscript
        transcriptSnapshot = nextTranscript
        const next = createPaneSessionView(
          current,
          commands,
          search,
          attachmentCommands,
          snapshot.persistentTiming
        )
        const paneChanged = !isSamePaneSessionView(snapshot, next, transcriptOnly)
        if (paneChanged) snapshot = next
        if (isActive()) diagnostics.observe(current)
        if (paneChanged) for (const listener of listeners) listener()
        if (taskChanged) for (const listener of taskSummaryListeners) listener()
        if (transcriptChanged)
          for (const listener of transcriptListeners) listener(streaming && textOnly)
        streaming = false
      } while (publishAgain)
    } finally {
      publishing = false
    }
  }
  function reconcileGoal(runtimeTarget: ReturnType<typeof target>, creating: boolean) {
    if (!isActive()) return
    const nextScope = [runtimeTarget?.key, external.workbench.getRuntimeGoal, creating]
    if (!differs(goalReadScope, nextScope)) return
    goalReadScope = nextScope
    goalReaderController.abort()
    goalReaderController = new AbortController()
    if (runtimeTarget) hydrateRuntimePaneGoal(bind(), goalReaderController.signal)
  }
  function reconcile(refreshView = false) {
    if (!isActive()) return
    publishAfterReconcile ||= refreshView
    if (reconciling) return
    reconciling = true
    try {
      let current = frame()
      reconnect.update({
        deviceId: current.runtimeTaskLoadTarget?.address.deviceId,
        devices: current.workbenchState.devices,
        onReconnect: commands.reloadRuntimeTranscript,
      })
      const retained = current.ownerArchived
        ? null
        : (current.currentRuntimeTaskLoadTarget ?? state.retainedRuntimeTaskLoadTarget)
      if (retained?.address !== state.retainedRuntimeTaskLoadTarget?.address) {
        state = { ...state, retainedRuntimeTaskLoadTarget: retained }
        current = frame()
      }
      const address = current.lifecycleAddress
      const nextLifecycleKey = address ? getRuntimeTaskLifecycleKey(address) : undefined
      if (nextLifecycleKey !== lifecycleKey) {
        lifecycleKey = nextLifecycleKey
        unsubscribeLifecycle?.()
        unsubscribeLifecycle = address
          ? lifecycleStore.subscribeTask(address, () => {
              if (!isActive()) return
              const lifecycle = lifecycleStore.getTask(address)
              // A rename removes the provisional address before the pane receives its successor.
              if (waitingForCreation && !lifecycle) return
              const creating = isCreatingRuntimeTask(lifecycle)
              if (waitingForCreation && !creating) reconcile()
              else reconcileGoal(target(), creating)
              // A handoff must retarget commands before the next input. Ordinary turn
              // metadata and the transcript share one foreground frame.
              if (!external.presentationActive || presentationActivity() !== 'foreground') publish()
              else if (
                lifecycle?.task &&
                advancesHandoffSegment(lastFrame.taskLifecycle?.task ?? null, lifecycle.task)
              )
                flushConversation()
              else publishConversation()
            })
          : undefined
      }
      const nextQueueKey = current.queuedMessageScopeKey
      if (queueKey !== nextQueueKey || queueSend !== current.sendRuntimePaneMessage) {
        queueKey = nextQueueKey
        queueSend = current.sendRuntimePaneMessage
        releaseQueue?.()
        releaseQueue = current.queueController?.attach({
          lifecycleStore,
          sendRuntimePaneMessage: current.sendRuntimePaneMessage,
        })
      }
      const observedTarget = current.candidateRuntimeTaskLoadTarget
      const nextConversationKey = observedTarget
        ? `${observedTarget.key}:${current.ownerArchived}`
        : null
      if (conversationKey !== nextConversationKey) {
        conversationKey = nextConversationKey
        unsubscribeConversation?.()
        cancelConversationPublication()
        pendingStreamPresentation = false
        unsubscribeConversation = observedTarget
          ? subscribeRuntimeConversation(
              observedTarget.address,
              (action, coalesced) => {
                if (!isActive() || !external.presentationActive) return
                if (coalesced) presentStreamingProgress()
                else if (!action) {
                  reconcile()
                  flushConversation()
                } else if (windowActivity !== 'foreground' || isLocalComposerAction(action))
                  flushConversation()
                else publishConversation()
              },
              { retainWhileSubscribed: !current.ownerArchived }
            )
          : undefined
      }
      // A resubscription can also land between removal of the provisional
      // lifecycle and delivery of its successor. Absence is not acceptance.
      const loadTarget = current.runtimeTaskLoadTarget
      waitingForCreation = Boolean(
        loadTarget &&
        (current.paneStatus.isCreatingTask ||
          (waitingForCreation && !current.taskLifecycle && readScope?.[0] === loadTarget.key))
      )
      reconcileGoal(loadTarget, waitingForCreation)
      const nextReadScope = [
        current.runtimeTaskLoadTarget?.key,
        waitingForCreation,
        state.transcriptReloadVersion,
      ]
      const readScopeChanged = differs(readScope, nextReadScope)
      if (readScopeChanged) {
        const previousTarget = readScope?.[0]
        readScope = nextReadScope
        readerController.abort()
        readerController = new AbortController()
        queryRevision++
        if (
          state.answeredRequestUserInputIds.size &&
          previousTarget !== current.runtimeTaskLoadTarget?.key
        )
          state = { ...state, answeredRequestUserInputIds: new RuntimeTaskKeySet() }
      }
      const { draftStore } = external.workbench.projectChat
      const nextCodeCommentScope = [draftStore, currentInputScope()]
      if (differs(codeCommentScope, nextCodeCommentScope)) {
        codeCommentScope = nextCodeCommentScope
        disconnectCodeComments?.()
        disconnectCodeComments = connectCodeComments(draftStore, currentInputScope(), {
          read: () => state.codeCommentContexts,
          receive: comments =>
            actions.setCodeCommentContexts(current => {
              const unique = new Map(current.map(comment => [comment.id, comment]))
              for (const comment of comments)
                if (!unique.has(comment.id)) unique.set(comment.id, comment)
              return [...unique.values()]
            }),
        })
      }
      unsubscribeSearch ??= search.subscribe(publish)
      search.updateOptions(searchOptions())
      if (readScopeChanged) {
        const targetContext = bind()
        if (!waitingForCreation && targetContext.frame.runtimeTaskLoadTarget) {
          hydrateRuntimePaneTranscript(targetContext, readerController.signal, changes => {
            state = { ...state, ...changes }
            publish()
          })
        } else {
          live.loadedRuntimeTranscript = null
          live.displayedTranscriptIdentity = null
          state = {
            ...state,
            ...EMPTY_TRANSCRIPT_PAGE,
            transcriptLoadingKey: null,
            transcriptError: null,
            transcriptLoadingMoreBeforeKey: null,
          }
        }
      }
    } finally {
      reconciling = false
    }
    if (publishAfterReconcile) {
      publishAfterReconcile = false
      publish()
    }
  }
  return {
    ownerKey,
    matches(next: PaneSessionExternal) {
      const nextId = next.workbench.state.user?.id
      return (
        next.lifecycleStore === lifecycleStore &&
        (accountId === undefined || nextId == null || nextId === accountId)
      )
    },
    getSnapshot: () => snapshot,
    transcript,
    subscribeTaskSummary(listener: () => void) {
      taskSummaryListeners.add(listener)
      return () => {
        taskSummaryListeners.delete(listener)
      }
    },
    subscribe(next: PaneSessionExternal, listener: () => void) {
      const previousInputScope = currentInputScope()
      if (external.presentationActive && !next.presentationActive) {
        cancelConversationPublication()
        pendingStreamPresentation = false
      }
      external = next
      accountId ??= next.workbench.state.user?.id
      listeners.add(listener)
      if (previousInputScope !== currentInputScope()) {
        live.inputRevision += 1
        if (state.draftMessages.length > 0) {
          state = { ...state, draftMessages: [] }
        }
      }
      const chat = next.workbench.projectChat
      const inputScope = currentInputScope()
      const signature = [
        next.t,
        next.workbench.state.devices,
        next.currentRuntimeTask ? runtimeTaskLoadAddressKey(next.currentRuntimeTask) : null,
        next.currentRuntimeTask?.workspacePath,
        next.workbench.state.runtimeWork,
        inputScope,
        next.projectId,
        chat.draftStore,
        chat.setInputForScope,
        chat.composerErrorByScope?.[inputScope],
        chat.composerError,
        chat.goalDraftActiveByScope?.[inputScope],
        next.attachmentState.attachments,
        next.attachmentState.uploadingFiles,
        next.attachmentState.errors,
        next.debugSnapshotEnabled,
        next.presentationActive,
      ]
      const changed = differs(externalSignature, signature)
      externalSignature = signature
      const resuming = !started
      if (!started) {
        started = true
        stopWindowActivity = subscribeWorkbenchWindowActivity(activity => {
          const resumed =
            (windowActivity === 'hidden' && activity !== 'hidden') ||
            (activity === 'foreground' && windowActivity !== 'foreground')
          windowActivity = activity
          if (resumed) flushConversation()
          else if (pendingStreamPresentation) {
            cancelConversationPublication()
            presentStreamingProgress()
          }
        })
      }
      reconcile(changed || resuming)
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (listeners.size) return
          started = false
          readerController.abort()
          goalReaderController.abort()
          goalReadScope = undefined
          cancelConversationPublication()
          pendingStreamPresentation = false
          stopWindowActivity?.()
          stopWindowActivity = undefined
          windowActivity = 'foreground'
          presentedConversation = undefined
          readScope = undefined
          releaseQueue?.()
          releaseQueue = undefined
          queueKey = null
          queueSend = undefined
          unsubscribeConversation?.()
          unsubscribeConversation = undefined
          conversationKey = undefined
          unsubscribeLifecycle?.()
          unsubscribeLifecycle = undefined
          lifecycleKey = undefined
          unsubscribeSearch?.()
          unsubscribeSearch = undefined
          disconnectCodeComments?.()
          disconnectCodeComments = undefined
          codeCommentScope = undefined
          diagnostics.dispose()
        })
      }
    },
  }
}
