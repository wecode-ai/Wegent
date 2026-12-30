import { CapabilityTip } from '@/features/discovery/CapabilityTip'
import { suggestedCapability } from '@/features/discovery/capabilitySuggestions'
import { useDesktopPaneMessageSequence } from './useDesktopPaneMessageSequence'
import { findRuntimeProvider, resolveRuntimeProvider, supportsRuntimeCapability } from '@/providers'
import { PersonalPipelineConfirmation } from '@/components/chat/PersonalPipelineConfirmation'
import { memo, useCallback, useLayoutEffect, useId, useMemo, useRef, useState } from 'react'
import { ComposerCatalogContext } from '@/components/chat/composer/ComposerCatalogContext'
import { ModelSelector } from '@/components/chat/composer/ModelSelector'
import { useRuntimeComposerCatalog } from '@/components/chat/composer/useRuntimeComposerCatalog'
import { requestUserInputPayloadKey } from '@/components/chat/requestUserInputMessages'
import { PluginWorkspaceConversationResult } from '@/components/plugins/PluginWorkspaceConversationResult'
import { TemporaryConnectionApprovals } from '@/components/plugins/TemporaryConnectionApprovals'
import { updateAppPreferences } from '@/desktop/appPreferences'
import { localHarnessLabel } from '@/lib/local-harness'
import { findWorkbenchDevice } from '@/lib/workbench-device'
import { cn } from '@/lib/utils'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ChevronRight, Loader2, MessageCircle } from 'lucide-react'
import { BrowserMentionChatInput } from './BrowserMentionChatInput'
import { CentralHarnessTerminal } from './CentralHarnessTerminal'
import { DesktopConversationComposerContext } from './DesktopConversationComposerContext'
import { DESKTOP_MESSAGE_LIST_CLASS, DESKTOP_MESSAGE_LIST_WIDTH_CLASS } from './desktopChatLayout'
import { DesktopEmptyTaskLauncher } from './DesktopEmptyTaskLauncher'
import { ScrollableMessageArea } from '@/components/chat/ScrollableMessageArea'
import {
  DESKTOP_SCROLL_TO_BOTTOM_BUTTON_CLASS,
  DESKTOP_STICKY_COMPOSER_BACKDROP_CLASS,
  DESKTOP_STICKY_COMPOSER_FOOTER_CLASS,
  DESKTOP_STICKY_COMPOSER_LAYER_CLASS,
} from './desktopWorkbenchMainHelpers'
import type { DesktopWorkbenchPaneRenderModel } from './desktopWorkbenchPaneChrome'
import { DeviceStatusPrompt } from './DeviceStatusPrompt'
import { TaskDetailScrollArea } from './TaskDetailScrollArea'
import { SupervisorSuggestionCards } from './TaskSupervisorControl'
import {
  HandoffRecoveryBanner,
  HandoffSegmentDivider,
  PendingHandoffBanner,
} from '@/components/chat/HandoffSegmentDivider'
import { runtimeProjectWorkKey } from '@/lib/runtime-project'
import { TaskIssueShare, type TaskIssueShareHandle } from '@/features/todo/TaskIssueShare'
import type { LocalHarnessModelOption } from '@/features/local-harness/localHarnessModels'
import { WorkbenchHarnessModelSelector } from './WorkbenchHarnessModelSelector'
import {
  WorkbenchHarnessSelector,
  type WorkbenchHarnessSelectorProps,
} from './WorkbenchHarnessSelector'
import { useWorkbenchParallelModels } from './useWorkbenchParallelModels'
import { useDesktopConversationMessageActions } from './useDesktopConversationMessageActions'
import { requestOpenCloudDeviceSettings } from './workbenchShellEvents'
import { WorktreeCreationStatus } from './WorktreeCreationStatus'
import type { RuntimeTaskAddress } from '@/types/api'

import { useRuntimeInteractions } from '@/features/notifications/RuntimeInteractionsContext'
import { runtimeConversationTurnGuidanceIds } from '@wegent/chat-core/runtime-conversation-turns'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import type { RequestUserInputPayload } from '@wegent/chat-core/runtime'

const ignoreUnavailableAction = () => undefined

const PendingInteractionView = memo(function PendingInteractionView({
  deviceId,
  taskId,
  payload,
  observe,
}: {
  deviceId: string | undefined
  taskId: string | undefined
  payload: RequestUserInputPayload
  observe: DesktopWorkbenchPaneRenderModel['observeInteractionView']
}) {
  const interactions = useRuntimeInteractions()
  const owner = useId()
  const register = interactions?.registerView
  const key = requestUserInputPayloadKey(payload)
  const viewedId =
    key === null
      ? undefined
      : interactions?.pending.findLast(item => {
          if (item.task.address.deviceId !== deviceId || item.task.address.taskId !== taskId)
            return false
          const pending = item.payload
          return (
            requestUserInputPayloadKey(pending) === key ||
            (!payload.interactionScope &&
              (pending.requestId ?? pending.request_id ?? pending.itemId ?? pending.item_id) ===
                (payload.requestId ?? payload.request_id ?? payload.itemId ?? payload.item_id))
          )
        })?.id
  useLayoutEffect(() => {
    if (register && viewedId) return observe({ register, owner, id: viewedId })
  }, [observe, owner, register, viewedId])
  return null
})

export function DesktopWorkbenchConversationView({
  model,
  showPageTopBar,
}: {
  model: DesktopWorkbenchPaneRenderModel
  showPageTopBar: boolean
}) {
  const {
    activeNewChatRuntime,
    paneContext: { currentRuntimeTask, services, t, devices },
    workspaceTargets: { activeDeviceId, composerWorkspaceTarget },
  } = model
  const requestedDeviceId = currentRuntimeTask?.deviceId ?? activeDeviceId
  const deviceId = findWorkbenchDevice(devices, requestedDeviceId)?.device_id ?? requestedDeviceId
  const catalog = useRuntimeComposerCatalog(
    deviceId
      ? currentRuntimeTask
        ? { ...currentRuntimeTask, deviceId }
        : {
            deviceId,
            scope: 'workspace',
            workspacePath: composerWorkspaceTarget?.path ?? null,
            runtime: activeNewChatRuntime,
          }
      : null,
    services,
    t
  )
  return (
    <ComposerCatalogContext.Provider value={catalog}>
      <DesktopWorkbenchConversationSurface model={model} showPageTopBar={showPageTopBar} />
    </ComposerCatalogContext.Provider>
  )
}

function DesktopWorkbenchConversationSurface({
  model,
  showPageTopBar,
}: {
  model: DesktopWorkbenchPaneRenderModel
  showPageTopBar: boolean
}) {
  const issueShareRef = useRef<TaskIssueShareHandle>(null)
  const conversationFindSurfaceRef = useRef<HTMLDivElement>(null)
  const [issueShareToolbarHost, setIssueShareToolbarHost] = useState<HTMLDivElement | null>(null)
  const {
    workbenchVisible,
    presentation,
    activeLocalHarnessSession,
    onLocalHarnessSessionClose,
    onLocalHarnessSessionExit,
    turnNavigationPortalTarget,
    setLocalHarnessModelKeys,
    localHarnessPreferences,
    centralHarnessStarting,
    centralHarnessError,
    setCentralHarnessError,
    pendingSupervisorConfig,
    eventSubscriptionScope,
    refreshCurrentEventSubscription,
    cancelCurrentEventSubscription,
    eventCancellationUnsupported,
    activeDeviceUnavailable,
    supervisorFeatureAvailable,
    submitPaneInput,
    setRightPanelExpanded,
    activeNewChatRuntime,
    conversationToolLabel,
    selectedToolId,
    conversationTools,
    chooseConversationTool,
    canSwitchTools,
    pendingHandoffTarget,
    restoreOriginalTool,
    nativeFallbackRuntimes,
    conversationToolCatalogError,
    retryConversationToolCatalog,
    setToolMenuOpen,
    requiresConversationToolSelection,
    showToolRequiredModelOverride,
    selectedConversationToolUnavailable,
    canLaunchParallelTasks,
    pendingRequestUserInput,
    paneQueuedMessages,
    paneGuidanceMessages,
    paneIsBusy,
    setProjectMenuOpenSignal,
    setProjectMenuAnchorElement,
    hasConversation,
    isCreatingWorktree,
    hasMainBackground,
    activeDevice,
    currentRuntimeProvider,
    canEditLastUserMessage,
    composerSupportsGoal,
    noStandaloneCompatibleDevice,
    composerDisabled,
    inlineComposerDisabledReason,
    projectChatWithModelSelectorSignal,
    emptyProjectWork,
    popoutComposerPlaceholder,
    selectTaskSuggestion,
    projectSpaceContext,
    addSelectionToConversation,
    pauseCurrentResponse,
    compactCurrentContext,
    setCurrentGoal,
    pauseCurrentGoal,
    resumeCurrentGoal,
    clearCurrentGoal,
    paneContext: {
      paneActive,
      showComposerProjectMenuAction,
      alwaysShowComposerToolbar,
      paneVisible,
      experimentalFeaturesEnabled,
      workspaceFileApi,
      upgradingDevices,
      upgradeDevice,
      services,
      t,
      currentRuntimeTask,
      currentProject,
      currentRuntimeProjectWork,
      paneModelChat,
      paneSession,
      connectionEventSubscriptions,
      deviceApi,
      runtimeTaskSummary,
      cloudProjectMentionCandidates,
      handleSelectCloudProject,
      openIssueExecutionSource,
      visibleCloudMentionCandidates,
      issueExecutionReadOnly,
      mcpAppConversationServices,
      supervisor,
      defaultEmbeddedBrowserLabel,
      isBootstrapping,
      devices,
      runtimeTaskWorkspacePath,
      workbenchTitle,
      projectWork,
    },
    conversationActions: { connectorAuthCard, resolveTaskSupervisorSuggestion },
    panelSnapshot: { rightPanelExpanded },
    paneLayout: {
      workbenchScrollRef,
      workbenchScrollbarRef,
      conversationSurfaceRef,
      chatColumnWidth,
      chatColumnMaxWidth,
      chatViewportLockedWidth,
      environmentInfoPanelSpacerActive,
      openSupervisorDialog,
      temporaryChatExpanded,
      chatContentResizing,
    },
    workspaceTargets: { activeDeviceId, composerWorkspaceTarget, conversationImageTarget },
    harnessActions: {
      selectedHarnessPreference,
      harnessModelOptions,
      selectedHarnessModel,
      activeNewChatLauncher,
      activeHarnessDisplayError,
      submitWorkbenchInput,
    },
    panelActions: {
      openSubagentConversation,
      askSelectionInSidebar,
      focusComposerFromConversationClick,
      openAssistantPlan,
    },
    fileActions: {
      openWorkspaceFileFromMessage,
      openLocalSkillFile,
      fileChangesDiffPreviewDisabledSubtaskId,
    },
  } = model
  const openConversationWorkspaceFile = useStableEvent(openWorkspaceFileFromMessage)
  const openConversationSubagent = useStableEvent(openSubagentConversation)
  const paneInlineGuidanceIds = paneSession.status.isPersistentTurnActive
    ? runtimeConversationTurnGuidanceIds(paneSession.turns.at(-1))
    : undefined
  const activeNewChatProvider = findRuntimeProvider(activeNewChatRuntime)
  const sequenceTask =
    currentRuntimeTask &&
    !currentRuntimeTask.projectSession &&
    !currentRuntimeTask.runtimeHandle?.origin &&
    !runtimeTaskSummary?.parent &&
    currentRuntimeProvider.conversationPolicy.messageSequence.supported
      ? currentRuntimeTask
      : null
  const messageSequenceTarget = useDesktopPaneMessageSequence({
    scope: paneSession.scopeKey,
    draftOwner: paneSession.draftStore,
    task: sequenceTask,
    pendingHandoff: projectChatWithModelSelectorSignal.pendingHandoffDraft,
    normalOnly: Boolean(
      (currentRuntimeTask ? currentRuntimeProvider : activeNewChatProvider)?.conversationPolicy
        .messageSequence.normalOnly
    ),
    optimistic: runtimeTaskSummary?.optimistic === true,
    deviceId: activeDeviceId,
    devices,
    services,
    create:
      !currentRuntimeTask &&
      Boolean(activeNewChatProvider?.conversationPolicy.messageSequence.supported)
        ? async (batch, prepare, bind, modelSnapshot) => {
            const first = batch.steps[0]
            let address: RuntimeTaskAddress | undefined
            await submitWorkbenchInput(first.content, {
              initialMessageSequence: batch,
              initialSequenceCodeComments:
                first.mode === 'goal' ? undefined : paneSession.codeCommentContexts,
              prepareInitialMessageSequence: prepare,
              sequenceDraftScope: paneSession.scopeKey,
              standaloneAttachments: first.attachments ?? [],
              ...(modelSnapshot.selection !== undefined
                ? { modelSelection: modelSnapshot.selection }
                : {}),
              onSequenceModelSelection: selection => {
                modelSnapshot.selection = selection
              },
              onRuntimeTaskCreated: bind,
              onRuntimeTaskReady: ready => {
                address = ready
              },
            })
            if (!address) throw new Error(t('workbench.message_sequence_submit_failed'))
            return address
          }
        : undefined,
  })
  const showSequenceDuringApproval =
    Boolean(
      sequenceTask &&
      resolveRuntimeProvider(sequenceTask.runtime).conversationPolicy.messageSequence
        .showDuringApproval
    ) &&
    Boolean(messageSequenceTarget?.queue?.snapshot.steps.length) &&
    (pendingRequestUserInput?.interactionKind === 'approval' ||
      pendingRequestUserInput?.questions?.[0]?.id === '__mcp_approval')

  const { messages: paneMessages, transcript } = paneSession
  const handoffDividerAnchors = model.handoffSegments
  const turnNavigation = useMemo(
    () => handoffDividerAnchors.reconcileNavigation(paneSession.turnNavigation),
    [handoffDividerAnchors, paneSession.turnNavigation]
  )
  const renderHandoffGapAfterMessage = useMemo(() => {
    if (!handoffDividerAnchors.byMessage.size && !handoffDividerAnchors.byTurn.size)
      return undefined
    const { byMessage, byTurn } = handoffDividerAnchors
    return (
      message: { turnId?: string | null },
      next?: { id: string; clientUserMessageId?: string | null; turnId?: string | null }
    ) => {
      if (!next || (next.turnId && message.turnId === next.turnId)) return undefined
      const entries =
        (next.clientUserMessageId ? byMessage.get(next.clientUserMessageId) : undefined) ??
        byMessage.get(next.id) ??
        (next.turnId ? byTurn.get(next.turnId) : undefined)
      if (!entries || entries.length === 0) return undefined
      if (entries.length === 1) {
        const { segment, previousSessionId } = entries[0]
        return (
          <HandoffSegmentDivider
            key={segment.segmentId}
            segment={segment}
            previousSessionId={previousSessionId}
          />
        )
      }
      return (
        <div className="space-y-1">
          {entries.map(({ segment, previousSessionId }) => (
            <HandoffSegmentDivider
              key={segment.segmentId}
              segment={segment}
              previousSessionId={previousSessionId}
            />
          ))}
        </div>
      )
    }
  }, [handoffDividerAnchors])
  const suggestion =
    paneActive &&
    paneVisible &&
    workbenchVisible &&
    !rightPanelExpanded &&
    !paneSession.status.isWaitingForAssistantIndicator
      ? suggestedCapability(paneMessages.at(-1), { deviceCount: devices.length })
      : undefined
  const hasTask = currentRuntimeTask !== null
  const toolMenu = useMemo<WorkbenchHarnessSelectorProps | undefined>(
    () =>
      canSwitchTools
        ? {
            conversationToolLabel,
            conversationTools,
            setup: model.toolSetup,
            boundAgentTab: model.boundAgentTab,
            onError: paneSession.setError,
            selectedToolId,
            nativeFallbackRuntimes,
            catalogError: conversationToolCatalogError,
            onRetryCatalog: retryConversationToolCatalog,
            onConversationToolChange: chooseConversationTool,
            onOpenChange: setToolMenuOpen,
          }
        : undefined,
    [
      canSwitchTools,
      conversationToolLabel,
      conversationTools,
      model.toolSetup,
      model.boundAgentTab,
      paneSession.setError,
      selectedToolId,
      nativeFallbackRuntimes,
      conversationToolCatalogError,
      retryConversationToolCatalog,
      chooseConversationTool,
      setToolMenuOpen,
    ]
  )
  const newChatToolSelector = useMemo(
    () => (!hasTask && toolMenu ? <WorkbenchHarnessSelector {...toolMenu} /> : null),
    [hasTask, toolMenu]
  )
  const transcriptLoading = paneSession.transcriptLoading
  const selectionSharingMounted = hasTask && paneVisible && workbenchVisible
  const messageActions = useDesktopConversationMessageActions(
    model,
    issueShareRef,
    selectionSharingMounted
  )
  const parallelComposer = useWorkbenchParallelModels({
    enabled:
      canLaunchParallelTasks &&
      !hasTask &&
      !paneSession.goalDraftActive &&
      supportsRuntimeCapability(activeNewChatRuntime, 'supportsParallelLaunch'),
    projectChat: paneModelChat,
    submit: submitWorkbenchInput,
    setError: paneSession.setError,
  })
  const { draftStore, scopeKey, onDraftEdit } = paneSession
  const submitNewChat = useStableEvent(parallelComposer.submit, scopeKey)
  const editNewChatDraft = useCallback(() => {
    onDraftEdit()
    setCentralHarnessError(null)
  }, [onDraftEdit, setCentralHarnessError])
  const dismissNewChatError = useStableEvent(() => {
    if (centralHarnessError) setCentralHarnessError(null)
    else paneSession.clearError()
  }, scopeKey)
  const handleFillSupervisorDraft = useCallback(
    (suggestion: { message: string }) => {
      if (!suggestion.message.trim()) return
      draftStore.append(scopeKey, suggestion.message)
      onDraftEdit()
    },
    [draftStore, scopeKey, onDraftEdit]
  )
  const handleAcceptSupervisorSuggestion = useCallback(
    (suggestion: Parameters<typeof resolveTaskSupervisorSuggestion>[0]) =>
      resolveTaskSupervisorSuggestion(suggestion, 'accepted'),
    [resolveTaskSupervisorSuggestion]
  )
  const handleDismissSupervisorSuggestion = useCallback(
    (suggestion: Parameters<typeof resolveTaskSupervisorSuggestion>[0]) =>
      resolveTaskSupervisorSuggestion(suggestion, 'dismissed'),
    [resolveTaskSupervisorSuggestion]
  )
  const reportScopedHandoffRetryError = useStableEvent(
    (submittedScopeKey: string, error: unknown) => {
      if (paneSession.scopeKey === submittedScopeKey) {
        paneSession.setError(error instanceof Error ? error.message : String(error))
      }
    }
  )
  const { selectHandoffHarnessModel, missingHarnessModel, nativeCliSession } = model
  const saveNewChatModel = useStableEvent((option: LocalHarnessModelOption | null) => {
    if (!selectedHarnessPreference) return
    setLocalHarnessModelKeys(current => ({
      ...current,
      [selectedHarnessPreference.id]: option?.key ?? null,
    }))
    const localHarnesses = localHarnessPreferences.map(preference =>
      preference.id === selectedHarnessPreference.id
        ? { ...preference, modelKey: option?.key ?? null }
        : preference
    )
    void updateAppPreferences({ localHarnesses }).catch(error => {
      console.error('Failed to save harness model selection:', error)
      setCentralHarnessError(t('workbench.harness_model_save_failed', '编码工具模型选择保存失败'))
    })
  }, paneSession.scopeKey)
  const harnessId = selectedHarnessPreference?.id
  const workbenchPicker = useMemo(
    () => ({
      toolMenu: hasTask ? toolMenu : undefined,
      nativeCliSession,
      harness:
        hasTask && activeNewChatLauncher !== 'conversation' && harnessId
          ? {
              harnessId,
              models: harnessModelOptions,
              selectedModel: selectedHarnessModel,
              selectionUnavailable: missingHarnessModel,
              onModelChange: (option: LocalHarnessModelOption | null) =>
                selectHandoffHarnessModel(option?.key ?? null),
            }
          : undefined,
    }),
    [
      hasTask,
      toolMenu,
      nativeCliSession,
      activeNewChatLauncher,
      harnessId,
      harnessModelOptions,
      selectedHarnessModel,
      missingHarnessModel,
      selectHandoffHarnessModel,
    ]
  )
  const harnessModelSelector = useMemo(() => {
    if (hasTask || activeNewChatLauncher === 'conversation' || !harnessId) return undefined
    return (
      <WorkbenchHarnessModelSelector
        compact
        harnessId={harnessId}
        models={harnessModelOptions}
        selectedModel={selectedHarnessModel}
        onModelChange={saveNewChatModel}
      />
    )
  }, [
    hasTask,
    activeNewChatLauncher,
    harnessId,
    harnessModelOptions,
    saveNewChatModel,
    selectedHarnessModel,
  ])
  const newTaskChat = useMemo(
    () =>
      parallelComposer.selection
        ? { ...projectChatWithModelSelectorSignal, parallelSelection: parallelComposer.selection }
        : projectChatWithModelSelectorSignal,
    [parallelComposer.selection, projectChatWithModelSelectorSignal]
  )
  const composerContextHeader = useMemo(
    () =>
      (projectSpaceContext || hasTask) && (
        <div
          className={cn(
            'flex min-w-0 items-center justify-between gap-1 [container-type:inline-size]',
            transcriptLoading && 'invisible'
          )}
          inert={transcriptLoading}
        >
          {projectSpaceContext}
          {selectionSharingMounted && <div ref={setIssueShareToolbarHost} className="contents" />}
        </div>
      ),
    [projectSpaceContext, hasTask, transcriptLoading, selectionSharingMounted]
  )
  return (
    <TaskDetailScrollArea
      viewportRef={workbenchScrollRef}
      scrollbarRef={workbenchScrollbarRef}
      findSurfaceRef={conversationFindSurfaceRef}
      hasConversation={hasConversation}
      layoutResizing={chatContentResizing}
      viewportWidth={chatViewportLockedWidth}
      showPageTopBar={showPageTopBar}
      defaultEmbeddedBrowserLabel={defaultEmbeddedBrowserLabel}
      frameClassName={cn('relative flex h-full min-w-0 flex-1', 'transition-none')}
    >
      <>
        {pendingRequestUserInput && (
          <PendingInteractionView
            deviceId={currentRuntimeTask?.deviceId}
            taskId={currentRuntimeTask?.taskId}
            payload={pendingRequestUserInput}
            observe={model.observeInteractionView}
          />
        )}
        {currentRuntimeTask && (
          <PersonalPipelineConfirmation
            handle={runtimeTaskSummary?.runtimeHandle}
            address={currentRuntimeTask}
            services={services}
          />
        )}
        {selectionSharingMounted && currentRuntimeTask && (
          <TaskIssueShare
            toolbarContainer={issueShareToolbarHost}
            shareRef={issueShareRef}
            sourceProjectKey={
              currentRuntimeProjectWork &&
              (currentRuntimeProjectWork.project.source === 'local_project' ||
                currentRuntimeProjectWork.project.source === 'remote_project')
                ? JSON.stringify([
                    currentRuntimeProjectWork.project.source,
                    runtimeProjectWorkKey(currentRuntimeProjectWork),
                  ])
                : undefined
            }
            key={`${currentRuntimeTask.deviceId}:${currentRuntimeTask.taskId}`}
            title={workbenchTitle ?? ''}
            readTranscript={transcript.getSnapshot}
            address={{
              ...currentRuntimeTask,
              workspacePath: currentRuntimeTask.workspacePath || runtimeTaskWorkspacePath,
            }}
            readWorkspaceFileChunk={workspaceFileApi.readWorkspaceFileChunk}
            readHistoryPage={
              paneSession.transcriptHasMoreBefore && services?.runtimeWorkApi
                ? (request, signal) =>
                    services.runtimeWorkApi!.getRuntimeTranscript(
                      {
                        ...currentRuntimeTask,
                        ...request,
                      },
                      { signal }
                    )
                : undefined
            }
          />
        )}
        <div className="grid w-full flex-1 grid-cols-[minmax(0,1fr)_auto]">
          {isBootstrapping ? (
            <div className="flex min-w-0 flex-1" data-testid="desktop-workbench-loading" />
          ) : activeLocalHarnessSession ? (
            <div className="relative flex min-h-0 min-w-0">
              {activeLocalHarnessSession.active ? (
                <CentralHarnessTerminal
                  sessionId={activeLocalHarnessSession.sessionId}
                  title={activeLocalHarnessSession.title}
                  cwd={activeLocalHarnessSession.cwd}
                  active={paneActive && workbenchVisible}
                  showHeader={false}
                  onClose={
                    activeLocalHarnessSession.isPrimary
                      ? undefined
                      : () => {
                          void onLocalHarnessSessionClose(activeLocalHarnessSession.sessionId)
                        }
                  }
                  onExit={() => onLocalHarnessSessionExit(activeLocalHarnessSession.sessionId)}
                />
              ) : (
                <div
                  data-testid="local-harness-session-resuming"
                  className={cn(
                    'flex min-h-0 min-w-0 flex-1 items-center justify-center text-sm',
                    activeHarnessDisplayError ? 'text-destructive' : 'text-text-secondary'
                  )}
                >
                  {activeHarnessDisplayError ? (
                    activeHarnessDisplayError
                  ) : (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                      {t('workbench.harness_resuming', {
                        name: localHarnessLabel(activeLocalHarnessSession.harnessId),
                        defaultValue: `正在恢复 ${localHarnessLabel(activeLocalHarnessSession.harnessId)} 会话…`,
                      })}
                    </>
                  )}
                </div>
              )}
            </div>
          ) : hasConversation ? (
            <div
              ref={conversationSurfaceRef}
              className="relative flex min-w-0 flex-col"
              onClick={focusComposerFromConversationClick}
            >
              <ScrollableMessageArea
                trackAssistantMessageCopy={hasTask}
                mcpApp={mcpAppConversationServices}
                searchActive={paneVisible && workbenchVisible && !rightPanelExpanded}
                searchShortcutsActive={paneActive}
                findSurfaceRef={conversationFindSurfaceRef}
                imageTarget={conversationImageTarget}
                messages={paneMessages}
                transcript={transcript}
                loading={paneSession.transcriptLoading}
                transcriptError={paneSession.transcriptError}
                onRetryTranscript={paneSession.reloadRuntimeTranscript}
                isWaitingForAssistant={
                  !isCreatingWorktree && paneSession.status.isWaitingForAssistantIndicator
                }
                hasMoreBefore={paneSession.transcriptHasMoreBefore}
                beforeCursor={paneSession.transcriptBeforeCursor}
                onSearchTranscript={paneSession.searchTranscript}
                onEnsureSearchMatch={paneSession.ensureSearchMatch}
                searchPage={paneSession.searchPage}
                onLoadSearchContext={paneSession.loadSearchContext}
                onReleaseSearchPage={paneSession.releaseSearchPage}
                loadingMoreBefore={paneSession.transcriptLoadingMoreBefore}
                turnNavigation={
                  supportsRuntimeCapability(
                    currentRuntimeTask?.runtime,
                    'supportsLazyTurnNavigation'
                  ) && paneSession.turnNavigation.length === 0
                    ? undefined
                    : turnNavigation
                }
                onRequestTurnNavigation={
                  supportsRuntimeCapability(
                    currentRuntimeTask?.runtime,
                    'supportsLazyTurnNavigation'
                  ) &&
                  paneSession.transcriptHasMoreBefore &&
                  paneSession.turnNavigation.length === 0
                    ? paneSession.loadTurnNavigation
                    : undefined
                }
                loadedTranscriptRanges={paneSession.loadedTranscriptRanges}
                autoScrollSuspended={!paneVisible || !workbenchVisible}
                onLoadMoreBefore={paneSession.loadMoreTranscriptBefore}
                onLoadTurnNavigationItem={paneSession.loadTranscriptTurnNavigationItem}
                onLoadTranscriptGap={paneSession.loadTranscriptGap}
                conversationKey={
                  currentRuntimeTask
                    ? `${currentRuntimeTask.deviceId}:${currentRuntimeTask.taskId}`
                    : null
                }
                className="flex flex-col"
                scrollTestId="desktop-chat-scroll"
                externalScrollRef={workbenchScrollRef}
                externalScrollInteractionRef={workbenchScrollbarRef}
                turnNavigationPortalTarget={turnNavigationPortalTarget}
                scrollerClassName="h-auto flex-1 overflow-visible"
                contentClassName={cn(
                  rightPanelExpanded && 'invisible',
                  // Isolate the changing reply without promoting the entire scroll history.
                  paneIsBusy &&
                    paneVisible &&
                    workbenchVisible &&
                    !rightPanelExpanded &&
                    '[&_[data-live-reply]]:will-change-[opacity]'
                )}
                messageListClassName={cn(DESKTOP_MESSAGE_LIST_CLASS, 'transition-none')}
                layoutRevision={`${chatViewportLockedWidth ?? chatColumnWidth}:${chatColumnMaxWidth}:${environmentInfoPanelSpacerActive}`}
                renderGapAfterMessage={renderHandoffGapAfterMessage}
                contentFooter={
                  isCreatingWorktree ? (
                    <WorktreeCreationStatus className="py-8" />
                  ) : issueExecutionReadOnly ? null : (
                    <>
                      {suggestion && currentRuntimeTask && (
                        <CapabilityTip id={suggestion} source={currentRuntimeTask.taskId} />
                      )}
                      <TemporaryConnectionApprovals
                        api={services.temporaryConnectionApprovalApi}
                        address={currentRuntimeTask}
                        creating={paneSession.status.isCreatingTask}
                        task={runtimeTaskSummary}
                        waiting={paneSession.status.isWaitingForAssistantIndicator}
                        latestMessage={paneMessages.at(-1)}
                      />
                      <PluginWorkspaceConversationResult
                        taskId={currentRuntimeTask?.taskId}
                        workspacePath={
                          currentRuntimeTask?.workspacePath || runtimeTaskWorkspacePath
                        }
                        messages={paneMessages}
                        waiting={paneSession.status.isWaitingForAssistantIndicator}
                        onOpenFile={path => void openWorkspaceFileFromMessage(path)}
                        onSendAction={(message, additionalContext) =>
                          paneSession.send(message, { additionalContext })
                        }
                      />
                    </>
                  )
                }
                contentFooterClassName={DESKTOP_MESSAGE_LIST_WIDTH_CLASS}
                stickyFooterClassName={cn(
                  DESKTOP_STICKY_COMPOSER_FOOTER_CLASS,
                  // Reuse the sticky composer and its gradients while the transcript
                  // repaints below it. Release the layer hint when the pane is idle.
                  paneIsBusy && paneVisible && workbenchVisible && 'will-change-[opacity]',
                  hasMainBackground
                    ? 'from-transparent via-transparent'
                    : 'from-background via-background',
                  chatContentResizing && 'transition-none',
                  rightPanelExpanded && 'z-critical'
                )}
                stickyFooter={
                  (temporaryChatExpanded && !pendingRequestUserInput) ||
                  isCreatingWorktree ? null : (
                    <>
                      <div
                        className={cn(
                          DESKTOP_STICKY_COMPOSER_BACKDROP_CLASS,
                          hasMainBackground
                            ? 'from-transparent via-transparent'
                            : 'from-background via-background'
                        )}
                        data-testid="desktop-floating-composer-backdrop"
                      />
                      <div
                        className={cn(
                          DESKTOP_STICKY_COMPOSER_LAYER_CLASS,
                          chatContentResizing && 'transition-none',
                          rightPanelExpanded && 'z-critical'
                        )}
                        data-testid="desktop-floating-composer-layer"
                      >
                        <div
                          className="pointer-events-auto"
                          data-testid="desktop-floating-composer-card"
                        >
                          {rightPanelExpanded && (
                            <ControlButton
                              variant="unstyled"
                              type="button"
                              data-testid="restore-conversation-from-expanded-workspace-button"
                              className="mb-1 flex h-8 w-full items-center justify-between rounded-xl border border-border/45 bg-background/95 px-4 text-xs text-text-secondary shadow-sm hover:bg-muted hover:text-text-primary"
                              onClick={() => setRightPanelExpanded(false)}
                            >
                              <span>{t('workbench.latest_conversation_turn')}</span>
                              <ChevronRight className="h-4 w-4" aria-hidden="true" />
                            </ControlButton>
                          )}
                          {connectorAuthCard}
                          {issueExecutionReadOnly ? (
                            <div
                              data-testid="project-execution-reply-in-issue"
                              className="flex items-center gap-3 rounded-2xl border border-border/50 bg-background/95 px-4 py-3 shadow-sm"
                            >
                              <MessageCircle
                                className="h-4 w-4 shrink-0 text-text-muted"
                                aria-hidden="true"
                              />
                              <span className="min-w-0 flex-1 text-sm text-text-secondary">
                                {t(
                                  'workbench.project_execution_reply_in_issue',
                                  '此执行属于 Issue，请在 Issue 中追问或补充要求'
                                )}
                              </span>
                              <ControlButton
                                variant="unstyled"
                                type="button"
                                data-testid="project-execution-open-issue"
                                onClick={openIssueExecutionSource}
                                className="flex h-8 shrink-0 items-center rounded-lg bg-foreground px-3 text-sm font-medium text-background hover:opacity-90"
                              >
                                {t('workbench.back_to_work_item', '返回 Issue')}
                              </ControlButton>
                            </div>
                          ) : !rightPanelExpanded || pendingRequestUserInput ? (
                            <DesktopConversationComposerContext
                              model={model}
                              showSequenceDuringApproval={showSequenceDuringApproval}
                            >
                              <>
                                {!showSequenceDuringApproval && supervisor && (
                                  <SupervisorSuggestionCards
                                    suggestions={supervisor.suggestions}
                                    onFillDraft={handleFillSupervisorDraft}
                                    onAccept={handleAcceptSupervisorSuggestion}
                                    onDismiss={handleDismissSupervisorSuggestion}
                                  />
                                )}
                                {model.recoverableHandoffSegment && !pendingHandoffTarget && (
                                  <HandoffRecoveryBanner
                                    segment={model.recoverableHandoffSegment}
                                    busy={paneIsBusy}
                                    retrying={model.retryingHandoffSegment}
                                    onRetry={() => {
                                      const scopeKey = paneSession.scopeKey
                                      void model.retryActiveHandoffSegment().catch(error => {
                                        reportScopedHandoffRetryError(scopeKey, error)
                                      })
                                    }}
                                  />
                                )}
                                {pendingHandoffTarget && (
                                  <PendingHandoffBanner
                                    targetLabel={
                                      pendingHandoffTarget.modelLabel ??
                                      pendingHandoffTarget.runtime
                                    }
                                    onRestoreOriginal={restoreOriginalTool}
                                  />
                                )}
                                <BrowserMentionChatInput
                                  browserStates={model.panelSnapshot.browserStates}
                                  draftEditorReadyRef={model.bindDraftEditor}
                                  alwaysShowComposerToolbar={alwaysShowComposerToolbar}
                                  autoFocus
                                  nativeEmptyCaret
                                  draftStore={paneSession.draftStore}
                                  draftScope={paneSession.scopeKey}
                                  writeDraft={paneSession.setInputForScope}
                                  onDraftEdit={paneSession.onDraftEdit}
                                  onSubmit={submitPaneInput}
                                  messageSequenceTarget={messageSequenceTarget}
                                  sequenceQueueOnly={showSequenceDuringApproval}
                                  disabled={composerDisabled || !paneVisible || !workbenchVisible}
                                  showPluginPicker={!hasConversation}
                                  submitDisabled={paneSession.status.isSubmitting}
                                  error={paneSession.error}
                                  onDismissError={paneSession.clearError}
                                  disabledReason={inlineComposerDisabledReason}
                                  placeholder={t('workbench.follow_up_placeholder', '要求后续变更')}
                                  variant="desktop"
                                  projectChat={projectChatWithModelSelectorSignal}
                                  runtimeTokenMetricsAddress={
                                    paneVisible && workbenchVisible && currentRuntimeTask
                                      ? currentRuntimeTask
                                      : null
                                  }
                                  projectWork={projectWork}
                                  showProjectWorkBar={false}
                                  workbenchPicker={workbenchPicker}
                                  queuedMessages={paneQueuedMessages}
                                  guidanceMessages={paneGuidanceMessages}
                                  codeComments={paneSession.codeCommentContexts}
                                  cloudMentionCandidates={visibleCloudMentionCandidates}
                                  cloudProjectCandidates={cloudProjectMentionCandidates}
                                  cloudSpaceEnabled={
                                    experimentalFeaturesEnabled && Boolean(services?.deliveryApi)
                                  }
                                  onSelectCloudProject={handleSelectCloudProject}
                                  contextHeader={composerContextHeader}
                                  allowContextHeaderCollapse
                                  isStreaming={paneIsBusy}
                                  isPersistentTurnActive={paneSession.status.isPersistentTurnActive}
                                  inlineGuidanceMessageIds={paneInlineGuidanceIds}
                                  onPause={pauseCurrentResponse}
                                  onCompactContext={
                                    currentRuntimeProvider.conversationPolicy.compactMode !==
                                    'unsupported'
                                      ? compactCurrentContext
                                      : undefined
                                  }
                                  goal={paneSession.goal}
                                  goalContinuing={paneSession.goalContinuing}
                                  goalExecutionStatus={paneSession.goalExecutionStatus}
                                  eventSubscriptionScope={eventSubscriptionScope}
                                  showLocalGitSettings={activeDevice?.device_type === 'local'}
                                  onRefreshEventSubscription={refreshCurrentEventSubscription}
                                  onCancelEventSubscription={cancelCurrentEventSubscription}
                                  eventCancellationUnsupported={eventCancellationUnsupported}
                                  eventCancellationUnavailable={
                                    activeDeviceUnavailable || !deviceApi
                                  }
                                  eventSubscriptions={connectionEventSubscriptions}
                                  interactionStatus={runtimeTaskSummary?.interactionStatus}
                                  taskPlan={paneSession.taskPlan}
                                  goalDraftActive={paneSession.goalDraftActive}
                                  onSetGoal={composerSupportsGoal ? setCurrentGoal : undefined}
                                  onConfigureSupervisor={
                                    supervisorFeatureAvailable ? openSupervisorDialog : undefined
                                  }
                                  supervisorEnabled={Boolean(supervisor || pendingSupervisorConfig)}
                                  supervisorPending={Boolean(
                                    !currentRuntimeTask && pendingSupervisorConfig
                                  )}
                                  onCancelGoalDraft={paneSession.cancelGoalDraft}
                                  onEditGoal={paneSession.editCurrentGoal}
                                  onPauseGoal={pauseCurrentGoal}
                                  onResumeGoal={resumeCurrentGoal}
                                  onClearGoal={clearCurrentGoal}
                                  onCancelQueuedMessage={paneSession.cancelQueuedMessage}
                                  onForceStartQueuedMessage={paneSession.forceStartQueuedMessage}
                                  onRetryQueuedMessage={paneSession.retryQueuedMessage}
                                  onReorderQueuedMessages={paneSession.reorderQueuedMessages}
                                  queuePaused={paneSession.queuedMessagesPaused}
                                  onResumeQueue={paneSession.resumeQueuedMessages}
                                  onResumeQueueWithInput={paneSession.resumeQueuedMessagesWithInput}
                                  onClearQueue={paneSession.clearQueuedMessages}
                                  onSendQueuedAsGuidance={
                                    currentRuntimeProvider.capabilities.supportsQueuedGuidance
                                      ? paneSession.sendQueuedAsGuidance
                                      : undefined
                                  }
                                  onInterruptAndSendQueuedMessage={
                                    paneSession.interruptAndSendQueued
                                  }
                                  onEditQueuedMessage={paneSession.editQueuedMessage}
                                  onCancelGuidanceMessage={paneSession.cancelGuidanceMessage}
                                  onClearCodeComments={paneSession.clearCodeComments}
                                  onOpenSkillFile={openLocalSkillFile}
                                  workspaceTarget={composerWorkspaceTarget}
                                  workspaceFileApi={workspaceFileApi}
                                />
                              </>
                            </DesktopConversationComposerContext>
                          ) : null}
                        </div>
                      </div>
                    </>
                  )
                }
                scrollButtonClassName={DESKTOP_SCROLL_TO_BOTTOM_BUTTON_CLASS}
                devices={devices}
                {...messageActions}
                fileChangesDiffPreviewDisabledSubtaskId={fileChangesDiffPreviewDisabledSubtaskId}
                onOpenWorkspaceFile={openConversationWorkspaceFile}
                onOpenLocalSkillFile={openLocalSkillFile}
                onRequestUserInputSubmit={
                  issueExecutionReadOnly ? undefined : paneSession.sendRequestUserInputResponse
                }
                onRequestUserInputIgnore={
                  issueExecutionReadOnly ? undefined : paneSession.ignoreRequestUserInput
                }
                onOpenAssistantPlan={openAssistantPlan}
                onEditLastUserMessage={
                  issueExecutionReadOnly ? undefined : paneSession.editLastUserMessage
                }
                canEditLastUserMessage={issueExecutionReadOnly ? false : canEditLastUserMessage}
                hideRequestUserInputBlocks
                hiddenRequestUserInputIds={paneSession.answeredRequestUserInputIds}
                onAddSelectionToConversation={addSelectionToConversation}
                onAskSelectionInSidebar={askSelectionInSidebar}
                onOpenSubagent={openConversationSubagent}
              />
            </div>
          ) : rightPanelExpanded ? null : (
            <DesktopEmptyTaskLauncher
              visible={paneVisible && workbenchVisible}
              searchEnabled
              searchShortcutsActive={paneActive}
              connectorAuthCard={connectorAuthCard}
              compact={presentation === 'popout'}
              projectName={currentProject?.name}
              showWorkbenchBackground={hasMainBackground}
              onOpenProjectSelector={anchorElement => {
                setProjectMenuAnchorElement(anchorElement)
                setProjectMenuOpenSignal(signal => signal + 1)
              }}
              onSelectSuggestion={selectTaskSuggestion}
              composer={
                rightPanelExpanded ? null : (
                  <>
                    <DeviceStatusPrompt
                      devices={devices}
                      upgradingDevices={upgradingDevices}
                      onUpgradeDevice={upgradeDevice}
                      onOpenCloudDeviceSettings={requestOpenCloudDeviceSettings}
                      activeDeviceId={activeDeviceId}
                      requiresOnlineCompatibleDevice={noStandaloneCompatibleDevice}
                      hideAvailableUpdates
                      className="mb-3"
                    />
                    <BrowserMentionChatInput
                      browserStates={model.panelSnapshot.browserStates}
                      draftEditorReadyRef={model.bindDraftEditor}
                      alwaysShowComposerToolbar={alwaysShowComposerToolbar}
                      showProjectWorkBar={presentation !== 'popout'}
                      autoFocus
                      nativeEmptyCaret
                      draftStore={paneSession.draftStore}
                      draftScope={paneSession.scopeKey}
                      writeDraft={paneSession.setInputForScope}
                      onDraftEdit={editNewChatDraft}
                      onSubmit={
                        selectedConversationToolUnavailable
                          ? ignoreUnavailableAction
                          : submitNewChat
                      }
                      messageSequenceTarget={messageSequenceTarget}
                      disabled={
                        centralHarnessStarting ||
                        composerDisabled ||
                        !paneVisible ||
                        !workbenchVisible
                      }
                      submitDisabled={
                        selectedConversationToolUnavailable ||
                        centralHarnessStarting ||
                        paneSession.status.isSubmitting
                      }
                      error={
                        selectedConversationToolUnavailable && !requiresConversationToolSelection
                          ? t('workbench.conversation_tool_model_required')
                          : (centralHarnessError ?? paneSession.error)
                      }
                      onDismissError={
                        selectedConversationToolUnavailable && !requiresConversationToolSelection
                          ? undefined
                          : dismissNewChatError
                      }
                      disabledReason={inlineComposerDisabledReason}
                      placeholder={
                        showComposerProjectMenuAction
                          ? 'values' in popoutComposerPlaceholder
                            ? t(popoutComposerPlaceholder.key, popoutComposerPlaceholder.values)
                            : t(popoutComposerPlaceholder.key)
                          : t('workbench.input_placeholder', '随心输入')
                      }
                      variant="desktop"
                      projectChat={newTaskChat}
                      runtimeTokenMetricsAddress={
                        paneVisible && workbenchVisible ? currentRuntimeTask : null
                      }
                      projectWork={emptyProjectWork}
                      projectWorkBarMiddleContext={projectSpaceContext}
                      workbenchPicker={workbenchPicker}
                      projectWorkBarTrailingContext={newChatToolSelector}
                      toolbarLeadingContext={
                        presentation === 'popout' ? newChatToolSelector : undefined
                      }
                      modelSelectorOverride={
                        showToolRequiredModelOverride ? (
                          <ModelSelector
                            models={[]}
                            selectedModel={null}
                            selectedModelOptions={{}}
                            disabled
                            emptyTriggerLabel={t('workbench.conversation_tool_selection_required')}
                            onSelectModel={ignoreUnavailableAction}
                            onSelectModelOption={ignoreUnavailableAction}
                          />
                        ) : (
                          harnessModelSelector
                        )
                      }
                      showWorkspaceMenu={showComposerProjectMenuAction}
                      queuedMessages={paneQueuedMessages}
                      guidanceMessages={paneGuidanceMessages}
                      codeComments={paneSession.codeCommentContexts}
                      cloudMentionCandidates={visibleCloudMentionCandidates}
                      cloudProjectCandidates={cloudProjectMentionCandidates}
                      cloudSpaceEnabled={
                        experimentalFeaturesEnabled && Boolean(services?.deliveryApi)
                      }
                      onSelectCloudProject={handleSelectCloudProject}
                      isStreaming={paneIsBusy}
                      isPersistentTurnActive={paneSession.status.isPersistentTurnActive}
                      inlineGuidanceMessageIds={paneInlineGuidanceIds}
                      onPause={pauseCurrentResponse}
                      onCompactContext={
                        activeNewChatProvider &&
                        activeNewChatProvider.conversationPolicy.compactMode !== 'unsupported'
                          ? compactCurrentContext
                          : undefined
                      }
                      goal={paneSession.goal}
                      goalContinuing={paneSession.goalContinuing}
                      goalExecutionStatus={paneSession.goalExecutionStatus}
                      eventSubscriptionScope={eventSubscriptionScope}
                      showLocalGitSettings={activeDevice?.device_type === 'local'}
                      onRefreshEventSubscription={refreshCurrentEventSubscription}
                      onCancelEventSubscription={cancelCurrentEventSubscription}
                      eventCancellationUnsupported={eventCancellationUnsupported}
                      eventCancellationUnavailable={activeDeviceUnavailable || !deviceApi}
                      eventSubscriptions={connectionEventSubscriptions}
                      interactionStatus={runtimeTaskSummary?.interactionStatus}
                      taskPlan={paneSession.taskPlan}
                      goalDraftActive={paneSession.goalDraftActive}
                      onSetGoal={composerSupportsGoal ? setCurrentGoal : undefined}
                      onConfigureSupervisor={
                        supervisorFeatureAvailable ? openSupervisorDialog : undefined
                      }
                      supervisorEnabled={Boolean(supervisor || pendingSupervisorConfig)}
                      supervisorPending={Boolean(!currentRuntimeTask && pendingSupervisorConfig)}
                      onCancelGoalDraft={paneSession.cancelGoalDraft}
                      onEditGoal={paneSession.editCurrentGoal}
                      onPauseGoal={pauseCurrentGoal}
                      onResumeGoal={resumeCurrentGoal}
                      onClearGoal={clearCurrentGoal}
                      onCancelQueuedMessage={paneSession.cancelQueuedMessage}
                      onForceStartQueuedMessage={paneSession.forceStartQueuedMessage}
                      onRetryQueuedMessage={paneSession.retryQueuedMessage}
                      onReorderQueuedMessages={paneSession.reorderQueuedMessages}
                      queuePaused={paneSession.queuedMessagesPaused}
                      onResumeQueue={paneSession.resumeQueuedMessages}
                      onResumeQueueWithInput={paneSession.resumeQueuedMessagesWithInput}
                      onClearQueue={paneSession.clearQueuedMessages}
                      onSendQueuedAsGuidance={
                        supportsRuntimeCapability(activeNewChatRuntime, 'supportsQueuedGuidance')
                          ? paneSession.sendQueuedAsGuidance
                          : undefined
                      }
                      onInterruptAndSendQueuedMessage={paneSession.interruptAndSendQueued}
                      onEditQueuedMessage={paneSession.editQueuedMessage}
                      onCancelGuidanceMessage={paneSession.cancelGuidanceMessage}
                      onClearCodeComments={paneSession.clearCodeComments}
                      onOpenSkillFile={openLocalSkillFile}
                      workspaceTarget={composerWorkspaceTarget}
                      workspaceFileApi={workspaceFileApi}
                    />
                  </>
                )
              }
            />
          )}
          <div
            aria-hidden="true"
            data-testid="environment-info-panel-spacer"
            className={cn(
              'w-0 shrink-0',
              environmentInfoPanelSpacerActive && 'w-[320px]',
              'transition-none'
            )}
          />
        </div>
      </>
    </TaskDetailScrollArea>
  )
}
