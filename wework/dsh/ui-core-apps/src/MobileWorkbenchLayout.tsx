import { resolveRuntimeProvider } from '@/providers'
import { PersonalPipelineConfirmation } from '@/components/chat/PersonalPipelineConfirmation'
import type { ProjectChatControls } from '@/components/chat/ChatInput'
import { ModelSelector } from '@/components/chat/composer/ModelSelector'
import { ProjectWorkBar } from '@/components/chat/composer/ProjectWorkBar'
import { CloudConnectorAuthCard, ConnectorAuthCard } from '@/components/chat/ConnectorAuthCard'
import { RequestUserInputCard } from '@/components/chat/RequestUserInputCard'
import { RequestUserInputComposer } from '@/components/chat/RequestUserInputComposer'
import {
  isImplementationPlanConfirmationResponse,
  isImplementationPlanRequestUserInput,
  requestUserInputPayloadKey,
} from '@/components/chat/requestUserInputMessages'
import { ScrollableMessageArea } from '@/components/chat/ScrollableMessageArea'
import { PluginWorkspaceConversationResult } from '@/components/plugins/PluginWorkspaceConversationResult'
import { MobileSettingsPage } from '@/components/settings/MobileSettingsPage'
import { stripAppBasePath } from '@/config/runtime'
import {
  defaultAppearance,
  getWorkbenchBackground,
  useOptionalAppearance,
  WorkbenchBackground,
} from '@/features/appearance'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { executeDshAction, type WeworkDshAction } from '@/features/dsh-runtime/dshActions'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import { useDshSlotEntries } from '@/features/dsh-runtime/useDshSlotEntries'
import { useLocalConnectorAuthRecovery } from '@/features/plugins/useLocalConnectorAuthRecovery'
import { usePluginTrialPromptRefinement } from '@/features/plugins/usePluginTrialPromptRefinement'
import { useWorkbenchSidebarReminders } from '@/features/workbench/runtimeTaskReminders'
import { useWorkbench, useWorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import { findRuntimeTask } from '@/features/workbench/workbenchRuntimeHelpers'
import { useRuntimeTaskPermissions } from '@/features/workbench/useRuntimeTaskPermissions'
import { useTranslation } from '@/hooks/useTranslation'
import { createConversationMentionReference } from '@/lib/conversation-mentions'
import {
  isCloudDevice,
  isDeviceBelowWeWorkVersion,
  isWeWorkCompatibleDevice,
  WEWORK_MIN_EXECUTOR_VERSION,
} from '@/lib/device-capabilities'
import { isSettingsRoute, navigateTo } from '@/lib/navigation'
import { cn } from '@/lib/utils'
import {
  findWorkbenchDevice,
  getActiveWorkbenchDeviceId,
  getWorkbenchDeviceUnavailableDisplayName,
  isWorkbenchDeviceOnline,
} from '@/lib/workbench-device'
import type { RuntimeWorkLoadState, WorkbenchMessage } from '@/types/workbench'
import { useWindowEvent } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ArrowLeftRight, Bot, Menu } from 'lucide-react'
import { memo, useCallback, useRef, useState } from 'react'
import { ScopedDraftChatInput } from '@/components/layout/BufferedChatInput'
import { ConversationDeviceOfflineBanner } from '@/components/layout/ConversationDeviceOfflineBanner'
import { DeviceStatusPrompt } from '@/components/layout/DeviceStatusPrompt'
import { MobileDrawer } from '@/components/layout/MobileDrawer'
import {
  pendingRequestUserInputPayload,
  pendingRequestUserInputPayloads,
  pendingRequestUserInputResponses,
} from '@/components/layout/requestUserInputOverlay'
import { SubagentStatusIndicator } from '@/components/layout/SubagentStatusIndicator'
import { TaskForkDialog } from '@/components/layout/TaskForkDialog'
import { useWorkbenchPaneEnvironment } from '@/components/layout/useWorkbenchPaneEnvironment'
import { useWorkbenchPaneSession } from '@/components/layout/useWorkbenchPaneSession'
import { useWorkbenchProjectWorkControls } from '@/components/layout/useWorkbenchProjectWorkControls'
import {
  getWorkbenchPaneKey,
  type WorkbenchPaneIdentity,
} from '@/components/layout/workbenchPaneIdentity'
import { isWorktreeCreationPending } from '@/components/layout/worktreeCreationState'
import { WorktreeCreationStatus } from '@/components/layout/WorktreeCreationStatus'

export function MobileWorkbenchLayout() {
  const { state } = useWorkbench()
  const appearanceContext = useOptionalAppearance()
  const appearance = appearanceContext?.appearance ?? defaultAppearance
  const background = getWorkbenchBackground(appearance, appearanceContext?.resolvedMode ?? 'light')
  const activePane: WorkbenchPaneIdentity = {
    currentRuntimeTask: state.currentRuntimeTask,
    currentProject: state.currentProject,
    standaloneChatKey: state.standaloneChatKey,
  }
  return (
    <div className="relative h-dvh overflow-hidden bg-background">
      <WorkbenchBackground />
      <div
        className={cn(
          'relative flex min-w-0 flex-1 overflow-hidden',
          background.imagePath && background.inMain ? 'h-dvh bg-background/20' : 'h-dvh'
        )}
      >
        <MobileWorkbenchPane
          key={getWorkbenchPaneKey(activePane)}
          pane={activePane}
          runtimeWorkLoad={state.runtimeWorkLoad}
        />
      </div>
    </div>
  )
}

const MobileWorkbenchPane = memo(function MobileWorkbenchPane({
  pane,
  runtimeWorkLoad,
}: {
  pane: WorkbenchPaneIdentity
  runtimeWorkLoad: RuntimeWorkLoadState
}) {
  const appearanceContext = useOptionalAppearance()
  const appearance = appearanceContext?.appearance ?? defaultAppearance
  const background = getWorkbenchBackground(appearance, appearanceContext?.resolvedMode ?? 'light')
  const {
    state,
    upgradingDevices,
    projectChat,
    upgradeDevice,
    loadTurnFileChangesDiff,
    revertTurnFileChanges,
    forkCurrentRuntimeTask,
    startNewChat: onNewChat,
    startStandaloneChat: onStartStandaloneChat,
    selectProject: onSelectProject,
    openRuntimeTask: onOpenRuntimeTask,
    createProject: onCreateProject,
    createGitWorkspaceProject: onCreateGitWorkspaceProject,
    prepareDeviceWorkspace: onPrepareDeviceWorkspace,
    deleteDeviceWorkspace: onDeleteDeviceWorkspace,
    listGitRepositories: onListGitRepositories,
    listGitBranches: onListGitBranches,
    updateProjectName: onUpdateProjectName,
    removeProject: onRemoveProject,
    getDeviceHomeDirectory: onGetDeviceHomeDirectory,
    getProjectWorkspaceRoot: onGetProjectWorkspaceRoot,
    listDeviceDirectories: onListDeviceDirectories,
    createDeviceDirectory: onCreateDeviceDirectory,
    refreshWorkLists: onRefreshWorkLists,
    services,
    workspaceFileApi,
  } = useWorkbenchPaneContext()
  const { t } = useTranslation('common')
  const actions = useDshSlotEntries<WeworkDshAction>(WEWORK_DSH_SLOTS.action)
  const openPluginCenterAction = actions.find(action => action.id === 'plugin-center.open') ?? null
  const activeItem = 'chat'
  const taskReminders = useWorkbenchSidebarReminders()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [modelSelectorOpenSignal, setModelSelectorOpenSignal] = useState(0)
  const pendingModelRetryRef = useRef<WorkbenchMessage | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(() =>
    isSettingsRoute(stripAppBasePath(window.location.pathname))
  )
  const [forkDialogOpen, setForkDialogOpen] = useState(false)
  const currentRuntimeTask = pane.currentRuntimeTask
  const activePaneProject = pane.currentProject
  const paneSession = useWorkbenchPaneSession({
    currentRuntimeTask,
    scopeKey: getWorkbenchPaneKey(pane),
    projectId: activePaneProject?.id ?? null,
  })
  const refinePluginTrialPrompt = usePluginTrialPromptRefinement({
    source: currentRuntimeTask,
    project: activePaneProject,
  })
  const cloudConnection = useOptionalCloudConnection()
  const connectorAuthRecovery = useLocalConnectorAuthRecovery({
    onError: message => paneSession.setError(message),
    messages: paneSession.messages,
    cloudConnection: {
      apiBaseUrl: cloudConnection.apiBaseUrl,
      token: cloudConnection.token,
    },
    onResumeSend: async input => {
      await paneSession.sendContinuation(input)
    },
  })
  const submitPaneInput = useCallback(
    async (value?: string) => {
      connectorAuthRecovery.clearPending()
      return paneSession.send(value)
    },
    [connectorAuthRecovery, paneSession]
  )
  const retryFailedMessage = paneSession.retryFailedMessage
  const paneMessages = paneSession.messages
  const pendingRequestUserInput = pendingRequestUserInputPayload(
    paneMessages,
    paneSession.answeredRequestUserInputIds
  )
  const paneQueuedMessages = paneSession.queuedMessages
  const paneGuidanceMessages = paneSession.guidanceMessages
  const paneIsBusy = paneSession.status.isBusy
  const hasConversation = paneMessages.length > 0 || currentRuntimeTask
  const runtimeTaskSummary = findRuntimeTask(state.runtimeWork, currentRuntimeTask)
  const taskPermissions = useRuntimeTaskPermissions(
    currentRuntimeTask,
    runtimeTaskSummary,
    state.user?.id,
    services.standInApi,
    onRefreshWorkLists
  )
  const currentRuntimeProvider = resolveRuntimeProvider(
    runtimeTaskSummary?.runtime ?? currentRuntimeTask?.runtime
  )
  const currentRuntimeSupportsTaskFork = currentRuntimeProvider.capabilities.supportsTaskFork
  const currentRuntimeSupportsCompact =
    currentRuntimeProvider.conversationPolicy.compactMode !== 'unsupported'
  const currentRuntimeSupportsQueuedGuidance =
    currentRuntimeProvider.capabilities.supportsQueuedGuidance
  const isCreatingWorktree = isWorktreeCreationPending(
    runtimeTaskSummary,
    paneSession.status.sendPhase,
    paneSession.status.workspaceCreationKind
  )
  const activeConversationProject = activePaneProject
  const effectiveProjectChat = projectChat ?? {
    models: [],
    selectedModel: null,
    selectedModelOptions: {},
    isModelSelectionReady: true,
    isOptionsLocked: false,
    setSelectedModel: () => {},
    setSelectedModelOption: () => {},
  }
  const retryFailedMessageAfterModelSelect = useCallback(() => {
    const message = pendingModelRetryRef.current
    if (!message) return
    pendingModelRetryRef.current = null
    queueMicrotask(() => {
      void retryFailedMessage(message)
    })
  }, [retryFailedMessage])
  const projectChatWithModelSelectorSignal: ProjectChatControls = {
    ...effectiveProjectChat,
    ...taskPermissions,
    modelSelectorOpenSignal,
    setSelectedModel: model => {
      effectiveProjectChat.setSelectedModel(model)
      if (model) retryFailedMessageAfterModelSelect()
    },
    setSelectedModelAndOptions: effectiveProjectChat.setSelectedModelAndOptions
      ? (model, options) => {
          effectiveProjectChat.setSelectedModelAndOptions?.(model, options)
          retryFailedMessageAfterModelSelect()
        }
      : undefined,
    onModelSelectorOpenChange: (open, closeReason) => {
      effectiveProjectChat.onModelSelectorOpenChange?.(open, closeReason)
      if (!open && closeReason !== 'selection') pendingModelRetryRef.current = null
    },
    onRefineTrialPrompt: refinePluginTrialPrompt,
  }
  const mobileModelSelector = (
    <ModelSelector
      models={effectiveProjectChat.models}
      selectedModel={effectiveProjectChat.selectedModel}
      selectedModelOptions={effectiveProjectChat.selectedModelOptions}
      openSignal={modelSelectorOpenSignal}
      disabled={false}
      onSelectModel={projectChatWithModelSelectorSignal.setSelectedModel}
      onSelectModelOption={effectiveProjectChat.setSelectedModelOption}
      onOpenChange={projectChatWithModelSelectorSignal.onModelSelectorOpenChange}
      onBlockedModelSelect={effectiveProjectChat.onBlockedModelSelect}
      menuPlacement="below"
      buttonClassName="max-w-[min(14rem,calc(100vw-6rem))] bg-surface px-3"
      menuClassName="left-0 right-auto w-[min(34rem,calc(100vw-2rem))]"
    />
  )
  const emptyTitle = activeConversationProject
    ? t('workbench.project_empty_title', {
        defaultValue: `我们应该在 ${activeConversationProject.name} 中构建什么？`,
        projectName: activeConversationProject.name,
      })
    : t('workbench.empty_title', '我们该做什么？')
  const baseProjectWork = useWorkbenchProjectWorkControls({ pane })
  const { projectWork: effectiveProjectWork, workspaceTarget } = useWorkbenchPaneEnvironment({
    pane,
    projectWork: baseProjectWork,
  })
  const activeDeviceId =
    currentRuntimeTask?.deviceId ??
    getActiveWorkbenchDeviceId({
      currentProject: activeConversationProject,
      standaloneDeviceId: effectiveProjectWork.currentStandaloneDeviceId,
    })
  const activeDevice = findWorkbenchDevice(state.devices, activeDeviceId)
  const canEditLastUserMessage = Boolean(
    currentRuntimeTask &&
    currentRuntimeProvider.conversationPolicy.resolveMessageEditPolicy(
      currentRuntimeTask,
      runtimeTaskSummary
    ).kind === 'all' &&
    (activeDevice?.device_type === 'local' || activeDeviceId === 'local-device') &&
    !paneSession.status.isBusy
  )
  const activeDeviceUnavailable = Boolean(activeDeviceId) && !isWorkbenchDeviceOnline(activeDevice)
  const showConversationDeviceBanner =
    Boolean(activeDeviceId) && (!activeDevice || activeDevice.status === 'offline')
  const activeDeviceVersionUnsupported = Boolean(
    activeDevice && isDeviceBelowWeWorkVersion(activeDevice)
  )
  const noStandaloneCompatibleDevice =
    !activeConversationProject &&
    !currentRuntimeTask &&
    !activeDeviceId &&
    !state.devices.some(
      device => isWorkbenchDeviceOnline(device) && isWeWorkCompatibleDevice(device)
    )
  const composerDisabled =
    activeDeviceUnavailable || activeDeviceVersionUnsupported || noStandaloneCompatibleDevice
  const composerDisabledReason = activeDeviceUnavailable
    ? t('workbench.device_status_active_unavailable', {
        device:
          getWorkbenchDeviceUnavailableDisplayName(activeDevice) ||
          t('workbench.current_device', '当前设备'),
      })
    : activeDeviceVersionUnsupported
      ? t(
          activeDevice && isCloudDevice(activeDevice)
            ? 'workbench.device_status_cloud_version_required'
            : 'workbench.device_status_active_upgrade_required',
          {
            device: activeDevice?.name || activeDeviceId || t('workbench.project_device'),
            version: WEWORK_MIN_EXECUTOR_VERSION,
          }
        )
      : noStandaloneCompatibleDevice
        ? t('workbench.device_status_no_online_device')
        : undefined
  const inlineComposerDisabledReason = showConversationDeviceBanner
    ? undefined
    : composerDisabledReason

  useWindowEvent('popstate', () => {
    setSettingsOpen(isSettingsRoute(stripAppBasePath(window.location.pathname)))
  })

  if (settingsOpen) {
    return (
      <MobileSettingsPage
        services={services}
        devices={state.devices}
        onOpenRuntimeTask={onOpenRuntimeTask}
        onRefreshWorkLists={onRefreshWorkLists}
        onBack={() => {
          setSettingsOpen(false)
          navigateTo('/')
        }}
        onOpenPlugins={
          openPluginCenterAction ? () => executeDshAction(openPluginCenterAction) : undefined
        }
      />
    )
  }

  if (state.isBootstrapping) {
    return (
      <div className="flex h-full overflow-hidden bg-background text-text-primary">
        <main
          className="flex h-full min-h-0 w-full flex-col overflow-hidden"
          data-testid="mobile-workbench-loading"
        />
      </div>
    )
  }

  return (
    <div
      className={cn(
        'flex h-full overflow-hidden text-text-primary',
        background.imagePath && background.inMain ? 'bg-background/20' : 'bg-background'
      )}
    >
      <main className="flex h-full min-h-0 w-full flex-col overflow-hidden">
        {hasConversation ? (
          <div className="relative min-h-0 flex-1 overflow-hidden">
            <header
              data-testid="mobile-conversation-header"
              className={cn(
                'pointer-events-none absolute left-0 right-0 top-0 z-chrome flex min-h-[56px] items-center gap-2 border-b border-border/60 px-3 pb-2 pt-[max(6px,env(safe-area-inset-top))]',
                background.imagePath && background.inTopBar
                  ? 'bg-background/20'
                  : 'bg-background/95 backdrop-blur'
              )}
            >
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="open-mobile-drawer-button"
                onClick={() => setDrawerOpen(true)}
                className="pointer-events-auto flex h-11 min-w-[44px] items-center justify-center rounded-full text-text-primary hover:bg-surface"
                aria-label={t('workbench.open_menu', '打开菜单')}
              >
                <Menu className="h-5 w-5" />
              </ControlButton>
              <div className="pointer-events-auto flex min-w-0 flex-1 justify-start">
                {mobileModelSelector}
              </div>
              {currentRuntimeTask ? (
                <div className="pointer-events-auto flex items-center gap-1">
                  <SubagentStatusIndicator
                    statuses={paneSession.subagentStatuses}
                    availableWidth={0}
                    compact
                  />
                  {currentRuntimeSupportsTaskFork && (
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      data-testid="mobile-fork-runtime-task-button"
                      className="flex h-11 min-w-[44px] items-center justify-center rounded-full text-text-primary hover:bg-surface"
                      aria-label={t('workbench.task_fork_title', '复制任务')}
                      onClick={() => setForkDialogOpen(true)}
                    >
                      <ArrowLeftRight className="h-5 w-5" />
                    </ControlButton>
                  )}
                </div>
              ) : (
                <div className="h-11 min-w-[44px]" />
              )}
            </header>
            <ScrollableMessageArea
              messages={paneMessages}
              loading={paneSession.transcriptLoading}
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
              turnNavigation={paneSession.turnNavigation}
              loadedTranscriptRanges={paneSession.loadedTranscriptRanges}
              onLoadMoreBefore={paneSession.loadMoreTranscriptBefore}
              onLoadTurnNavigationItem={paneSession.loadTranscriptTurnNavigationItem}
              onLoadTranscriptGap={paneSession.loadTranscriptGap}
              conversationKey={
                currentRuntimeTask
                  ? `${currentRuntimeTask.deviceId}:${currentRuntimeTask.taskId}`
                  : null
              }
              className="h-full"
              scrollerClassName={isCreatingWorktree ? 'pt-16' : 'pb-28 pt-16'}
              contentFooter={
                isCreatingWorktree ? (
                  <WorktreeCreationStatus className="py-8" />
                ) : (
                  <PluginWorkspaceConversationResult
                    taskId={currentRuntimeTask?.taskId}
                    workspacePath={currentRuntimeTask?.workspacePath}
                    messages={paneMessages}
                    waiting={paneSession.status.isWaitingForAssistantIndicator}
                    onSendAction={(message, additionalContext) =>
                      paneSession.send(message, { additionalContext })
                    }
                  />
                )
              }
              devices={state.devices}
              onContinueInNewConversation={
                currentRuntimeTask
                  ? () => {
                      const reference = createConversationMentionReference(
                        runtimeTaskSummary?.title ?? currentRuntimeTask.taskId,
                        currentRuntimeTask
                      )
                      onNewChat({ initialInput: `${reference} ` })
                    }
                  : undefined
              }
              onRetryFailedMessage={message => {
                void paneSession.retryFailedMessage(message)
              }}
              onSwitchModelForFailedMessage={message => {
                pendingModelRetryRef.current = message
                setModelSelectorOpenSignal(signal => signal + 1)
              }}
              onLoadFileChangesDiff={(subtaskId, fileChanges) =>
                loadTurnFileChangesDiff(subtaskId, paneMessages, fileChanges, currentRuntimeTask)
              }
              onRevertFileChanges={(subtaskId, fileChanges) =>
                revertTurnFileChanges(subtaskId, paneMessages, fileChanges, currentRuntimeTask)
              }
              onEditLastUserMessage={paneSession.editLastUserMessage}
              canEditLastUserMessage={canEditLastUserMessage}
              onRequestUserInputSubmit={paneSession.sendRequestUserInputResponse}
              onRequestUserInputIgnore={paneSession.ignoreRequestUserInput}
              hideRequestUserInputBlocks
              hiddenRequestUserInputIds={paneSession.answeredRequestUserInputIds}
            />
            {!isCreatingWorktree && (
              <div
                data-testid="mobile-chat-input-dock"
                className="pointer-events-none absolute bottom-0 left-0 right-0 z-chrome px-4 pb-[max(16px,env(safe-area-inset-bottom))] pt-3"
              >
                <div className="pointer-events-auto">
                  {showConversationDeviceBanner ? (
                    <ConversationDeviceOfflineBanner
                      device={activeDevice}
                      deviceId={activeDeviceId}
                      className="mb-2"
                    />
                  ) : (
                    <DeviceStatusPrompt
                      devices={state.devices}
                      upgradingDevices={upgradingDevices}
                      onUpgradeDevice={upgradeDevice}
                      onOpenCloudDeviceSettings={() => navigateTo('/settings/connections')}
                      activeDeviceId={activeDeviceId}
                      requiresOnlineCompatibleDevice={noStandaloneCompatibleDevice}
                      compact
                      className="mb-2"
                    />
                  )}
                  {currentRuntimeTask && (
                    <PersonalPipelineConfirmation
                      handle={runtimeTaskSummary?.runtimeHandle}
                      address={currentRuntimeTask}
                      services={services}
                    />
                  )}
                  {connectorAuthRecovery.pending ? (
                    connectorAuthRecovery.pending.cloud ? (
                      <CloudConnectorAuthCard
                        slug={connectorAuthRecovery.pending.cloud.slug}
                        apiBaseUrl={cloudConnection.apiBaseUrl}
                        token={cloudConnection.token}
                        onSuccess={() => {
                          void connectorAuthRecovery.completePending()
                        }}
                        onCancel={connectorAuthRecovery.clearPending}
                      />
                    ) : (
                      <ConnectorAuthCard
                        target={connectorAuthRecovery.pending.target}
                        title={connectorAuthRecovery.pending.title}
                        onSuccess={() => {
                          void connectorAuthRecovery.completePending()
                        }}
                        onCancel={connectorAuthRecovery.clearPending}
                      />
                    )
                  ) : (
                    <RequestUserInputComposer
                      payload={pendingRequestUserInput}
                      source={currentRuntimeTask}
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
                              paneIsBusy && currentRuntimeTask && !composerDisabled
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
                                isImplementationPlanRequestUserInput(pendingRequestUserInput)
                              const shouldImplementPlan =
                                isImplementationPlanRequest &&
                                isImplementationPlanConfirmationResponse(response)
                              return paneSession.sendRequestUserInputResponse(response, {
                                requestUserInputResponses: pendingRequestUserInputResponses(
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
                      <ScopedDraftChatInput
                        draftStore={paneSession.draftStore}
                        draftScope={paneSession.scopeKey}
                        writeDraft={paneSession.setInputForScope}
                        onDraftEdit={paneSession.onDraftEdit}
                        onSubmit={submitPaneInput}
                        disabled={composerDisabled}
                        submitDisabled={paneSession.status.isSubmitting}
                        error={paneSession.error}
                        onDismissError={paneSession.clearError}
                        disabledReason={inlineComposerDisabledReason}
                        placeholder={t('workbench.follow_up_placeholder', '要求后续变更')}
                        projectChat={projectChatWithModelSelectorSignal}
                        runtimeTokenMetricsAddress={currentRuntimeTask ?? null}
                        modelSelectorOverride={null}
                        projectWork={effectiveProjectWork}
                        workspaceTarget={workspaceTarget}
                        workspaceFileApi={workspaceFileApi}
                        queuedMessages={paneQueuedMessages}
                        guidanceMessages={paneGuidanceMessages}
                        codeComments={paneSession.codeCommentContexts}
                        isStreaming={paneIsBusy}
                        onPause={() => void paneSession.pauseCurrentResponse()}
                        onCompactContext={
                          currentRuntimeSupportsCompact
                            ? () => void paneSession.compactContext()
                            : undefined
                        }
                        taskPlan={paneSession.taskPlan}
                        onCancelQueuedMessage={paneSession.cancelQueuedMessage}
                        onForceStartQueuedMessage={paneSession.forceStartQueuedMessage}
                        onReorderQueuedMessages={paneSession.reorderQueuedMessages}
                        queuePaused={paneSession.queuedMessagesPaused}
                        onResumeQueue={paneSession.resumeQueuedMessages}
                        onResumeQueueWithInput={paneSession.resumeQueuedMessagesWithInput}
                        onClearQueue={paneSession.clearQueuedMessages}
                        onSendQueuedAsGuidance={
                          currentRuntimeSupportsQueuedGuidance
                            ? paneSession.sendQueuedAsGuidance
                            : undefined
                        }
                        onInterruptAndSendQueuedMessage={paneSession.interruptAndSendQueued}
                        onEditQueuedMessage={paneSession.editQueuedMessage}
                        onCancelGuidanceMessage={paneSession.cancelGuidanceMessage}
                        onClearCodeComments={paneSession.clearCodeComments}
                      />
                    </RequestUserInputComposer>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="flex h-full min-h-0 flex-col pb-[max(16px,env(safe-area-inset-bottom))]">
            <header
              data-testid="mobile-empty-header"
              className={cn(
                'flex min-h-[56px] shrink-0 items-center gap-2 border-b border-transparent px-3 pb-2 pt-[max(6px,env(safe-area-inset-top))]',
                background.imagePath && background.inTopBar
                  ? 'bg-background/20'
                  : 'bg-background/95'
              )}
            >
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="open-mobile-drawer-button"
                onClick={() => setDrawerOpen(true)}
                className="flex h-11 min-w-[44px] items-center justify-center rounded-full text-text-primary hover:bg-surface"
                aria-label={t('workbench.open_menu', '打开菜单')}
              >
                <Menu className="h-5 w-5" />
              </ControlButton>
              <div className="flex min-w-0 flex-1 justify-start">{mobileModelSelector}</div>
              <div className="h-11 min-w-[44px]" />
            </header>

            <section className="flex min-h-0 flex-1 items-center justify-center px-5 pb-6">
              <div
                data-testid="mobile-empty-state-content"
                className="flex w-full max-w-[360px] flex-col items-center gap-6"
              >
                <Bot className="h-8 w-8 text-text-muted" />
                <h1 className="heading-lg text-center tracking-normal">{emptyTitle}</h1>
                <ProjectWorkBar
                  {...effectiveProjectWork}
                  extensionContext={effectiveProjectWork}
                  className="min-h-0 flex-col justify-center gap-1 px-0"
                  buttonClassName="bg-surface px-4 text-text-primary"
                  menuClassName="left-1/2 w-[min(20rem,calc(100vw-2.5rem))] -translate-x-1/2"
                  emptyLabel={t('workbench.select_project', '选择项目')}
                />
              </div>
            </section>
            <div data-testid="mobile-empty-chat-input-dock" className="px-4 pb-0 pt-3">
              <DeviceStatusPrompt
                devices={state.devices}
                upgradingDevices={upgradingDevices}
                onUpgradeDevice={upgradeDevice}
                onOpenCloudDeviceSettings={() => navigateTo('/settings/connections')}
                activeDeviceId={activeDeviceId}
                requiresOnlineCompatibleDevice={noStandaloneCompatibleDevice}
                compact
                className="mb-2"
              />
              <ScopedDraftChatInput
                draftStore={paneSession.draftStore}
                draftScope={paneSession.scopeKey}
                writeDraft={paneSession.setInputForScope}
                onDraftEdit={paneSession.onDraftEdit}
                onSubmit={submitPaneInput}
                disabled={composerDisabled}
                submitDisabled={paneSession.status.isSubmitting}
                error={paneSession.error}
                onDismissError={paneSession.clearError}
                disabledReason={inlineComposerDisabledReason}
                placeholder={t('workbench.mobile_input_placeholder', '询问 Wework')}
                projectChat={projectChatWithModelSelectorSignal}
                runtimeTokenMetricsAddress={currentRuntimeTask ?? null}
                modelSelectorOverride={null}
                projectWork={effectiveProjectWork}
                workspaceTarget={workspaceTarget}
                workspaceFileApi={workspaceFileApi}
                queuedMessages={paneQueuedMessages}
                guidanceMessages={paneGuidanceMessages}
                codeComments={paneSession.codeCommentContexts}
                isStreaming={paneIsBusy}
                onPause={() => void paneSession.pauseCurrentResponse()}
                onCompactContext={
                  currentRuntimeSupportsCompact
                    ? () => void paneSession.compactContext()
                    : undefined
                }
                taskPlan={paneSession.taskPlan}
                onCancelQueuedMessage={paneSession.cancelQueuedMessage}
                onForceStartQueuedMessage={paneSession.forceStartQueuedMessage}
                onReorderQueuedMessages={paneSession.reorderQueuedMessages}
                queuePaused={paneSession.queuedMessagesPaused}
                onResumeQueue={paneSession.resumeQueuedMessages}
                onResumeQueueWithInput={paneSession.resumeQueuedMessagesWithInput}
                onClearQueue={paneSession.clearQueuedMessages}
                onSendQueuedAsGuidance={
                  currentRuntimeSupportsQueuedGuidance
                    ? paneSession.sendQueuedAsGuidance
                    : undefined
                }
                onInterruptAndSendQueuedMessage={paneSession.interruptAndSendQueued}
                onEditQueuedMessage={paneSession.editQueuedMessage}
                onCancelGuidanceMessage={paneSession.cancelGuidanceMessage}
                onClearCodeComments={paneSession.clearCodeComments}
              />
            </div>
          </div>
        )}
      </main>

      <MobileDrawer
        open={drawerOpen}
        user={state.user}
        devices={state.devices}
        projects={state.projects}
        runtimeWork={state.runtimeWork}
        runtimeWorkLoad={runtimeWorkLoad}
        currentProjectId={activeConversationProject?.id}
        currentRuntimeTask={currentRuntimeTask}
        unreadRuntimeTaskKeys={taskReminders.unreadTaskKeys}
        activeItem={activeItem}
        onClose={() => setDrawerOpen(false)}
        onNewChat={onNewChat}
        onStartStandaloneChat={onStartStandaloneChat}
        onOpenSettings={() => {
          setSettingsOpen(true)
          navigateTo('/settings')
        }}
        onCreateProject={onCreateProject}
        onCreateGitWorkspaceProject={onCreateGitWorkspaceProject}
        onPrepareDeviceWorkspace={onPrepareDeviceWorkspace}
        onDeleteDeviceWorkspace={onDeleteDeviceWorkspace}
        onListGitRepositories={onListGitRepositories}
        onListGitBranches={onListGitBranches}
        onGetDeviceHomeDirectory={onGetDeviceHomeDirectory}
        onGetProjectWorkspaceRoot={onGetProjectWorkspaceRoot}
        onListDeviceDirectories={onListDeviceDirectories}
        onCreateDeviceDirectory={onCreateDeviceDirectory}
        onUpdateProjectName={onUpdateProjectName}
        onRemoveProject={onRemoveProject}
        onSelectProject={onSelectProject}
        onOpenRuntimeTask={onOpenRuntimeTask}
        onRefreshWorkLists={onRefreshWorkLists}
      />
      {forkDialogOpen && currentRuntimeTask && (
        <TaskForkDialog
          key={currentRuntimeTask.taskId}
          source={currentRuntimeTask}
          runtimeWork={state.runtimeWork}
          currentProject={activeConversationProject}
          devices={state.devices}
          requiresStop={paneIsBusy}
          onOpenChange={setForkDialogOpen}
          onStopCurrentResponse={() => paneSession.pauseCurrentResponse()}
          onPrepareDeviceWorkspace={onPrepareDeviceWorkspace}
          onDeleteDeviceWorkspace={onDeleteDeviceWorkspace}
          onGetDeviceHomeDirectory={onGetDeviceHomeDirectory}
          onGetProjectWorkspaceRoot={onGetProjectWorkspaceRoot}
          onListDeviceDirectories={onListDeviceDirectories}
          onCreateDeviceDirectory={onCreateDeviceDirectory}
          onFork={async target => {
            await forkCurrentRuntimeTask(target)
          }}
        />
      )}
    </div>
  )
})
