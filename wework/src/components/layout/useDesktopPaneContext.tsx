import { resolveRuntimeTaskWorkspacePath } from '@wegent/chat-core/runtime-task-lookup'
import { supportsRuntimeCapability } from '@/providers'
import type { DesktopWorkbenchPaneProps } from './desktopWorkbenchMainHelpers'
import { createMcpAppConversationServices } from '@/features/mcp-apps/conversationServices'
import {
  createDesktopPaneContextSource,
  readDesktopPaneRuntimeTaskSummary,
} from './desktopPaneContextSource'
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { ProjectChatControls } from '@/components/chat/ChatInput'
import { useExperimentalFeaturesEnabled } from '@/features/experimental-features/useExperimentalFeaturesEnabled'
import { useAppPreferencesState } from '@/features/app-preferences/useAppPreferencesState'
import { useWorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import { useRuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle'
import { reconcileRuntimeTaskAddress } from '@/features/workbench/workbenchInventoryState'
import { useBlankPaneModelSelection } from '@/features/workbench/useBlankPaneModelSelection'
import { useRuntimeTaskModelSelection } from '@/features/workbench/useRuntimeTaskModelSelection'
import { useWorkbenchModels } from '@/features/workbench/useWorkbenchModels'
import { useTranslation } from '@/hooks/useTranslation'
import { createConversationMentionReference } from '@/lib/conversation-mentions'
import { getActiveWorkbenchDeviceId, resolveRemoteModelDeviceId } from '@/lib/workbench-device'
import { findRuntimeWorkProject, workspaceTargetDeviceId } from '@/lib/workspace-target'
import {
  defaultAppearance,
  getWorkbenchBackground,
  useOptionalAppearance,
} from '@/features/appearance'
import { getWorkbenchPaneKey } from './workbenchPaneIdentity'
import {
  useWorkbenchPaneActive,
  useWorkbenchPaneId,
  useWorkbenchPaneHeaderActionsPortalId,
  useWorkbenchPaneVisible,
} from './workbenchPanePresentation'
import { useWorkbenchPaneSession } from './useWorkbenchPaneSession'
import {
  findProjectDeviceWorkspace,
  truncateRuntimeTaskTitle,
} from '@/features/workbench/workbenchRuntimeHelpers'
import { useWorkbenchPaneEnvironment } from './useWorkbenchPaneEnvironment'
import { useWorkbenchProjectWorkControls } from './useWorkbenchProjectWorkControls'
import { useActivePaneDiagnostics, type ActivePaneDiagnostics } from './activePaneDiagnostics'
import { usePluginTrialPromptRefinement } from '@/features/plugins/usePluginTrialPromptRefinement'
import { useWorkbenchCloudProjectContext } from './useWorkbenchCloudProjectContext'
import {
  blankPaneModelControlOverrides,
  runtimeTaskModelControlOverrides,
} from '@/features/workbench/runtimeTaskModelControls'
import { useRuntimeTaskPermissions } from '@/features/workbench/useRuntimeTaskPermissions'
import {
  DEFAULT_ENVIRONMENT_INFO_VISIBILITY,
  getWorkbenchPaneBrowserLabel,
} from './desktopWorkbenchMainHelpers'

interface Input {
  renderAssistantContent?: DesktopWorkbenchPaneProps['renderAssistantContent']
  pane: DesktopWorkbenchPaneProps['pane']
  workbenchVisible: DesktopWorkbenchPaneProps['workbenchVisible']
  presentation: DesktopWorkbenchPaneProps['presentation']
  environmentInfoVisibilityByPane: DesktopWorkbenchPaneProps['environmentInfoVisibilityByPane']
  initialWorkspaceState?: DesktopWorkbenchPaneProps['initialWorkspaceState']
  activeLocalHarnessSession: DesktopWorkbenchPaneProps['activeLocalHarnessSession']
}
export function useDesktopPaneContext({
  renderAssistantContent,
  pane,
  workbenchVisible,
  presentation,
  environmentInfoVisibilityByPane,
  initialWorkspaceState,
  activeLocalHarnessSession,
}: Input) {
  // A custom surface supplies its own content and does not mount the task composer.
  const ownsConversation = renderAssistantContent === undefined
  const paneActive = useWorkbenchPaneActive()
  const showComposerProjectMenuAction = presentation === 'popout'
  const alwaysShowComposerToolbar = presentation === 'popout'
  const paneVisible = useWorkbenchPaneVisible()
  const paneId = useWorkbenchPaneId()
  const paneHeaderActionsPortalId = useWorkbenchPaneHeaderActionsPortalId()
  const splitMode = paneHeaderActionsPortalId !== null
  const environmentInfoVisibility =
    environmentInfoVisibilityByPane[paneId] ?? DEFAULT_ENVIRONMENT_INFO_VISIBILITY
  const environmentInfoPinned = presentation === 'workbench' && environmentInfoVisibility.pinned
  const environmentInfoOverlayOpen = environmentInfoVisibility.overlayOpen
  const experimentalFeaturesEnabled = useExperimentalFeaturesEnabled()
  const appPreferences = useAppPreferencesState()
  const appearanceContext = useOptionalAppearance()
  const appearance = appearanceContext?.appearance ?? defaultAppearance
  const background = getWorkbenchBackground(appearance, appearanceContext?.resolvedMode ?? 'light')
  const {
    state,
    workspaceFileApi,
    upgradingDevices,
    projectChat,
    upgradeDevice,
    loadTurnFileChangesDiff,
    revertTurnFileChanges,
    forkCurrentRuntimeTask,
    prepareDeviceWorkspace,
    deleteDeviceWorkspace,
    getDeviceHomeDirectory,
    getProjectWorkspaceRoot,
    listDeviceDirectories,
    createDeviceDirectory,
    startNewChat,
    services,
    openRuntimeTask,
    workspaceTabId,
    loadRuntimeTranscriptForPane,
    sendRuntimePaneMessage,
    refreshWorkLists,
  } = useWorkbenchPaneContext()
  const deviceApi = services?.deviceApi
  const { t } = useTranslation('common')
  const { t: tChat } = useTranslation('chat')
  const currentProject = pane.currentProject
  const runtimeWork = state.runtimeWork
  const lifecycleStore = useRuntimeTaskLifecycleStore()
  // A handoff event can reach a pinned or split pane before its task list refreshes.
  const runtimeTaskSummary = readDesktopPaneRuntimeTaskSummary(
    lifecycleStore,
    runtimeWork,
    pane.currentRuntimeTask
  )
  const currentRuntimeTask = useMemo(
    () =>
      pane.currentRuntimeTask && runtimeTaskSummary && (runtimeTaskSummary.handoffCount ?? 0) > 0
        ? reconcileRuntimeTaskAddress(pane.currentRuntimeTask, runtimeTaskSummary)
        : pane.currentRuntimeTask,
    [pane.currentRuntimeTask, runtimeTaskSummary]
  )
  const currentRuntimeProjectWork = currentProject
    ? (findRuntimeWorkProject(runtimeWork, currentProject.id) ?? undefined)
    : undefined
  const currentRuntimeProject = currentRuntimeProjectWork?.project
  const defaultProjectSpace = currentRuntimeProject?.defaultProjectSpace ?? null
  const paneKey = getWorkbenchPaneKey(pane)
  const initialBlankWorkspaceState =
    currentRuntimeTask && initialWorkspaceState?.transferredFromBlank ? initialWorkspaceState : null
  const currentProjectId = currentProject?.id ?? null
  const projectWork = useWorkbenchProjectWorkControls({
    pane,
    enableShellProjectActions: true,
    standaloneTaskScope: state.standaloneWorkspacePath
      ? 'workspace'
      : state.initialWorkLoadSettled
        ? 'standalone'
        : 'loading',
  })
  const paneProjectWorkspace =
    !currentRuntimeTask && currentProject
      ? findProjectDeviceWorkspace(
          runtimeWork,
          currentProject.id,
          projectWork.selectedDeviceWorkspaceId
        )
      : null
  const paneTargetDeviceId =
    currentRuntimeTask?.deviceId ??
    (paneProjectWorkspace ? workspaceTargetDeviceId(paneProjectWorkspace) : null) ??
    getActiveWorkbenchDeviceId({
      currentProject,
      standaloneDeviceId: projectWork.currentStandaloneDeviceId,
    })
  const paneModelDeviceId = resolveRemoteModelDeviceId(state.devices, paneTargetDeviceId)
  const usesWorkbenchModelCatalog = paneModelDeviceId === (projectChat.activeModelDeviceId ?? null)
  const usesSplitPaneModelCatalog = !usesWorkbenchModelCatalog && paneVisible && workbenchVisible
  const splitPaneModels = useWorkbenchModels({
    api: services.modelApi,
    locked: false,
    enabled: usesSplitPaneModelCatalog,
    deviceId: paneModelDeviceId,
    scopeKey: paneKey,
    persistSelection: false,
  })
  const resolvePaneTask = useCallback(
    (address: typeof currentRuntimeTask extends infer T ? NonNullable<T> : never) =>
      readDesktopPaneRuntimeTaskSummary(lifecycleStore, runtimeWork, address),
    [lifecycleStore, runtimeWork]
  )
  const splitPaneRuntimeTaskModels = useRuntimeTaskModelSelection({
    devices: state.devices,
    readCatalog: services.standInApi?.catalog,
    userId: state.user?.id ?? 0,
    resolveTask: resolvePaneTask,
    modelStore: splitPaneModels,
  })
  const splitPaneBlankModels = useBlankPaneModelSelection({
    userId: state.user?.id ?? 0,
    currentUser: state.user,
    runtimeWork: usesSplitPaneModelCatalog ? runtimeWork : null,
    isBootstrapping: state.isBootstrapping,
    activeBlankModelSelectionScopeKey: null,
    modelStore: splitPaneModels,
  })
  const {
    models: splitModels,
    selectedModel: splitSelectedModel,
    selectedModelOptions: splitSelectedModelOptions,
    isSelectionReady: splitIsSelectionReady,
    selectedModelAvailable: splitSelectedModelAvailable,
    isCatalogReady: splitIsCatalogReady,
    isConfiguredModelUnavailable: splitIsConfiguredModelUnavailable,
    providerInstances: splitProviderInstances,
    deviceCatalogLoading: splitDeviceCatalogLoading,
    deviceCatalogError: splitDeviceCatalogError,
    refreshModels: splitRefreshModels,
    setSelectedModel: splitSetSelectedModel,
    setSelectedModelAndOptions: splitSetSelectedModelAndOptions,
    setSelectedModelOption: splitSetSelectedModelOption,
    getSelectedModel: splitGetSelectedModel,
    getSelectedModelOptions: splitGetSelectedModelOptions,
  } = splitPaneModels
  const {
    resolveRuntimeTaskModelSelection: splitResolveRuntimeTaskModelSelection,
    setRuntimeTaskSelectedModel: splitSetRuntimeTaskSelectedModel,
    setRuntimeTaskSelectedModelAndOptions: splitSetRuntimeTaskSelectedModelAndOptions,
    setRuntimeTaskSelectedModelOption: splitSetRuntimeTaskSelectedModelOption,
  } = splitPaneRuntimeTaskModels
  const {
    resolveBlankPaneModelSelection: splitResolveBlankPaneModelSelection,
    setBlankPaneSelectedModel: splitSetBlankPaneSelectedModel,
    setBlankPaneSelectedModelAndOptions: splitSetBlankPaneSelectedModelAndOptions,
    setBlankPaneSelectedModelOption: splitSetBlankPaneSelectedModelOption,
  } = splitPaneBlankModels
  const paneProjectChat = useMemo(() => {
    if (!usesSplitPaneModelCatalog) return projectChat
    return {
      ...projectChat,
      models: splitModels,
      selectedModel: splitSelectedModel,
      selectedModelOptions: splitSelectedModelOptions,
      isModelSelectionReady: splitIsSelectionReady && splitSelectedModelAvailable,
      isModelCatalogReady: splitIsCatalogReady,
      isConfiguredModelUnavailable: splitIsConfiguredModelUnavailable,
      modelProviderInstances: splitProviderInstances,
      modelDeviceCatalogLoading: splitDeviceCatalogLoading,
      modelDeviceCatalogError: splitDeviceCatalogError,
      activeModelDeviceId: paneModelDeviceId,
      refreshModels: splitRefreshModels,
      onModelSelectorOpenChange(open: boolean) {
        if (open) splitRefreshModels()
      },
      setSelectedModel: splitSetSelectedModel,
      setSelectedModelAndOptions: splitSetSelectedModelAndOptions,
      setSelectedModelOption: splitSetSelectedModelOption,
      getSelectedModel: splitGetSelectedModel,
      getSelectedModelOptions: splitGetSelectedModelOptions,
      resolveRuntimeTaskModelSelection: splitResolveRuntimeTaskModelSelection,
      setRuntimeTaskSelectedModel: (
        address: NonNullable<typeof currentRuntimeTask>,
        model: (typeof splitModels)[number] | null
      ) => {
        splitSetRuntimeTaskSelectedModel(address, model)
        projectChat.setRuntimeTaskSelectedModel(address, model)
      },
      setRuntimeTaskSelectedModelAndOptions: (
        address: NonNullable<typeof currentRuntimeTask>,
        model: (typeof splitModels)[number] | null,
        options: typeof splitSelectedModelOptions,
        origin?: 'handoff'
      ) => {
        splitSetRuntimeTaskSelectedModelAndOptions(address, model, options, origin)
        projectChat.setRuntimeTaskSelectedModelAndOptions(address, model, options, origin)
      },
      setRuntimeTaskSelectedModelOption: (
        address: NonNullable<typeof currentRuntimeTask>,
        optionId: string,
        value: string
      ) => {
        splitSetRuntimeTaskSelectedModelOption(address, optionId, value)
        projectChat.setRuntimeTaskSelectedModelOption(address, optionId, value)
      },
      resolveBlankPaneModelSelection: splitResolveBlankPaneModelSelection,
      setBlankPaneSelectedModel: (
        scopeKey: string,
        model: (typeof splitModels)[number] | null,
        projectId?: number | null
      ) => {
        splitSetBlankPaneSelectedModel(scopeKey, model, projectId)
        projectChat.setBlankPaneSelectedModel?.(scopeKey, model, projectId)
      },
      setBlankPaneSelectedModelAndOptions: (
        scopeKey: string,
        model: (typeof splitModels)[number],
        options: typeof splitSelectedModelOptions,
        projectId?: number | null
      ) => {
        splitSetBlankPaneSelectedModelAndOptions(scopeKey, model, options, projectId)
        projectChat.setBlankPaneSelectedModelAndOptions?.(scopeKey, model, options, projectId)
      },
      setBlankPaneSelectedModelOption: (
        scopeKey: string,
        optionId: string,
        value: string,
        projectId?: number | null
      ) => {
        splitSetBlankPaneSelectedModelOption(scopeKey, optionId, value, projectId)
        projectChat.setBlankPaneSelectedModelOption?.(scopeKey, optionId, value, projectId)
      },
    }
  }, [
    paneModelDeviceId,
    projectChat,
    splitDeviceCatalogError,
    splitDeviceCatalogLoading,
    splitGetSelectedModel,
    splitGetSelectedModelOptions,
    splitIsCatalogReady,
    splitIsConfiguredModelUnavailable,
    splitIsSelectionReady,
    splitModels,
    splitProviderInstances,
    splitRefreshModels,
    splitResolveBlankPaneModelSelection,
    splitResolveRuntimeTaskModelSelection,
    splitSelectedModel,
    splitSelectedModelAvailable,
    splitSelectedModelOptions,
    splitSetBlankPaneSelectedModel,
    splitSetBlankPaneSelectedModelAndOptions,
    splitSetBlankPaneSelectedModelOption,
    splitSetRuntimeTaskSelectedModel,
    splitSetRuntimeTaskSelectedModelAndOptions,
    splitSetRuntimeTaskSelectedModelOption,
    splitSetSelectedModel,
    splitSetSelectedModelAndOptions,
    splitSetSelectedModelOption,
    usesSplitPaneModelCatalog,
  ])
  const paneSession = useWorkbenchPaneSession({
    currentRuntimeTask,
    scopeKey: paneKey,
    projectId: currentProjectId,
    separateTranscript: true,
    presentationActive: paneVisible && workbenchVisible,
    debugSnapshotEnabled: paneActive && paneVisible && workbenchVisible,
    projectChatOverride: usesSplitPaneModelCatalog ? paneProjectChat : undefined,
  })
  const startupSurfaceReady =
    state.initialWorkLoadSettled && paneActive && paneVisible && workbenchVisible
  const startupSurfaceSource = state.runtimeWork !== null ? 'task-list' : 'task-list-error'
  const refinePluginTrialPrompt = usePluginTrialPromptRefinement({
    source: currentRuntimeTask,
    project: currentProject,
  })
  const sendPaneInput = paneSession.send
  const getPaneInput = paneSession.getInput
  const replacePaneInput = paneSession.replaceInput
  const getDraftEditVersion = paneSession.getDraftEditVersion
  const taskPermissions = useRuntimeTaskPermissions(
    currentRuntimeTask,
    runtimeTaskSummary,
    state.user?.id,
    services?.standInApi,
    refreshWorkLists,
    paneActive && paneVisible && workbenchVisible
  )
  const paneModelChat = useMemo<ProjectChatControls>(() => {
    if (!currentRuntimeTask) {
      if (
        paneProjectChat.resolveBlankPaneModelSelection &&
        paneProjectChat.setBlankPaneSelectedModel &&
        paneProjectChat.setBlankPaneSelectedModelAndOptions &&
        paneProjectChat.setBlankPaneSelectedModelOption
      ) {
        const selection = paneProjectChat.resolveBlankPaneModelSelection(
          paneSession.scopeKey,
          currentProjectId
        )
        return {
          ...paneProjectChat,
          ...blankPaneModelControlOverrides(
            {
              resolveBlankPaneModelSelection: paneProjectChat.resolveBlankPaneModelSelection,
              setBlankPaneSelectedModel: paneProjectChat.setBlankPaneSelectedModel,
              setBlankPaneSelectedModelAndOptions:
                paneProjectChat.setBlankPaneSelectedModelAndOptions,
              setBlankPaneSelectedModelOption: paneProjectChat.setBlankPaneSelectedModelOption,
            },
            paneSession.scopeKey,
            currentProjectId,
            selection
          ),
          hasConversationContext: false,
          contextUsage: undefined,
          isOptionsLocked: false,
        }
      }
      if (
        !paneProjectChat.activeModel &&
        !paneProjectChat.supportsModelProviderSwitch &&
        !paneProjectChat.hasConversationContext &&
        paneProjectChat.contextUsage === undefined &&
        !paneProjectChat.isOptionsLocked
      ) {
        return paneProjectChat
      }
      return {
        ...paneProjectChat,
        activeModel: null,
        supportsModelProviderSwitch: false,
        hasConversationContext: false,
        contextUsage: undefined,
        isOptionsLocked: false,
      }
    }
    const selection = paneProjectChat.resolveRuntimeTaskModelSelection(
      currentRuntimeTask,
      runtimeTaskSummary
    )
    return {
      ...paneProjectChat,
      hasConversationContext: true,
      ...runtimeTaskModelControlOverrides(
        paneProjectChat,
        currentRuntimeTask,
        selection,
        runtimeTaskSummary?.runtime
      ),
      continueInNewConversation(model, options, source) {
        const reference = createConversationMentionReference(
          runtimeTaskSummary?.title ?? currentRuntimeTask.taskId,
          currentRuntimeTask
        )
        const workspacePath = runtimeTaskSummary?.workspacePath ?? currentRuntimeTask.workspacePath
        startNewChat({
          initialInput: `${reference} ${source?.draft ?? ''}`,
          ...(workspacePath
            ? { workspace: { deviceId: currentRuntimeTask.deviceId, path: workspacePath } }
            : { localDeviceId: currentRuntimeTask.deviceId }),
          modelSelection: { model, options: options ?? {} },
        })
      },
      ...taskPermissions,
    }
  }, [
    currentProjectId,
    currentRuntimeTask,
    paneProjectChat,
    paneSession.scopeKey,
    runtimeTaskSummary,
    startNewChat,
    taskPermissions,
  ])
  const currentProjectSpaceRuntimeTask = currentRuntimeTask
  const runtimeTaskTitle = truncateRuntimeTaskTitle(runtimeTaskSummary?.title)
  const runtimeTaskDescription =
    paneSession.messages.find(message => message.role === 'user')?.content ?? ''
  const workbenchTitle = activeLocalHarnessSession?.title ?? runtimeTaskTitle
  const {
    activeDeliveryItem,
    associateRuntimeTaskWithExistingItem,
    associateRuntimeTaskWithNewItem,
    boundCloudItem,
    boundCloudProject,
    boundRuntimeTaskAddress,
    boundProjectSpaceApi,
    clearCloudActionNotice,
    clearPendingProjectContext,
    closeTaskBoardAssociation,
    clearTodoBindingError,
    closeDeliveryDialog,
    cloudActionNotice,
    cloudProjects,
    cloudProjectMentionCandidates,
    defaultProject,
    deliveryDialogOpen,
    finishDelivery,
    handleSelectCloudProject,
    openBoundProjectSpaceTask,
    openIssueExecutionSource,
    openDelivery,
    pendingCloudProject,
    hasExplicitPendingProject,
    prepareSubmission,
    removeCloudProjectContext,
    projectSpaceContextRetryAction,
    taskBoardAssociation,
    todoBindingError,
    cloudMentionSource,
  } = useWorkbenchCloudProjectContext({
    active: ownsConversation && paneActive && workbenchVisible,
    currentRuntimeTask: currentProjectSpaceRuntimeTask,
    runtimeTaskCreationPending: paneSession.status.isCreatingTask,
    devices: state.devices,
    currentProjectId: currentProject?.id,
    defaultProjectSpace,
    paneKey,
    runtimeTaskDescription,
    runtimeTaskTitle,
    services,
    userId: state.user?.id,
  })
  const runtimeApi = services.runtimeWorkApi
  const taskApi = services.standInApi
  // Switch the observation with its owner without rendering the entire pane first
  // against the previous task's subscription.
  const contextOwner = useMemo(
    () => ({
      runtimeApi,
      taskApi,
      userId: state.user?.id,
      paneKey,
      source: createDesktopPaneContextSource(lifecycleStore),
    }),
    [lifecycleStore, runtimeApi, taskApi, state.user?.id, paneKey]
  )
  const contextView = useMemo(
    () =>
      contextOwner.source.observe({
        active: paneActive && paneVisible && workbenchVisible,
        current: currentRuntimeTask,
        resolved: boundRuntimeTaskAddress,
        runtimeWork,
        subscribeTaskSummary: paneSession.subscribeTaskSummary,
        openTask: openRuntimeTask,
      }),
    [
      contextOwner,
      paneActive,
      paneVisible,
      workbenchVisible,
      currentRuntimeTask,
      boundRuntimeTaskAddress,
      runtimeWork,
      paneSession.subscribeTaskSummary,
      openRuntimeTask,
    ]
  )
  const contextSnapshot = useSyncExternalStore(
    contextView.subscribe,
    contextView.getSnapshot,
    contextView.getSnapshot
  )
  // Keep address consumers stable across progress, title and timestamp updates.
  const summary = contextSnapshot.runtimeTaskSummary
  const runtime = summary?.runtime
  const workspacePath = summary?.workspacePath || currentRuntimeTask?.workspacePath
  const runtimeHandle = summary?.runtimeHandle ?? currentRuntimeTask?.runtimeHandle
  const threadId =
    runtime !== currentRuntimeTask?.runtime ||
    summary?.threadId === null ||
    (summary?.handoffCount ?? 0) > 0
      ? (summary?.threadId ?? undefined)
      : (summary?.threadId ?? currentRuntimeTask?.threadId)
  const hasSummary = Boolean(summary)
  const currentRuntimeConversationSource = useMemo(
    () =>
      currentRuntimeTask && hasSummary
        ? { ...currentRuntimeTask, runtime, workspacePath, threadId, runtimeHandle }
        : (currentRuntimeTask ?? null),
    [currentRuntimeTask, hasSummary, runtime, workspacePath, threadId, runtimeHandle]
  )
  const workItemContextAvailable = Boolean(
    currentProjectSpaceRuntimeTask && boundCloudProject && boundCloudItem && boundProjectSpaceApi
  )
  const issueExecutionReadOnly = Boolean(currentProjectSpaceRuntimeTask?.issueExecution)
  const mcpAppConversationServices = useMemo(
    () =>
      createMcpAppConversationServices({
        address: currentRuntimeTask,
        api: services?.runtimeWorkApi,
        readOnly: issueExecutionReadOnly,
        sendMessage: sendRuntimePaneMessage,
      }),
    [currentRuntimeTask, services?.runtimeWorkApi, issueExecutionReadOnly, sendRuntimePaneMessage]
  )
  const supervisor = runtimeTaskSummary?.supervisor ?? null
  const defaultEmbeddedBrowserLabel = getWorkbenchPaneBrowserLabel(pane)
  const currentRuntimeTaskSupportsSupervisor = supportsRuntimeCapability(
    runtimeTaskSummary?.runtime,
    'supportsSupervisor'
  )
  const runtimeWorkApi = services?.runtimeWorkApi
  const paneEnvironment = useWorkbenchPaneEnvironment({
    pane,
    projectWork,
    presentationActive: paneVisible && workbenchVisible && presentation !== 'focused',
    environmentRefreshActive: Boolean(currentRuntimeTask && paneSession.status.isBusy),
  })
  const {
    workspaceProject,
    workspaceTarget,
    workspaceTargetError,
    environmentInfo,
    conversationSummaryIsGitRepository,
    projectWork: paneProjectWork,
    refreshEnvironmentInfo,
    retryEnvironmentInfo,
    commitEnvironmentChanges,
    commitAndPushEnvironmentChanges,
    pushEnvironmentChanges,
    loadEnvironmentDiff,
    listEnvironmentBranches,
    checkoutEnvironmentBranch,
    createEnvironmentBranch,
  } = paneEnvironment
  const paneDiagnostics: ActivePaneDiagnostics = {
    hasActiveTask: Boolean(currentRuntimeTask),
    deviceId:
      currentRuntimeTask?.deviceId ?? workspaceTarget?.deviceId ?? environmentInfo.deviceId ?? null,
    taskId: currentRuntimeTask?.taskId ?? null,
    conversationReference: currentRuntimeConversationSource
      ? createConversationMentionReference(
          runtimeTaskSummary?.title ?? workbenchTitle ?? currentRuntimeConversationSource.taskId,
          currentRuntimeConversationSource
        )
      : undefined,
    getTaskContext: async () => {
      if (!currentRuntimeTask) {
        return {
          task: { state: 'new-conversation' },
          modelSelection: projectChat.getModelSelectionDiagnostics?.(),
          runtime: {
            status: paneSession.status,
            goal: paneSession.goal,
          },
        }
      }
      // The dialog owns this task independently of pane hydration and selection.
      const transcript = await loadRuntimeTranscriptForPane(currentRuntimeTask, {
        includeFullContent: true,
        refresh: true,
        isolated: true,
      })
      if (transcript.fullContent !== true) {
        throw new Error('The complete task transcript is unavailable')
      }
      const { messages } = transcript
      return {
        modelSelection: projectChat.getModelSelectionDiagnostics?.(),
        task: {
          taskId: currentRuntimeTask.taskId ?? null,
          deviceId: currentRuntimeTask.deviceId ?? null,
          threadId: currentRuntimeTask.threadId ?? null,
          workspacePath: currentRuntimeTask.workspacePath ?? null,
          title: runtimeTaskTitle ?? messages.find(message => message.role === 'user')?.content,
          status: runtimeTaskSummary?.status ?? null,
        },
        conversation: {
          messages,
          queuedMessages: paneSession.queuedMessages,
          guidanceMessages: paneSession.guidanceMessages,
          turnNavigation: paneSession.turnNavigation,
        },
        runtime: {
          status: paneSession.status,
          goal: paneSession.goal,
          taskPlan: paneSession.taskPlan,
          subagentStatuses: paneSession.subagentStatuses,
        },
      }
    },
  }
  useActivePaneDiagnostics(workbenchVisible && paneActive, paneDiagnostics)
  const isBootstrapping = state.isBootstrapping
  const devices = state.devices
  return {
    ownsConversation,
    paneActive,
    showComposerProjectMenuAction,
    alwaysShowComposerToolbar,
    paneVisible,
    paneId,
    paneHeaderActionsPortalId,
    splitMode,
    environmentInfoPinned,
    environmentInfoOverlayOpen,
    experimentalFeaturesEnabled,
    appPreferences,
    background,
    state,
    workspaceFileApi,
    upgradingDevices,
    projectChat,
    upgradeDevice,
    loadTurnFileChangesDiff,
    revertTurnFileChanges,
    forkCurrentRuntimeTask,
    prepareDeviceWorkspace,
    deleteDeviceWorkspace,
    getDeviceHomeDirectory,
    getProjectWorkspaceRoot,
    listDeviceDirectories,
    createDeviceDirectory,
    startNewChat,
    services,
    openRuntimeTask,
    workspaceTabId,
    loadRuntimeTranscriptForPane,
    deviceApi,
    t,
    tChat,
    currentRuntimeTask: currentRuntimeTask ?? null,
    currentProject,
    paneProjectWorkspace,
    paneModelChat,
    paneProjectChat,
    paneTargetDeviceId,
    paneModelDeviceId,
    currentRuntimeProjectWork,
    defaultProjectSpace,
    paneKey,
    initialBlankWorkspaceState,
    paneSession,
    startupSurfaceReady,
    startupSurfaceSource,
    refinePluginTrialPrompt,
    sendPaneInput,
    getPaneInput,
    replacePaneInput,
    getDraftEditVersion,
    runtimeWork,
    runtimeTaskSummary: contextSnapshot.runtimeTaskSummary,
    connectionEventSubscriptions: contextSnapshot.connectionEventSubscriptions,
    currentRuntimeConversationSource,
    currentProjectSpaceRuntimeTask,
    runtimeTaskTitle,
    workbenchTitle,
    activeDeliveryItem,
    associateRuntimeTaskWithExistingItem,
    associateRuntimeTaskWithNewItem,
    boundCloudItem,
    boundCloudProject,
    boundProjectSpaceApi,
    clearCloudActionNotice,
    clearPendingProjectContext,
    closeTaskBoardAssociation,
    clearTodoBindingError,
    closeDeliveryDialog,
    cloudActionNotice,
    cloudProjects,
    cloudProjectMentionCandidates,
    defaultProject,
    deliveryDialogOpen,
    finishDelivery,
    handleSelectCloudProject,
    openBoundProjectSpaceTask,
    openIssueExecutionSource,
    openDelivery,
    pendingCloudProject,
    hasExplicitPendingProject,
    prepareSubmission,
    removeCloudProjectContext,
    projectSpaceContextRetryAction,
    taskBoardAssociation,
    todoBindingError,
    cloudMentionSource,
    workItemContextAvailable,
    issueExecutionReadOnly,
    mcpAppConversationServices,
    supervisor,
    defaultEmbeddedBrowserLabel,
    currentRuntimeTaskSupportsSupervisor,
    runtimeWorkApi,
    workspaceProject,
    workspaceTarget,
    workspaceTargetError,
    environmentInfo,
    conversationSummaryIsGitRepository,
    paneProjectWork,
    projectWork,
    refreshEnvironmentInfo,
    retryEnvironmentInfo,
    commitEnvironmentChanges,
    commitAndPushEnvironmentChanges,
    pushEnvironmentChanges,
    loadEnvironmentDiff,
    listEnvironmentBranches,
    checkoutEnvironmentBranch,
    createEnvironmentBranch,
    isBootstrapping,
    devices,
    runtimeTaskWorkspacePath: resolveRuntimeTaskWorkspacePath(runtimeWork, currentRuntimeTask),
  }
}
