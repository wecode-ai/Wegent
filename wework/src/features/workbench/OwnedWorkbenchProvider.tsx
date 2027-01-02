import { useStableEvent } from './useStableEvent'
import { discoverMissingLocalQuotas } from '@/api/local/localQuotaAvailability'
import { useProgramAccount } from '@/features/todo/programAccount'
import { recoverPrograms } from '@/features/todo/programRecovery'
import { useHarnessAppLaunchInput } from '@/features/harness-apps/useHarnessAppLaunchInput'
import { NotificationTaskRegistryContext } from '@/features/notifications/NotificationTaskSourceContext'
import { WorkbenchContextProviders } from './WorkbenchContextProviders'
import { ActiveTaskNavigationContext } from './workbenchContexts'
import {
  useWorkbenchServiceGraph,
  useWorkbenchPluginApis,
  useWorkbenchPaneState,
} from './useWorkbenchServiceGraph'
import { createWorkbenchRuntimeOperations } from './workbenchRuntimeOperations'
import {
  createWorkbenchPaneActions,
  useWorkbenchContextValue,
  useWorkbenchPaneValue,
  useWorkbenchProjectChatValue,
} from './useWorkbenchContextProjection'
import { createWorkbenchSessionState } from './workbenchSessionState'
import { createWorkbenchSession } from './workbenchSession'
import {
  createWorkbenchProjectOperations,
  type WorkbenchSessionOperations,
} from './workbenchSessionOperations'
import { WorkspaceTabsSessionContext } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import {
  RUNTIME_COMMAND_APPROVAL_OPTION,
  type RuntimeCommandApprovalMode,
} from '@wegent/chat-core/runtime-permission'
import { createPersonalHomeTaskDraftStore } from '../todo/personalHomeTaskDrafts'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { resolveRuntimeProviderExtension } from '@/providers'
import { pluginMarketplaceCacheKey } from '@/features/plugins/pluginMarketplaceCache'
import {
  LOCAL_PLUGIN_SKILLS_CHANGED_EVENT,
  PLUGIN_TRIAL_QUEUED_EVENT,
} from '@/features/plugins/pluginTrial'
import { useOptionalWorkspaceTabActivity } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { useTranslation } from '@/hooks/useTranslation'
import { runtimeContextUsageMetrics } from '@/lib/runtime-context-usage'
import { runtimeProjectUiId } from '@/lib/runtime-project'
import { isDeviceRuntimeProject } from '@/lib/runtime-project-state'
import { getActiveWorkbenchDeviceId, resolveRemoteModelDeviceId } from '@/lib/workbench-device'
import { workspaceTargetDeviceId } from '@/lib/workspace-target'
import { WORKBENCH_NEW_CHAT_REQUEST_EVENT } from '@/lib/workbenchComposerFocus'
import { normalizeAiModelId } from '@/telemetry/modelCatalog'
import type { LocalDeviceApp, PluginPathComponent, RuntimeTaskAddress, User } from '@/types/api'
import {
  useCallback,
  useContext,
  useImperativeHandle,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  getProjectWorkPreferenceKey,
  resolveProjectWorkPreferenceScope,
} from './projectWorkPreferences'
import { findModelForSelection, modelSelectionFromRuntimeHandle } from './runtimeContextUsage'
import { defaultNewChatModelSelection, restoreSessionModelSelection } from './runtimeModelSelection'
import { RuntimeTaskLifecycleStore, useRuntimeTaskSummaryResolver } from './runtimeTaskLifecycle'
import { useBlankPaneModelSelection } from './useBlankPaneModelSelection'
import { useRuntimeTaskModelSelection } from './useRuntimeTaskModelSelection'
import { useWorkbenchAttachments } from './useWorkbenchAttachments'
import {
  useApplyQueuedPluginTrial,
  useApplyQueuedPluginTrialToFreshChat,
  useConsumeQueuedPluginTrial,
  useDismissTrialGuideForScope,
  useSetComposerError,
  useSetComposerErrorForScope,
  useSetDraftInput,
  useSetDraftInputForScope,
  useShowTrialGuide,
} from './useWorkbenchComposerCallbacks'
import {
  useResolveModelForAddress,
  useResolveRuntimeContextUsage,
} from './useWorkbenchContextCallbacks'
import { useWorkbenchDataRefresh } from './useWorkbenchDataRefresh'
import { useWorkbenchDeviceUpgrades } from './useWorkbenchDeviceUpgrades'
import {
  useHandleBlockedModelSelect,
  useHandleBlockedModelSelection,
  useHandleModelSelectorOpenChange,
  usePersistNewChatModelSelection,
  usePersistProjectWorkPreference,
  useRequestTaskComposerCatalogs,
  useSelectProjectExecutionMode,
  useSetProjectWorktreeBranch,
} from './useWorkbenchModelCallbacks'
import { useWorkbenchModels } from './useWorkbenchModels'
import { fixedProjectModelSelection } from './workbenchModelSelection'
import {
  useClearRemoteProjectSyncRemoval,
  useEnqueueRemoteProjectStateMutation,
  useGetRemoteProjectRegistrations,
  useInvalidateRemoteProjectSync,
  useMarkRuntimeTasksArchived,
  useOpenStandaloneWorkspace,
  useSelectProject,
  useSelectProjectWorkspace,
  useSelectStandaloneDevice,
  useStartNewChat,
} from './useWorkbenchNavigationCallbacks'
import { useListLocalApps } from './useWorkbenchPluginCallbacks'
import { useUpdateUserPreferences } from './useWorkbenchPreferenceCallbacks'
import { useWorkbenchProjectActions } from './useWorkbenchProjectActions'
import { useWorkbenchRuntimeMessaging } from './useWorkbenchRuntimeMessaging'
import { useWorkbenchRuntimeTasks } from './useWorkbenchRuntimeTasks'
import { useWorkbenchSkills } from './useWorkbenchSkills'
import {
  useGetImNotificationSettings,
  useListImPrivateSessions,
  useListLocalSkills,
  useSetWorkbenchError,
  useStartNewProjectChat,
  useStartNewSkillChat,
  useStartStandaloneChat,
  useSubscribeRuntimeTaskNotifications,
  useUnsubscribeRuntimeTaskNotifications,
  useUpdateGlobalImNotification,
} from './useWorkbenchTaskCallbacks'
import { useWorkspaceTabDraftInput } from './useWorkspaceTabDraftInput'
import type { WorkbenchPaneContextValue, WorkbenchProviderProps } from './workbenchContextTypes'
import {
  getModelSelectionScopeKey,
  getNewChatModelSelection,
  getProjectChatScopeKey,
} from './workbenchProviderHelpers'
import {
  findProjectDeviceWorkspace,
  findProjectMetadataDeviceWorkspace,
  isSameRuntimeTaskIdentity,
} from './workbenchRuntimeHelpers'

export type { WorkbenchServices } from './workbenchServices'

const EMPTY_PLUGIN_TRIAL_TEMPLATES: PluginPathComponent[] = []

export function OwnedWorkbenchProvider({
  children,
  user,
  services,
  lifecycleStore: providedLifecycleStore,
  onStartupReadyChange,
  harnessAppLaunch,
  appshotReceiver,
  workspaceTabId,
  composerAppsSourceActive = true,
  debugSnapshotEnabled = true,
  consumePluginTrials = true,
  loadTaskComposerCatalogs = true,
  publishDebugSnapshots = true,
  syncCoreDshModels = false,
  taskRouteActive = false,
  syncRemoteProjects = true,
  temporaryProjectSession = false,
  syncRuntimeTaskLifecycle = true,
  syncStreams = true,
  devicesOnly = false,
  workbenchIdentity,
  ownershipKey,
}: WorkbenchProviderProps & { workbenchIdentity: User; ownershipKey: string }) {
  const { t } = useTranslation('common')
  const cloudConnection = useOptionalCloudConnection()
  const isWorkspaceTabActive = useOptionalWorkspaceTabActivity()
  // Preferences can change while a turn is running. Runtime transports only
  // need the account identity, so keep their service graph stable across those
  // updates and avoid an event-subscription gap during terminal delivery.
  const { resolvedServices, executorClient } = useWorkbenchServiceGraph(
    workbenchIdentity,
    cloudConnection,
    services
  )

  const sharedLifecycleStore = useMemo(
    () => providedLifecycleStore ?? new RuntimeTaskLifecycleStore(ownershipKey),
    [ownershipKey, providedLifecycleStore]
  )

  const tabsSession = useContext(WorkspaceTabsSessionContext)
  const notificationRegistry = useContext(NotificationTaskRegistryContext)
  const {
    storageScope,
    draftStore,
    goalDraftActiveByScope,
    setGoalDraftActiveForScope,
    moveGoalDraftToScope,
    initialStandaloneChatKey,
    persistStandaloneChatKey,
  } = useWorkspaceTabDraftInput(workspaceTabId, ownershipKey)
  const [stateSource] = useState(() =>
    createWorkbenchSessionState(workbenchIdentity, sharedLifecycleStore, syncRuntimeTaskLifecycle, {
      initialStandaloneChatKey,
      onStandaloneChatKeyChange: persistStandaloneChatKey,
    })
  )
  const session = useMemo(
    () => createWorkbenchSession(stateSource, ownershipKey, tabsSession, workspaceTabId),
    [stateSource, ownershipKey, tabsSession, workspaceTabId]
  )
  const canNavigateWorkspaceTab = session.canNavigate
  const {
    remoteProjectSyncSignatureRef,
    remoteProjectSyncRevisionRef,
    removedRemoteProjectsRef,
    remoteProjectMutationQueueRef,
    projectWorkPreferenceMutationQueueRef,
    modelSelectionMutationQueueRef,
    projectSelectionStartedRef,
    localAppsInflightRef,
    localAppsLoadGenerationRef,
    localAppsRequestedRef,
    activeProjectWorkPreferenceKeyRef,
    latestUserPreferencesRef,
    sidebarDevicesRef,
    projectPluginNamesRef,
  } = stateSource.resources
  const { lifecycleStore, setProjectExecutionMode, setProjectWorktreeBranchState } = stateSource
  const programAccount = useProgramAccount()
  const notifyReady = useCallback(
    (ready: boolean) => {
      onStartupReadyChange?.(ready)
      if (ready && onStartupReadyChange && !loadTaskComposerCatalogs) discoverMissingLocalQuotas()
      if (ready && programAccount)
        recoverPrograms(cloudConnection, workbenchIdentity, resolvedServices, programAccount)
    },
    [
      cloudConnection,
      loadTaskComposerCatalogs,
      onStartupReadyChange,
      programAccount,
      resolvedServices,
      workbenchIdentity,
    ]
  )
  const observation = session.observe({
    get dataRefresh() {
      return dataRefresh
    },
    services: resolvedServices,
    cloudConnected: cloudConnection.isConnected,
    notificationRegistry,
    appshotReceiver,
    get addAppshotAttachment() {
      return attachmentSelection.addExistingAttachment
    },
    taskRouteActive,
    get harnessAppLaunch() {
      return harnessAppLaunchInput
    },
    t,
    executorClient,
    isWorkspaceTabActive,
    temporaryProjectSession,
    syncRuntimeTaskLifecycle,
    syncStreams,
    syncRemoteProjects,
    consumePluginTrials,
    composerAppsSourceActive,
    onStartupReadyChange: notifyReady,
    marketplaceCacheKey: pluginMarketplaceCacheKey(
      cloudConnection.apiBaseUrl,
      cloudConnection.token
    ),
    get operations() {
      return operationTargets
    },
    get coreDshModels() {
      return syncCoreDshModels ? conversationModels : null
    },
    get debugSnapshot() {
      return debugSnapshot
    },
    get telemetry() {
      return { resolveModel: resolveModelForAddress, knownModelIds }
    },
    get updateLocalRuntimeTaskTitle() {
      return updateLocalRuntimeTaskTitle
    },
    get updateLocalRuntimeTaskSupervisor() {
      return updateLocalRuntimeTaskSupervisor
    },
    get getRemoteProjectRegistrations() {
      return getRemoteProjectRegistrations
    },
    get getRemoteHostRetention() {
      return getRemoteHostRetention
    },
    get getRemoteAccountScope() {
      return getRemoteAccountScope
    },
    get enqueueRemoteProjectStateMutation() {
      return enqueueRemoteProjectStateMutation
    },
    get listLocalApps() {
      return listLocalApps
    },
  })
  // Child leases follow the session. The provider subscription commits each new observation.
  const retainOwner = useStableEvent(observation.retain, session)
  const {
    state,
    currentContextUsage,
    projectExecutionMode,
    projectWorktreeBranch,
    projectSelectionSettled,
  } = useSyncExternalStore(
    observation.subscribe,
    stateSource.getRenderSnapshot,
    stateSource.getRenderSnapshot
  )
  const dispatch = stateSource.dispatch
  useDOMEvent('window', PLUGIN_TRIAL_QUEUED_EVENT, session.consumeQueuedPluginTrial, {
    enabled: consumePluginTrials,
  })
  useDOMEvent('window', WORKBENCH_NEW_CHAT_REQUEST_EVENT, session.startRequestedChat)
  useDOMEvent('window', LOCAL_PLUGIN_SKILLS_CHANGED_EVENT, session.invalidatePluginApps)
  const resolveRuntimeTaskSummary = useRuntimeTaskSummaryResolver(
    state.runtimeWork,
    sharedLifecycleStore
  )
  // The cloud connection context falls back to a synthetic "backend" user when
  // no real cloud provider is mounted; never let that placeholder override the
  // authenticated user. With a real connection, the cloud identity is the one
  // used for cloud API calls, so it must drive workbench ownership checks.

  const { localPluginApi, cloudPluginApi } = useWorkbenchPluginApis(cloudConnection)

  const isOptionsLocked = Boolean(state.currentRuntimeTask)

  const currentUser = state.user ?? user
  const activeProject = state.currentProject
  const selectedProjectPreferenceWorkspace = useMemo(
    () =>
      findProjectMetadataDeviceWorkspace(
        state.runtimeWork,
        state.currentProject?.id,
        state.selectedDeviceWorkspaceId
      ),
    [state.currentProject?.id, state.runtimeWork, state.selectedDeviceWorkspaceId]
  )
  const projectWorkPreferenceScope = useMemo(
    () =>
      resolveProjectWorkPreferenceScope(state.currentProject, selectedProjectPreferenceWorkspace),
    [selectedProjectPreferenceWorkspace, state.currentProject]
  )
  const projectWorkPreferenceKey = getProjectWorkPreferenceKey(projectWorkPreferenceScope)

  const updateUserPreferences = useUpdateUserPreferences({
    resolvedServices,
    latestUserPreferencesRef,
    dispatch,
  })
  const projectChatScopeKey = getProjectChatScopeKey({
    currentRuntimeTask: state.currentRuntimeTask,
    standaloneChatKey: state.standaloneChatKey,
  })
  const modelSelectionScopeKey = getModelSelectionScopeKey({
    userId: currentUser.id,
    currentProjectId: state.currentProject?.id ?? null,
    currentRuntimeTask: state.currentRuntimeTask,
    standaloneChatKey: state.standaloneChatKey,
  })
  const [personalHomeTaskDraftStore] = useState(createPersonalHomeTaskDraftStore)
  const [composerErrorByScope, setComposerErrorByScope] = useState<Record<string, string>>({})
  const [trialTemplatesByScope, setTrialTemplatesByScope] = useState<
    Record<string, PluginPathComponent[]>
  >({})
  const [trialPluginNameByScope, setTrialPluginNameByScope] = useState<Record<string, string>>({})
  const [trialPluginAppByScope, setTrialPluginAppByScope] = useState<
    Record<string, LocalDeviceApp>
  >({})
  const composerError = composerErrorByScope[projectChatScopeKey] ?? null
  const trialTemplates = trialTemplatesByScope[projectChatScopeKey] ?? EMPTY_PLUGIN_TRIAL_TEMPLATES
  const trialPluginName = trialPluginNameByScope[projectChatScopeKey] ?? ''
  const trialPluginApp = trialPluginAppByScope[projectChatScopeKey]
  const showTrialGuide = useShowTrialGuide({
    setTrialPluginNameByScope,
    projectChatScopeKey,
    setTrialTemplatesByScope,
    setTrialPluginAppByScope,
  })
  const setDraftInputForScope = useSetDraftInputForScope({
    writeDraftInputForScope: draftStore.write,
    setTrialTemplatesByScope,
    setTrialPluginNameByScope,
    setTrialPluginAppByScope,
  })
  const replaceInputForScope = useSetDraftInputForScope({
    writeDraftInputForScope: draftStore.replace,
    setTrialTemplatesByScope,
    setTrialPluginNameByScope,
    setTrialPluginAppByScope,
  })
  const setDraftInput = useSetDraftInput({ setDraftInputForScope, projectChatScopeKey })
  const setComposerErrorForScope = useSetComposerErrorForScope({ setComposerErrorByScope })
  const setComposerError = useSetComposerError({ setComposerErrorForScope, projectChatScopeKey })
  const dismissTrialGuideForScope = useDismissTrialGuideForScope({
    storageScope,
    trialPluginName,
    projectChatScopeKey,
    setTrialTemplatesByScope,
    setTrialPluginNameByScope,
    setTrialPluginAppByScope,
  })
  const applyQueuedPluginTrial = useApplyQueuedPluginTrial({
    storageScope,
    setDraftInputForScope,
    setTrialPluginNameByScope,
    setTrialTemplatesByScope,
    setTrialPluginAppByScope,
  })
  const applyQueuedPluginTrialToFreshChat = useApplyQueuedPluginTrialToFreshChat({
    getSnapshot: stateSource.getSnapshot,
    draftStore,
    resumeTrials: session.consumeQueuedPluginTrial,
    ownershipKey,
    dispatch,
    user,
    applyQueuedPluginTrial,
  })
  const consumeQueuedPluginTrial = useConsumeQueuedPluginTrial({
    applyQueuedPluginTrialToFreshChat,
    getSnapshot: stateSource.getSnapshot,
    draftStore,
    resumeTrials: session.consumeQueuedPluginTrial,
    applyQueuedPluginTrial,
    dispatch,
    user,
  })

  const persistProjectWorkPreference = usePersistProjectWorkPreference({
    projectWorkPreferenceScope,
    projectWorkPreferenceKey,
    latestUserPreferencesRef,
    dispatch,
    resolvedServices,
    projectWorkPreferenceMutationQueueRef,
    activeProjectWorkPreferenceKeyRef,
  })

  const selectProjectExecutionMode = useSelectProjectExecutionMode({
    state,
    setProjectExecutionMode,
    persistProjectWorkPreference,
    projectWorktreeBranch,
    t,
  })

  const setProjectWorktreeBranch = useSetProjectWorktreeBranch({
    state,
    setProjectWorktreeBranchState,
    persistProjectWorkPreference,
    projectExecutionMode,
    t,
  })
  const projectModelSelection = useMemo(() => {
    if (state.currentRuntimeTask || !state.currentProject || !state.runtimeWork) return null
    const runtimeProject = state.runtimeWork.projects.find(
      item => runtimeProjectUiId(item.project) === state.currentProject?.id
    )?.project
    const selection = isDeviceRuntimeProject(runtimeProject)
      ? (runtimeProject?.aiSettings?.modelSelection ?? null)
      : null
    return selection ? fixedProjectModelSelection(selection) : null
  }, [state.currentProject, state.currentRuntimeTask, state.runtimeWork])
  const savedTask = resolveRuntimeTaskSummary(state.currentRuntimeTask)
  const savedTaskModelSelection = savedTask?.modelSelection
  const taskHandle = savedTask?.runtimeHandle ?? state.currentRuntimeTask?.runtimeHandle
  const savedProfile = taskHandle?.runtimePermissionProfile
  const savedClaudeMode = taskHandle?.claudePermissionMode
  const modelSelectionConfig = useMemo(() => {
    if (state.currentRuntimeTask) {
      // Seed the automatic cache with session permissions before the picker
      // can treat restored model options as a new user selection.
      return restoreSessionModelSelection(
        savedTaskModelSelection ??
          modelSelectionFromRuntimeHandle(state.currentRuntimeTask.runtimeHandle) ??
          null,
        savedProfile,
        savedClaudeMode
      )
    }
    return projectModelSelection ?? getNewChatModelSelection(currentUser) ?? null
  }, [
    currentUser,
    projectModelSelection,
    savedTaskModelSelection,
    savedProfile,
    savedClaudeMode,
    state.currentRuntimeTask,
  ])
  const defaultModelSelectionConfig = defaultNewChatModelSelection
  const persistNewChatModelSelection = usePersistNewChatModelSelection({
    latestUserPreferencesRef,
    dispatch,
    resolvedServices,
    modelSelectionMutationQueueRef,
  })
  const persistNewChatCommandApproval = useCallback(
    (mode: RuntimeCommandApprovalMode) => {
      const selection = latestUserPreferencesRef.current?.wework_new_chat_model_selection
      persistNewChatModelSelection({
        ...(selection ?? { modelName: '', modelType: null }),
        options: { ...selection?.options, [RUNTIME_COMMAND_APPROVAL_OPTION]: mode },
      })
    },
    [latestUserPreferencesRef, persistNewChatModelSelection]
  )
  const handleBlockedModelSelection = useHandleBlockedModelSelection({ dispatch })
  const handleBlockedModelSelect = useHandleBlockedModelSelect({ dispatch })
  const [taskComposerCatalogsRequested, setTaskComposerCatalogsRequested] = useState(false)
  const taskComposerCatalogsRequired = loadTaskComposerCatalogs || taskComposerCatalogsRequested
  const taskComposerCatalogsEnabled =
    taskComposerCatalogsRequested || (loadTaskComposerCatalogs && state.runtimeWork !== null)
  const requestTaskComposerCatalogs = useRequestTaskComposerCatalogs({
    setTaskComposerCatalogsRequested,
  })
  const rawModelDeviceId = useMemo(() => {
    if (state.currentRuntimeTask?.deviceId) return state.currentRuntimeTask.deviceId
    if (state.currentProject) {
      if (selectedProjectPreferenceWorkspace?.available) {
        return workspaceTargetDeviceId(selectedProjectPreferenceWorkspace)
      }
      return getActiveWorkbenchDeviceId({
        currentProject: state.currentProject,
        standaloneDeviceId: state.standaloneDeviceId,
      })
    }
    return state.standaloneDeviceId
  }, [
    selectedProjectPreferenceWorkspace,
    state.currentProject,
    state.currentRuntimeTask?.deviceId,
    state.standaloneDeviceId,
  ])
  const activeModelDeviceId = useMemo(
    () => resolveRemoteModelDeviceId(state.devices, rawModelDeviceId),
    [state.devices, rawModelDeviceId]
  )
  const modelSelection = useWorkbenchModels({
    api: resolvedServices.modelApi,
    locked: false,
    enabled: taskComposerCatalogsEnabled,
    deviceId: activeModelDeviceId,
    scopeKey: modelSelectionScopeKey,
    persistSelection: !state.currentRuntimeTask && !projectModelSelection,
    selectionConfig: modelSelectionConfig,
    defaultSelectionConfig: defaultModelSelectionConfig,
    fallbackWhenConfiguredModelUnavailable: !state.currentRuntimeTask,
    selectionReady: !state.isBootstrapping,
    onSelectionChange: persistNewChatModelSelection,
    onScopedCommandApprovalChange: persistNewChatCommandApproval,
    onSelectionBlocked: handleBlockedModelSelection,
  })
  const { refreshModels } = modelSelection
  const handleModelSelectorOpenChange = useHandleModelSelectorOpenChange({ refreshModels })
  const activeModel = useMemo(() => {
    if (!state.currentRuntimeTask) return null
    const configuredModel = findModelForSelection(modelSelection.models, modelSelectionConfig)
    if (configuredModel) return configuredModel
    if (
      !modelSelection.isConfiguredModelUnavailable ||
      modelSelectionConfig?.modelType !== 'runtime'
    ) {
      return null
    }
    return (
      modelSelection.models.find(
        model =>
          model.name === resolveRuntimeProviderExtension('officialModels').unavailableModelName
      ) ?? null
    )
  }, [
    modelSelection.isConfiguredModelUnavailable,
    modelSelection.models,
    modelSelectionConfig,
    state.currentRuntimeTask,
  ])
  // The model store restores selections missing from the discovery catalog.
  const resolveActiveTaskSelectionReady = useCallback(
    (address: RuntimeTaskAddress) =>
      state.currentRuntimeTask && isSameRuntimeTaskIdentity(state.currentRuntimeTask, address)
        ? modelSelection.isSelectionReady
        : null,
    [modelSelection.isSelectionReady, state.currentRuntimeTask]
  )
  const {
    resolveRuntimeTaskModelSelection,
    setRuntimeTaskSelectedModel,
    setRuntimeTaskSelectedModelAndOptions,
    setRuntimeTaskSelectedModelOption,
  } = useRuntimeTaskModelSelection({
    devices: state.devices,
    readCatalog: resolvedServices.standInApi?.catalog,
    userId: currentUser.id,
    resolveTask: resolveRuntimeTaskSummary,
    modelStore: modelSelection,
    resolveActiveTaskSelectionReady,
  })
  const {
    resolveBlankPaneModelSelection,
    setBlankPaneSelectedModel,
    setBlankPaneSelectedModelAndOptions,
    setBlankPaneSelectedModelOption,
  } = useBlankPaneModelSelection({
    userId: currentUser.id,
    currentUser,
    runtimeWork: state.runtimeWork,
    isBootstrapping: state.isBootstrapping,
    activeBlankModelSelectionScopeKey: state.currentRuntimeTask ? null : modelSelectionScopeKey,
    activeBlankProjectId: state.currentRuntimeTask ? null : (state.currentProject?.id ?? null),
    modelStore: modelSelection,
  })
  const conversationModels = modelSelection.models
  const skillSelection = useWorkbenchSkills({
    api: resolvedServices.skillApi,
    locked: isOptionsLocked,
    enabled: taskComposerCatalogsEnabled,
    scopeKey: projectChatScopeKey,
  })
  const isWorkbenchShellReady = !state.isBootstrapping
  const isStartupReady =
    isWorkbenchShellReady &&
    (!taskComposerCatalogsRequired || modelSelection.isSelectionReady) &&
    !skillSelection.isLoading

  const uploadWorkbenchAttachment = useMemo(() => {
    if (!resolvedServices.attachmentApi?.uploadAttachment) return undefined
    return (file: File, onProgress?: (progress: number) => void) =>
      resolvedServices.attachmentApi!.uploadAttachment(file, onProgress)
  }, [resolvedServices.attachmentApi])
  const attachmentSelection = useWorkbenchAttachments({
    uploadAttachment: uploadWorkbenchAttachment,
    deleteAttachment: resolvedServices.attachmentApi?.deleteAttachment,
    scopeKey: projectChatScopeKey,
  })
  const {
    cloudWorkStatus,
    getRuntimeWorkSnapshot,
    getRemoteHostRetention,
    getRemoteAccountScope,
    getAuthorizedRemoteHostIds,
    updateRuntimeProject,
    markRuntimeTasksArchived: markRuntimeTasksArchivedInView,
    markRuntimeProjectRemoved,
    dataRefresh,
    refreshWorkLists,
    refreshRuntimeTask,
    refreshDevices,
    updateLocalRuntimeTaskSupervisor,
    updateLocalRuntimeTaskSnapshot,
    updateLocalRuntimeTaskPinned,
    rollbackLocalRuntimeTaskPinned,
    updateLocalRuntimeTaskTitle,
  } = useWorkbenchDataRefresh({
    user: workbenchIdentity,
    ownershipKey,
    stateSource,
    canNavigate: canNavigateWorkspaceTab,
    executorClient,
    services: resolvedServices,
    devicesOnly,
  })

  const markRuntimeTasksArchived = useMarkRuntimeTasksArchived({
    sharedLifecycleStore,
    markRuntimeTasksArchivedInView,
    userId: currentUser.id,
    services: resolvedServices,
  })

  const enqueueRemoteProjectStateMutation = useEnqueueRemoteProjectStateMutation({
    remoteProjectMutationQueueRef,
  })

  const invalidateRemoteProjectSync = useInvalidateRemoteProjectSync({
    removedRemoteProjectsRef,
    remoteProjectSyncRevisionRef,
  })

  const clearRemoteProjectSyncRemoval = useClearRemoteProjectSyncRemoval({
    state,
    removedRemoteProjectsRef,
    remoteProjectSyncSignatureRef,
  })

  const getRemoteProjectRegistrations = useGetRemoteProjectRegistrations({
    removedRemoteProjectsRef,
    getRuntimeWorkSnapshot,
    sidebarDevicesRef,
    getRemoteAccountScope,
    getAuthorizedRemoteHostIds,
  })

  const debugSnapshot =
    debugSnapshotEnabled && publishDebugSnapshots
      ? {
          state,
          get lifecycle() {
            return sharedLifecycleStore.getSnapshot()
          },
          get taskReminders() {
            return session.getTaskReminders()
          },
          cloudWorkStatus,
          composer: {
            scopeKey: projectChatScopeKey,
            standaloneChatKey: state.standaloneChatKey,
            availableModelNames: modelSelection.models.map(model => model.name),
            get currentInputLength() {
              return draftStore.read(projectChatScopeKey).value.length
            },
            get scopedInputLengths() {
              return Object.fromEntries(
                Object.entries(draftStore.exportInputs()).map(([scope, value]) => [
                  scope,
                  value.length,
                ])
              )
            },
            attachmentCount: attachmentSelection.attachments.length,
            contextUsagePercent: currentContextUsage
              ? (runtimeContextUsageMetrics(currentContextUsage)?.usedPercent ?? undefined)
              : undefined,
          },
        }
      : null

  const { upgradingDevices, upgradeDevice } = useWorkbenchDeviceUpgrades({
    state,
    dispatch,
    executorClient,
    services: resolvedServices,
    refreshDevices,
  })

  const selectProject = useSelectProject({
    projectSelectionStartedRef,
    ownershipKey,
    dispatch,
    user,
    state,
  })

  const selectProjectWorkspace = useSelectProjectWorkspace({
    projectSelectionStartedRef,
    state,
    ownershipKey,
    dispatch,
  })

  const selectStandaloneDevice = useSelectStandaloneDevice({
    projectSelectionStartedRef,
    ownershipKey,
    state,
    user,
    dispatch,
  })

  const openStandaloneWorkspace = useOpenStandaloneWorkspace({
    getSnapshot: stateSource.getSnapshot,
    draftStore,
    attachmentModel: attachmentSelection.model,
    workspaceTabId,
    projectSelectionStartedRef,
    state,
    executorClient,
    dispatch,
    clearRemoteProjectSyncRemoval,
    ownershipKey,
    refreshWorkLists,
  })

  const startNewChat = useStartNewChat({
    canNavigateWorkspaceTab,
    state,
    ownershipKey,
    dispatch,
    workspaceTabId,
    user,
    setDraftInputForScope,
    setModelForScope: modelSelection.setSelectedModelAndOptionsForScope,
  })

  const localSkillsWorkspacePath =
    state.currentRuntimeTask?.workspacePath ??
    findProjectDeviceWorkspace(
      state.runtimeWork,
      activeProject?.id,
      state.selectedDeviceWorkspaceId
    )?.workspacePath ??
    state.standaloneWorkspacePath ??
    null
  const listLocalSkills = useListLocalSkills({
    localSkillsWorkspacePath,
    localPluginApi,
  })

  const availableSkills = skillSelection.skills
  const setSelectedSkillsForScope = skillSelection.setSelectedSkillsForScope
  const startNewSkillChat = useStartNewSkillChat({
    availableSkills,
    listLocalSkills,
    state,
    setSelectedSkillsForScope,
    setDraftInputForScope,
    ownershipKey,
    dispatch,
    user,
    workspaceTabId,
  })

  const startStandaloneChat = useStartStandaloneChat({ ownershipKey, dispatch, user, state })

  const startNewProjectChat = useStartNewProjectChat({
    state,
    attachmentSelection,
    draftStore,
    projectSelectionStartedRef,
    ownershipKey,
    dispatch,
    workspaceTabId,
  })

  const runtimeTasks = useWorkbenchRuntimeTasks({
    getCurrentRuntimeTask: stateSource.getCurrentRuntimeTask,
    isHeld: session.isHeld,
    ownershipKey,
    state,
    dispatch,
    executorClient,
    services: resolvedServices,
    lifecycleStore,
    markRuntimeTasksArchived,
    refreshWorkLists,
    setComposerErrorForScope,
    canNavigate: canNavigateWorkspaceTab,
  })

  const listImPrivateSessions = useListImPrivateSessions({ resolvedServices })

  const getImNotificationSettings = useGetImNotificationSettings({ resolvedServices })

  const updateGlobalImNotification = useUpdateGlobalImNotification({ resolvedServices })

  const subscribeRuntimeTaskNotifications = useSubscribeRuntimeTaskNotifications({
    resolvedServices,
  })

  const unsubscribeRuntimeTaskNotifications = useUnsubscribeRuntimeTaskNotifications({
    resolvedServices,
  })

  const projectActions = useWorkbenchProjectActions({
    ownershipKey,
    state,
    dispatch,
    executorClient,
    services: resolvedServices,
    refreshWorkLists,
    updateRuntimeProject,
    getRuntimeWorkSnapshot,
    getRemoteProjectRegistrations,
    updateLocalRuntimeTaskPinned,
    rollbackLocalRuntimeTaskPinned,
    markRuntimeProjectRemoved,
    invalidateRemoteProjectSync,
    clearRemoteProjectSyncRemoval,
    enqueueRemoteProjectStateMutation,
  })
  const runtimeMessaging = useWorkbenchRuntimeMessaging({
    state,
    dispatch,
    workspaceTabId,
    executorClient,
    services: resolvedServices,
    runtimeTasks,
    // Explicit sends own their lifecycle even if navigation hides this provider
    // while workspace preparation or the executor request is still in flight.
    lifecycleStore: sharedLifecycleStore,
    projectExecutionMode,
    projectWorktreeBranch,
    isOptionsLocked,
    attachmentSelection,
    modelSelection,
    resolveRuntimeTaskModelSelection,
    skillSelection,
    refreshWorkLists,
  })

  const setWorkbenchError = useSetWorkbenchError({ dispatch })

  const resolveRuntimeContextUsage = useResolveRuntimeContextUsage({
    resolveRuntimeTaskSummary,
    modelSelection,
  })
  const resolveModelForAddress = useResolveModelForAddress({
    resolveRuntimeTaskSummary,
    modelSelection,
  })
  const knownModelIds = (() => {
    const ids = new Set<string>()
    for (const model of modelSelection.models) {
      const id = normalizeAiModelId(model.modelId)
      if (id) ids.add(id)
    }
    return ids
  })()

  const listLocalApps = useListLocalApps({
    localAppsRequestedRef,
    cloudConnection,
    projectPluginNamesRef,
    localAppsInflightRef,
    localAppsLoadGenerationRef,
    cloudPluginApi,
    localPluginApi,
  })

  // The shared inventory owns membership, enablement, metadata and authorization.
  // Project scope is a view projection and never mutates that shared snapshot.

  const workspaceFileApi = executorClient.files
  const paneState = useWorkbenchPaneState(state, projectSelectionSettled)
  const supportsModelProviderSwitch = Boolean(
    state.currentRuntimeTask &&
    resolveRuntimeTaskModelSelection(state.currentRuntimeTask).supportsModelProviderSwitch
  )
  const projectChatValue = useWorkbenchProjectChatValue({
    scopeKey: projectChatScopeKey,
    draftStore,
    goalDraftActiveByScope,
    personalHomeTaskDraftStore,
    setGoalDraftActiveForScope,
    moveGoalDraftToScope,
    models: conversationModels,
    activeModelDeviceId,
    modelProviderInstances: modelSelection.providerInstances,
    modelDeviceCatalogLoading: modelSelection.deviceCatalogLoading,
    modelDeviceCatalogError: modelSelection.deviceCatalogError,
    refreshModels,
    skills: skillSelection.skills,
    selectedModel: modelSelection.selectedModel,
    activeModel,
    supportsModelProviderSwitch,
    selectedModelOptions: modelSelection.selectedModelOptions,
    selectionRevision: modelSelection.selectionRevision,
    getModelSelectionDiagnostics: modelSelection.getModelSelectionDiagnostics,
    isModelCatalogReady: modelSelection.isCatalogReady,
    isModelSelectionReady: modelSelection.isSelectionReady && modelSelection.selectedModelAvailable,
    onModelSelectorOpenChange: handleModelSelectorOpenChange,
    composerError,
    composerErrorByScope,
    trialTemplates,
    trialPluginName,
    trialPluginApp,
    hasConversationContext: Boolean(state.currentRuntimeTask),
    dismissTrialGuide: dismissTrialGuideForScope,
    showTrialGuide,
    selectedSkills: skillSelection.selectedSkills,
    attachmentStateByScope: attachmentSelection.stateByScope,
    attachments: attachmentSelection.attachments,
    uploadingFiles: attachmentSelection.uploadingFiles,
    errors: attachmentSelection.errors,
    contextUsage: currentContextUsage,
    isOptionsLocked,
    isAttachmentReadyToSend: attachmentSelection.isAttachmentReadyToSend,
    setSelectedModel: modelSelection.setSelectedModel,
    setSelectedModelAndOptions: modelSelection.setSelectedModelAndOptions,
    setSelectedModelOption: modelSelection.setSelectedModelOption,
    getSelectedModel: modelSelection.getSelectedModel,
    getSelectedModelOptions: modelSelection.getSelectedModelOptions,
    resolveRuntimeTaskModelSelection,
    setRuntimeTaskSelectedModel,
    setRuntimeTaskSelectedModelAndOptions,
    setRuntimeTaskSelectedModelOption,
    resolveBlankPaneModelSelection,
    setBlankPaneSelectedModel,
    setBlankPaneSelectedModelAndOptions,
    setBlankPaneSelectedModelOption,
    onBlockedModelSelect: handleBlockedModelSelect,
    setInput: setDraftInput,
    setInputForScope: setDraftInputForScope,
    replaceInputForScope,
    setComposerError,
    setComposerErrorForScope,
    setSelectedSkills: skillSelection.setSelectedSkills,
    toggleSkill: skillSelection.toggleSkill,
    captureAttachmentsForScope: attachmentSelection.captureAttachmentsForScope,
    handleFileSelect: attachmentSelection.handleFileSelect,
    handleFileSelectForScope: attachmentSelection.handleFileSelectForScope,
    addExistingAttachment: attachmentSelection.addExistingAttachment,
    addExistingAttachmentForScope: attachmentSelection.addExistingAttachmentForScope,
    mergeAttachmentsForScope: attachmentSelection.mergeAttachmentsForScope,
    replaceImageAttachmentForScope: attachmentSelection.replaceImageAttachmentForScope,
    getAttachment: attachmentSelection.getAttachment,
    getAttachmentForScope: attachmentSelection.getAttachmentForScope,
    removeAttachment: attachmentSelection.removeAttachment,
    removeAttachmentForScope: attachmentSelection.removeAttachmentForScope,
    releaseAttachment: attachmentSelection.releaseAttachment,
    releaseAttachmentForScope: attachmentSelection.releaseAttachmentForScope,
    dismissAttachmentError: attachmentSelection.dismissAttachmentError,
    dismissAttachmentErrorForScope: attachmentSelection.dismissAttachmentErrorForScope,
    resetAttachments: attachmentSelection.resetAttachments,
    resetAttachmentsForScope: attachmentSelection.resetAttachmentsForScope,
    listLocalSkills,
    listLocalApps,
    requestCatalogs: requestTaskComposerCatalogs,
  })
  const paneProjectChatValue = useMemo(
    () => ({ ...projectChatValue, isOptionsLocked: false }),
    [projectChatValue]
  )

  const paneActions = useMemo(
    () => createWorkbenchPaneActions(session.operations),
    [session.operations]
  )
  const taskNavigation = useContext(ActiveTaskNavigationContext)
  useImperativeHandle(taskRouteActive ? taskNavigation : null, () => paneActions, [paneActions])
  const paneValue: WorkbenchPaneContextValue = useWorkbenchPaneValue({
    ...paneActions,
    workspaceTabId,
    services: resolvedServices,
    state: paneState,
    isStartupReady,
    workspaceFileApi,
    projectChat: paneProjectChatValue,
    upgradingDevices,
    projectExecutionMode,

    projectWorktreeBranch,
  })

  // The pane context already owns stable action wrappers. Reuse them so
  // activation-only provider props do not broadcast a new workbench value.
  const harnessAppLaunchInput = useHarnessAppLaunchInput(
    harnessAppLaunch,
    conversationModels,
    modelSelection.isCatalogReady,
    resolvedServices,
    t
  )
  const value = useWorkbenchContextValue(paneValue, {
    state,
    cloudWorkStatus,
    projectChat: projectChatValue,
    updateUserPreferences,
  })

  const operationTargets: WorkbenchSessionOperations = {
    ...createWorkbenchRuntimeOperations({
      session,
      stateSource,
      runtimeTasks,
      runtimeMessaging,
      resolveRuntimeContextUsage,
      executorClient,
      t,
      refreshRuntimeTask,
      updateLocalRuntimeTaskSnapshot,
      refreshWorkLists,
      refreshDevices,
      draftStore,
      projectChatScopeKey,
    }),
    stableConsumeQueuedPluginTrial: consumeQueuedPluginTrial,

    stableSelectProject: selectProject,
    stableSetProjectExecutionMode: selectProjectExecutionMode,
    stableSetWorkbenchError: setWorkbenchError,
    stableSetProjectWorktreeBranch: setProjectWorktreeBranch,
    stableSelectProjectWorkspace: selectProjectWorkspace,
    stableSelectStandaloneDevice: selectStandaloneDevice,
    stableOpenStandaloneWorkspace: openStandaloneWorkspace,
    stableStartNewChat: startNewChat,
    stableStartNewSkillChat: startNewSkillChat,
    stableStartStandaloneChat: startStandaloneChat,
    stableStartNewProjectChat: startNewProjectChat,
    stableOpenRuntimeTask: runtimeTasks.openRuntimeTask,
    stableSearchRuntimeWork: runtimeTasks.searchRuntimeWork,
    stableSearchRuntimeTranscriptForPane: runtimeTasks.searchRuntimeTranscriptForPane,

    stableRefreshWorkLists: refreshWorkLists,

    stableRenameRuntimeTask: runtimeTasks.renameRuntimeTask,
    stableArchiveRuntimeTask: runtimeTasks.archiveRuntimeTask,

    stableArchiveProjectConversations: runtimeTasks.archiveProjectConversations,
    stableArchiveProjectsConversations: runtimeTasks.archiveProjectsConversations,
    stableArchiveChatConversations: runtimeTasks.archiveChatConversations,
    stableForkCurrentRuntimeTask: runtimeTasks.forkCurrentRuntimeTask,
    stableGetRuntimeGoal: runtimeTasks.getRuntimeGoal,
    stableSetRuntimeGoal: runtimeTasks.setRuntimeGoal,
    stableClearRuntimeGoal: runtimeTasks.clearRuntimeGoal,
    stableListImPrivateSessions: listImPrivateSessions,
    stableGetImNotificationSettings: getImNotificationSettings,
    stableUpdateGlobalImNotification: updateGlobalImNotification,
    stableSubscribeRuntimeTaskNotifications: subscribeRuntimeTaskNotifications,
    stableUnsubscribeRuntimeTaskNotifications: unsubscribeRuntimeTaskNotifications,
    stableRefreshDevices: refreshDevices,
    stableUpgradeDevice: upgradeDevice,
    ...createWorkbenchProjectOperations(projectActions),
    stableSendRuntimePaneMessage: runtimeMessaging.sendRuntimePaneMessage,
    stableInterruptAndSendRuntimePaneMessage: runtimeMessaging.interruptAndSendRuntimePaneMessage,
    stableSendRuntimePaneGuidance: runtimeMessaging.sendRuntimePaneGuidance,
    stableCompactRuntimePaneTask: runtimeMessaging.compactRuntimePaneTask,
    stableEditLastUserMessage: runtimeMessaging.editLastUserMessage,
    stableCancelRuntimePaneTask: runtimeMessaging.cancelRuntimePaneTask,

    stableCreateTemporaryRuntimeTask: runtimeMessaging.createTemporaryRuntimeTask,
    stableCreateEphemeralRuntimeTask: runtimeMessaging.createEphemeralRuntimeTask,
    stableCreateProjectRuntimeTask: runtimeMessaging.createProjectRuntimeTask,
    stablePauseCurrentResponse: runtimeMessaging.pauseCurrentResponse,
    stableLoadTurnFileChangesDiff: runtimeMessaging.loadTurnFileChangesDiff,
    stableRevertTurnFileChanges: runtimeMessaging.revertTurnFileChanges,
  }
  return (
    <WorkbenchContextProviders
      syncRuntimeTaskLifecycle={syncRuntimeTaskLifecycle}
      value={value}
      retainOwner={retainOwner}
      publishTaskReminders={session.publishTaskReminders}
      paneValue={paneValue}
      sharedLifecycleStore={sharedLifecycleStore}
      lifecycleStore={lifecycleStore}
      refreshDevicesAfterRestart={session.operations.refreshDevicesAfterRestart}
    >
      {children}
    </WorkbenchContextProviders>
  )
}
