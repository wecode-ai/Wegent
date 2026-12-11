import { useDesktopPaneMessageSequence } from './useDesktopPaneMessageSequence'
import { PersonalPipelineConfirmation } from '@/components/chat/PersonalPipelineConfirmation'
import {
  memo,
  useLayoutEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from 'react'
import { ConversationEventContext } from '@/components/chat/composer/ConversationEventContext'
import { ComposerCatalogContext } from '@/components/chat/composer/ComposerCatalogContext'
import { ModelSelector } from '@/components/chat/composer/ModelSelector'
import { useRuntimeComposerCatalog } from '@/components/chat/composer/useRuntimeComposerCatalog'
import { RequestUserInputCard } from '@/components/chat/RequestUserInputCard'
import { RequestUserInputComposer } from '@/components/chat/RequestUserInputComposer'
import {
  isImplementationPlanConfirmationResponse,
  isImplementationPlanRequestUserInput,
  requestUserInputPayloadKey,
} from '@/components/chat/requestUserInputMessages'
import { ScrollableMessageArea } from '@/components/chat/ScrollableMessageArea'
import { PluginWorkspaceConversationResult } from '@/components/plugins/PluginWorkspaceConversationResult'
import { TemporaryConnectionApprovals } from '@/components/plugins/TemporaryConnectionApprovals'
import { updateAppPreferences } from '@/desktop/appPreferences'
import { createConversationMentionReference } from '@/lib/conversation-mentions'
import { formatOperationError } from '@/lib/operation-error'
import { localHarnessLabel } from '@/lib/local-harness'
import { findWorkbenchDevice } from '@/lib/workbench-device'
import { cn } from '@/lib/utils'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ChevronRight, Loader2, MessageCircle } from 'lucide-react'
import { ScopedDraftChatInput } from './BufferedChatInput'
import { CentralHarnessTerminal } from './CentralHarnessTerminal'
import { ConversationDeviceOfflineBanner } from './ConversationDeviceOfflineBanner'
import { DESKTOP_MESSAGE_LIST_CLASS, DESKTOP_MESSAGE_LIST_WIDTH_CLASS } from './desktopChatLayout'
import { DesktopEmptyTaskLauncher } from './DesktopEmptyTaskLauncher'
import {
  DESKTOP_SCROLL_TO_BOTTOM_BUTTON_CLASS,
  DESKTOP_STICKY_COMPOSER_BACKDROP_CLASS,
  DESKTOP_STICKY_COMPOSER_FOOTER_CLASS,
  DESKTOP_STICKY_COMPOSER_LAYER_CLASS,
  runtimeTaskForkModelOptions,
} from './desktopWorkbenchMainHelpers'
import type { DesktopWorkbenchPaneRenderModel } from './desktopWorkbenchPaneChrome'
import { DeviceStatusPrompt } from './DeviceStatusPrompt'
import {
  pendingRequestUserInputPayloads,
  pendingRequestUserInputResponses,
} from './requestUserInputOverlay'
import { TaskDetailScrollArea } from './TaskDetailScrollArea'
import { SupervisorSuggestionCards } from './TaskSupervisorControl'
import { runtimeProjectWorkKey } from '@/lib/runtime-project'
import { TaskIssueShare, type TaskIssueShareHandle } from '@/features/todo/TaskIssueShare'
import { WorkbenchHarnessModelSelector } from './WorkbenchHarnessModelSelector'
import { WorkbenchHarnessSelector } from './WorkbenchHarnessSelector'
import { useWorkbenchParallelModels } from './useWorkbenchParallelModels'
import { useRuntimeTaskTurnFork } from './useRuntimeTaskTurnFork'
import { requestOpenCloudDeviceSettings } from './workbenchShellEvents'
import { WorktreeCreationStatus } from './WorktreeCreationStatus'
import type { PaneTranscript } from './workbenchPaneConversationPresentation'
import type { RuntimeTaskAddress } from '@/types/api'

import { useRuntimeInteractions } from '@/features/notifications/RuntimeInteractionsContext'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import type { RequestUserInputPayload } from '@wegent/chat-core/runtime'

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

function DesktopTranscript({
  transcript,
  ...props
}: Omit<ComponentProps<typeof ScrollableMessageArea>, 'messages' | 'turns'> & {
  transcript: PaneTranscript
}) {
  const { messages, turns } = useSyncExternalStore(
    transcript.subscribe,
    transcript.getSnapshot,
    transcript.getSnapshot
  )
  return <ScrollableMessageArea {...props} messages={messages} turns={turns} />
}

export function DesktopWorkbenchConversationView({
  model,
}: {
  model: DesktopWorkbenchPaneRenderModel
}) {
  const {
    currentRuntimeTask,
    activeDeviceId,
    activeNewChatRuntime,
    composerWorkspaceTarget,
    services,
    t,
    devices,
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
      <DesktopWorkbenchConversationSurface model={model} />
    </ComposerCatalogContext.Provider>
  )
}

function DesktopWorkbenchConversationSurface({
  model,
}: {
  model: DesktopWorkbenchPaneRenderModel
}) {
  const issueShareRef = useRef<TaskIssueShareHandle>(null)
  const [issueShareToolbarHost, setIssueShareToolbarHost] = useState<HTMLDivElement | null>(null)
  const {
    workbenchVisible,
    presentation,
    activeLocalHarnessSession,
    onLocalHarnessSessionClose,
    onLocalHarnessSessionExit,
    paneActive,
    showComposerProjectMenuAction,
    alwaysShowComposerToolbar,
    paneVisible,
    experimentalFeaturesEnabled,
    workspaceFileApi,
    upgradingDevices,
    upgradeDevice,
    loadTurnFileChangesDiff,
    revertTurnFileChanges,
    forkCurrentRuntimeTask,
    startNewChat,
    services,
    t,
    currentRuntimeTask,
    currentProject,
    currentRuntimeProjectWork,
    paneModelChat,
    turnNavigationPortalTarget,
    paneSession,
    setLocalHarnessModelKeys,
    localHarnessPreferences,
    centralHarnessStarting,
    centralHarnessError,
    setCentralHarnessError,
    pendingSupervisorConfig,
    currentRuntimeConversationSource,
    eventSubscriptionScope,
    connectionEventSubscriptions,
    refreshCurrentEventSubscription,
    cancelCurrentEventSubscription,
    eventCancellationUnsupported,
    activeDeviceUnavailable,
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
    supervisorFeatureAvailable,
    connectorAuthCard,
    submitPaneInput,
    resolveTaskSupervisorSuggestion,
    isBootstrapping,
    devices,
    runtimeTaskWorkspacePath,
    pendingModelRetryRef,
    previousTurnReviewRef,
    rightPanelExpanded,
    setRightPanelExpanded,
    conversationSelectionInsertion,
    setHasPreviousTurnReview,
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
    activeDeviceId,
    composerWorkspaceTarget,
    conversationImageTarget,
    selectedHarnessPreference,
    harnessModelOptions,
    selectedHarnessModel,
    activeNewChatRuntime,
    activeNewChatLauncher,
    conversationToolLabel,
    selectedToolId,
    conversationTools,
    chooseConversationTool,
    canUseNativeClaude,
    setToolMenuOpen,
    requiresConversationToolSelection,
    selectedConversationToolUnavailable,
    activeHarnessDisplayError,
    submitWorkbenchInput,
    canLaunchParallelTasks,
    workbenchTitle,
    pendingRequestUserInput,
    paneQueuedMessages,
    paneGuidanceMessages,
    paneIsBusy,
    setModelSelectorOpenSignal,
    setProjectMenuOpenSignal,
    setProjectMenuAnchorElement,
    hasConversation,
    isCreatingWorktree,
    hasMainBackground,
    activeDevice,
    currentRuntimeUsesCodex,
    canEditLastUserMessage,
    composerSupportsGoal,
    showConversationDeviceBanner,
    noStandaloneCompatibleDevice,
    composerDisabled,
    inlineComposerDisabledReason,
    projectChatWithModelSelectorSignal,
    projectWork,
    emptyProjectWork,
    popoutComposerPlaceholder,
    selectTaskSuggestion,
    openSubagentConversation,
    projectSpaceContext,
    addSelectionToConversation,
    askSelectionInSidebar,
    focusComposerFromConversationClick,
    openAssistantPlan,
    openReviewFromDiffLoader,
    openWorkspaceFileFromMessage,
    openLocalSkillFile,
    fileChangesDiffPreviewDisabledSubtaskId,
    pauseCurrentResponse,
    compactCurrentContext,
    setCurrentGoal,
    pauseCurrentGoal,
    resumeCurrentGoal,
    clearCurrentGoal,
    showPageTopBar,
  } = model
  const openConversationWorkspaceFile = useStableEvent(openWorkspaceFileFromMessage)
  const openConversationSubagent = useStableEvent(openSubagentConversation)
  const { forkTurn, forkRecoveryDialog } = useRuntimeTaskTurnFork({
    scopeKey: paneSession.scopeKey,
    enabled: paneActive && paneVisible && workbenchVisible && !issueExecutionReadOnly,
    forkCurrentRuntimeTask,
    onError: error =>
      paneSession.setError(formatOperationError(error, t('workbench.task_fork_failed'))),
  })
  const sequenceTask =
    currentRuntimeTask &&
    !currentRuntimeTask.projectSession &&
    !currentRuntimeTask.runtimeHandle?.origin &&
    !runtimeTaskSummary?.parent &&
    (currentRuntimeUsesCodex ||
      currentRuntimeTask.runtime === 'claude_code' ||
      currentRuntimeTask.runtime === 'acp')
      ? currentRuntimeTask
      : null
  const messageSequenceTarget = useDesktopPaneMessageSequence({
    scope: paneSession.scopeKey,
    draftOwner: paneSession.draftStore,
    task: sequenceTask,
    normalOnly: (currentRuntimeTask?.runtime ?? activeNewChatRuntime) === 'acp',
    optimistic: runtimeTaskSummary?.optimistic === true,
    deviceId: activeDeviceId,
    devices,
    services,
    create:
      !currentRuntimeTask &&
      (activeNewChatRuntime === 'codex' ||
        activeNewChatRuntime === 'claude_code' ||
        activeNewChatRuntime === 'acp')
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
    sequenceTask?.runtime === 'acp' &&
    Boolean(messageSequenceTarget?.queue?.snapshot.steps.length) &&
    (pendingRequestUserInput?.interactionKind === 'approval' ||
      pendingRequestUserInput?.questions?.[0]?.id === '__mcp_approval')

  const { messages: paneMessages, transcript } = paneSession
  const hasTask = currentRuntimeTask !== null
  const newChatToolSelector = experimentalFeaturesEnabled && (
    <WorkbenchHarnessSelector
      conversationToolLabel={conversationToolLabel}
      conversationTools={conversationTools}
      selectedToolId={selectedToolId}
      canUseNativeClaude={canUseNativeClaude}
      onConversationToolChange={chooseConversationTool}
      onOpenChange={setToolMenuOpen}
    />
  )
  const transcriptLoading = paneSession.transcriptLoading
  const selectionSharingMounted = hasTask && paneVisible && workbenchVisible
  const parallelComposer = useWorkbenchParallelModels({
    enabled:
      canLaunchParallelTasks &&
      !hasTask &&
      !paneSession.goalDraftActive &&
      activeNewChatRuntime === 'codex',
    projectChat: paneModelChat,
    submit: submitWorkbenchInput,
    setError: paneSession.setError,
  })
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
      hasConversation={hasConversation}
      layoutResizing={chatContentResizing}
      viewportWidth={chatViewportLockedWidth}
      showPageTopBar={showPageTopBar}
      defaultEmbeddedBrowserLabel={defaultEmbeddedBrowserLabel}
      frameClassName={cn('relative flex h-full min-w-0 flex-1', 'transition-none')}
    >
      <>
        {forkRecoveryDialog}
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
              <DesktopTranscript
                trackAssistantMessageCopy={hasTask}
                mcpApp={mcpAppConversationServices}
                searchActive={paneActive && paneVisible && workbenchVisible}
                imageTarget={conversationImageTarget}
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
                  currentRuntimeTask?.runtime === 'claude_code' &&
                  paneSession.turnNavigation.length === 0
                    ? undefined
                    : paneSession.turnNavigation
                }
                onRequestTurnNavigation={
                  currentRuntimeTask?.runtime === 'claude_code' &&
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
                contentClassName={rightPanelExpanded ? 'invisible' : undefined}
                messageListClassName={cn(DESKTOP_MESSAGE_LIST_CLASS, 'transition-none')}
                layoutRevision={`${chatViewportLockedWidth ?? chatColumnWidth}:${chatColumnMaxWidth}:${environmentInfoPanelSpacerActive}`}
                contentFooter={
                  isCreatingWorktree ? (
                    <WorktreeCreationStatus className="py-8" />
                  ) : issueExecutionReadOnly ? null : (
                    <>
                      <TemporaryConnectionApprovals
                        api={services.temporaryConnectionApprovalApi}
                        address={currentRuntimeTask}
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
                            <>
                              {showConversationDeviceBanner ? (
                                <ConversationDeviceOfflineBanner
                                  device={activeDevice}
                                  deviceId={activeDeviceId}
                                  className="mb-2"
                                />
                              ) : (
                                <DeviceStatusPrompt
                                  devices={devices}
                                  upgradingDevices={upgradingDevices}
                                  onUpgradeDevice={upgradeDevice}
                                  onOpenCloudDeviceSettings={requestOpenCloudDeviceSettings}
                                  activeDeviceId={activeDeviceId}
                                  requiresOnlineCompatibleDevice={noStandaloneCompatibleDevice}
                                  hideAvailableUpdates
                                  className="mb-2"
                                />
                              )}
                              <RequestUserInputComposer
                                payload={pendingRequestUserInput}
                                source={currentRuntimeTask}
                                showComposerWhilePending={showSequenceDuringApproval}
                                questionContext={
                                  <ConversationEventContext
                                    integrated
                                    goal={paneSession.goal}
                                    goalDraftActive={paneSession.goalDraftActive}
                                    continuing={paneSession.goalContinuing}
                                    executionStatus={paneSession.goalExecutionStatus}
                                    eventSubscriptionScope={eventSubscriptionScope}
                                    showLocalGitSettings={activeDevice?.device_type === 'local'}
                                    onRefreshEventSubscription={refreshCurrentEventSubscription}
                                    onCancelEventSubscription={cancelCurrentEventSubscription}
                                    eventCancellationUnsupported={eventCancellationUnsupported}
                                    eventCancellationUnavailable={
                                      activeDeviceUnavailable || !deviceApi
                                    }
                                    subscriptions={connectionEventSubscriptions}
                                    interactionStatus={runtimeTaskSummary?.interactionStatus}
                                    onEditGoal={paneSession.editCurrentGoal}
                                    onPauseGoal={pauseCurrentGoal}
                                    onResumeGoal={resumeCurrentGoal}
                                    onClearGoal={clearCurrentGoal}
                                  />
                                }
                                renderQuestion={onCollapse =>
                                  pendingRequestUserInput ? (
                                    <RequestUserInputCard
                                      key={
                                        requestUserInputPayloadKey(pendingRequestUserInput) ??
                                        'implementation-plan'
                                      }
                                      payload={pendingRequestUserInput}
                                      source={currentRuntimeTask}
                                      messages={paneMessages}
                                      onCollapse={onCollapse}
                                      onPauseResponse={
                                        paneIsBusy &&
                                        currentRuntimeTask &&
                                        !composerDisabled &&
                                        paneVisible &&
                                        workbenchVisible
                                          ? paneSession.pauseCurrentResponse
                                          : undefined
                                      }
                                      onSkip={() =>
                                        paneSession.skipRequestUserInput(
                                          pendingRequestUserInputPayloads(
                                            paneMessages,
                                            paneSession.answeredRequestUserInputIds
                                          )
                                        )
                                      }
                                      onSubmit={response => {
                                        const isImplementationPlanRequest =
                                          isImplementationPlanRequestUserInput(
                                            pendingRequestUserInput
                                          )
                                        const shouldImplementPlan =
                                          isImplementationPlanRequest &&
                                          isImplementationPlanConfirmationResponse(response)
                                        return paneSession.sendRequestUserInputResponse(response, {
                                          requestUserInputResponses:
                                            pendingRequestUserInputResponses(
                                              response,
                                              paneMessages,
                                              paneSession.answeredRequestUserInputIds
                                            ),
                                          appendUserMessage: isImplementationPlanRequest,
                                          forceDefaultCollaborationMode: shouldImplementPlan,
                                        })
                                      }}
                                      onIgnore={() =>
                                        paneSession.ignoreRequestUserInput(
                                          pendingRequestUserInputPayloads(
                                            paneMessages,
                                            paneSession.answeredRequestUserInputIds
                                          )
                                        )
                                      }
                                    />
                                  ) : null
                                }
                              >
                                <>
                                  {!showSequenceDuringApproval && supervisor && (
                                    <SupervisorSuggestionCards
                                      suggestions={supervisor.suggestions}
                                      onAccept={suggestion =>
                                        resolveTaskSupervisorSuggestion(suggestion, 'accepted')
                                      }
                                      onDismiss={suggestion =>
                                        resolveTaskSupervisorSuggestion(suggestion, 'dismissed')
                                      }
                                    />
                                  )}
                                  <ScopedDraftChatInput
                                    alwaysShowComposerToolbar={alwaysShowComposerToolbar}
                                    autoFocus
                                    nativeEmptyCaret
                                    insertion={conversationSelectionInsertion}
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
                                    placeholder={t(
                                      'workbench.follow_up_placeholder',
                                      '要求后续变更'
                                    )}
                                    variant="desktop"
                                    projectChat={projectChatWithModelSelectorSignal}
                                    projectWork={projectWork}
                                    showProjectWorkBar={false}
                                    renderConversationToolSelector={
                                      experimentalFeaturesEnabled
                                        ? selectModel => (
                                            <WorkbenchHarnessSelector
                                              conversationToolLabel={conversationToolLabel}
                                              conversationTools={conversationTools}
                                              selectedToolId={selectedToolId}
                                              disallowEmptySelection
                                              onOpenChange={setToolMenuOpen}
                                              onConversationToolChange={tool => {
                                                if (
                                                  tool.id !== selectedToolId &&
                                                  tool.preferredModel
                                                ) {
                                                  selectModel(tool.preferredModel)
                                                }
                                              }}
                                            />
                                          )
                                        : undefined
                                    }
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
                                    onPause={pauseCurrentResponse}
                                    onCompactContext={
                                      currentRuntimeUsesCodex ||
                                      currentRuntimeTask?.runtime === 'claude_code'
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
                                    supervisorEnabled={Boolean(
                                      supervisor || pendingSupervisorConfig
                                    )}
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
                                    onReorderQueuedMessages={paneSession.reorderQueuedMessages}
                                    queuePaused={paneSession.queuedMessagesPaused}
                                    onResumeQueue={paneSession.resumeQueuedMessages}
                                    onResumeQueueWithInput={
                                      paneSession.resumeQueuedMessagesWithInput
                                    }
                                    onClearQueue={paneSession.clearQueuedMessages}
                                    onSendQueuedAsGuidance={
                                      currentRuntimeUsesCodex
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
                              </RequestUserInputComposer>
                            </>
                          ) : null}
                        </div>
                      </div>
                    </>
                  )
                }
                scrollButtonClassName={DESKTOP_SCROLL_TO_BOTTOM_BUTTON_CLASS}
                devices={devices}
                onContinueInNewConversation={
                  !issueExecutionReadOnly && currentRuntimeTask
                    ? () => {
                        const reference = createConversationMentionReference(
                          runtimeTaskSummary?.title ?? workbenchTitle ?? currentRuntimeTask.taskId,
                          currentRuntimeConversationSource ?? currentRuntimeTask
                        )
                        startNewChat({ initialInput: `${reference} ` })
                      }
                    : undefined
                }
                onRetryFailedMessage={
                  issueExecutionReadOnly
                    ? undefined
                    : message => {
                        void paneSession.retryFailedMessage(message)
                      }
                }
                onSwitchModelForFailedMessage={
                  issueExecutionReadOnly
                    ? undefined
                    : message => {
                        pendingModelRetryRef.current = message
                        setModelSelectorOpenSignal(signal => signal + 1)
                      }
                }
                onLoadFileChangesDiff={(subtaskId, fileChanges) =>
                  loadTurnFileChangesDiff(
                    subtaskId,
                    transcript.getSnapshot().messages,
                    fileChanges,
                    currentRuntimeTask
                  )
                }
                onRevertFileChanges={
                  issueExecutionReadOnly
                    ? undefined
                    : (subtaskId, fileChanges) =>
                        revertTurnFileChanges(
                          subtaskId,
                          transcript.getSnapshot().messages,
                          fileChanges,
                          currentRuntimeTask
                        )
                }
                onOpenFileChangesReview={({
                  subtaskId,
                  loadDiff,
                  reviewTitle,
                  defaultFileTreeVisible,
                  focusFilePath,
                }) => {
                  previousTurnReviewRef.current = {
                    loadDiff,
                    defaultFileTreeVisible,
                    sourceSubtaskId: subtaskId,
                  }
                  setHasPreviousTurnReview(true)
                  void openReviewFromDiffLoader(loadDiff, {
                    reviewTitle,
                    reviewMode: 'previous-turn',
                    defaultFileTreeVisible,
                    focusFilePath,
                    sourceSubtaskId: subtaskId,
                  })
                }}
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
                onForkMessage={
                  !issueExecutionReadOnly &&
                  currentRuntimeUsesCodex &&
                  currentRuntimeTask &&
                  (currentRuntimeTask.workspacePath || runtimeTaskWorkspacePath)
                    ? async message => {
                        const workspacePath =
                          currentRuntimeTask?.workspacePath || runtimeTaskWorkspacePath
                        if (!currentRuntimeTask || !message.turnId || !workspacePath) return
                        paneSession.clearError()
                        await forkTurn({
                          target: {
                            deviceId: currentRuntimeTask.deviceId,
                            workspacePath,
                          },
                          source: currentRuntimeConversationSource ?? currentRuntimeTask,
                          lastTurnId: message.turnId,
                          ...runtimeTaskForkModelOptions(paneModelChat),
                        })
                      }
                    : undefined
                }
                hideRequestUserInputBlocks={Boolean(pendingRequestUserInput)}
                hiddenRequestUserInputIds={paneSession.answeredRequestUserInputIds}
                onShareSelectionAsIssue={
                  selectionSharingMounted
                    ? (text, context) => issueShareRef.current?.openSelection(text, context)
                    : undefined
                }
                onAddSelectionToConversation={addSelectionToConversation}
                onAskSelectionInSidebar={askSelectionInSidebar}
                onOpenSubagent={openConversationSubagent}
              />
            </div>
          ) : rightPanelExpanded ? null : (
            <DesktopEmptyTaskLauncher
              searchActive={paneActive && paneVisible && workbenchVisible}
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
                    <ScopedDraftChatInput
                      alwaysShowComposerToolbar={alwaysShowComposerToolbar}
                      showProjectWorkBar={presentation !== 'popout'}
                      autoFocus
                      nativeEmptyCaret
                      draftStore={paneSession.draftStore}
                      draftScope={paneSession.scopeKey}
                      writeDraft={paneSession.setInputForScope}
                      onDraftEdit={() => {
                        paneSession.onDraftEdit()
                        setCentralHarnessError(null)
                      }}
                      onSubmit={
                        selectedConversationToolUnavailable
                          ? () => undefined
                          : parallelComposer.submit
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
                          : () => {
                              if (centralHarnessError) setCentralHarnessError(null)
                              else paneSession.clearError()
                            }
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
                      projectWork={emptyProjectWork}
                      projectWorkBarMiddleContext={projectSpaceContext}
                      projectWorkBarTrailingContext={newChatToolSelector}
                      toolbarLeadingContext={
                        presentation === 'popout' ? newChatToolSelector : undefined
                      }
                      modelSelectorOverride={
                        requiresConversationToolSelection ? (
                          <ModelSelector
                            models={[]}
                            selectedModel={null}
                            selectedModelOptions={{}}
                            disabled
                            emptyTriggerLabel={t('workbench.conversation_tool_selection_required')}
                            onSelectModel={() => undefined}
                            onSelectModelOption={() => undefined}
                          />
                        ) : activeNewChatLauncher !== 'conversation' &&
                          selectedHarnessPreference ? (
                          <WorkbenchHarnessModelSelector
                            harnessId={selectedHarnessPreference.id}
                            models={harnessModelOptions}
                            selectedModel={selectedHarnessModel}
                            onModelChange={model => {
                              setLocalHarnessModelKeys(current => ({
                                ...current,
                                [selectedHarnessPreference.id]: model?.key ?? null,
                              }))
                              const localHarnesses = localHarnessPreferences.map(preference =>
                                preference.id === selectedHarnessPreference.id
                                  ? { ...preference, modelKey: model?.key ?? null }
                                  : preference
                              )
                              void updateAppPreferences({ localHarnesses }).catch(error => {
                                console.error('Failed to save harness model selection:', error)
                                setCentralHarnessError(
                                  t(
                                    'workbench.harness_model_save_failed',
                                    '编码工具模型选择保存失败'
                                  )
                                )
                              })
                            }}
                          />
                        ) : undefined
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
                      onPause={pauseCurrentResponse}
                      onCompactContext={
                        activeNewChatRuntime === 'codex' || activeNewChatRuntime === 'claude_code'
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
                      onReorderQueuedMessages={paneSession.reorderQueuedMessages}
                      queuePaused={paneSession.queuedMessagesPaused}
                      onResumeQueue={paneSession.resumeQueuedMessages}
                      onResumeQueueWithInput={paneSession.resumeQueuedMessagesWithInput}
                      onClearQueue={paneSession.clearQueuedMessages}
                      onSendQueuedAsGuidance={
                        activeNewChatRuntime === 'codex'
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
