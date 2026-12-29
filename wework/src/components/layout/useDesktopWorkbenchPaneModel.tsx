import {
  findRuntimeProvider,
  listRuntimeProviders,
  resolveRuntimeProvider,
  supportsRuntimeCapability,
  type RuntimeProvider,
  type RuntimeProviderId,
} from '@/providers'

const EMPTY_PROVIDERS: readonly RuntimeProvider[] = []
const EMPTY_RUNTIME_IDS: ReadonlySet<RuntimeProviderId> = new Set()
import {
  conversationExecutionTool,
  conversationExecutionToolLabel,
  conversationExecutionTools,
  conversationPickerIds,
  conversationToolSetup,
  modelForNewChatToolSwitch,
  type ConversationExecutionTool,
} from '@/features/workbench/runtimeModelSelection'
import { useAntigravityBillingPicker } from '@/features/workbench/antigravityBillingPicker'
import { useConversationToolCatalog } from '@/features/workbench/useConversationToolSelection'
import type { CloudIssueAddress } from '@wegent/collaboration/weworkLinks'
import { useDesktopPaneConnectionEvents } from './useDesktopPaneConnectionEvents'
import { recordComponentRenderDiagnostic } from '@wegent/collaboration/conversation/conversationDiagnostics'
import { useDesktopPaneProjectGuide } from './useDesktopPaneProjectGuide'
import { useDesktopPanePanelActions } from './useDesktopPanePanelActions'
import { useTerminalMessages } from './backgroundTerminals'
import { useDesktopPaneLayout } from './useDesktopPaneLayout'
import { useDesktopPaneContext } from './useDesktopPaneContext'
import type { DesktopWorkbenchPaneProps } from './desktopWorkbenchMainHelpers'
import { useDesktopPaneConversationActions } from './useDesktopPaneConversationActions'
import { useDesktopPaneWorkspaceTargets } from './useDesktopPaneWorkspaceTargets'
import { useDesktopPaneFileActions } from './useDesktopPaneFileActions'
import { useDesktopPaneHarnessActions } from './useDesktopPaneHarnessActions'
import { useDesktopPaneBrowserActions } from './useDesktopPaneBrowserActions'
import { useContext } from 'react'
import { WorkspaceTabsSessionContext } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { resolveWorkbenchOwnership } from '@/features/workbench/workbenchOwnership'
import { createDesktopPaneWorkspaceSession } from './desktopPaneWorkspaceSession'
import type { DesktopPaneBrowserInput } from './desktopPaneBrowserService'
import { useLocalHarnessCatalog } from './useLocalHarnessCatalog'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import { createDesktopPaneWorkspaceStateForPane } from './desktopPaneWorkspaceState'
import { useQuestionDiscussionPanels } from '@/features/notifications/questionDiscussion'
import { useMcpAppPanels } from '@/features/mcp-apps/workspacePanels'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { useSequenceDraftOpen } from '@/components/chat/composer/useComposerMessageSequence'
import type { ProjectChatControls } from '@/components/chat/ChatInput'
import { getPopoutComposerPlaceholder } from '@/features/workbench/popoutWorkspaceContext'
import { RemoteDeviceModelEmptyState } from '@/components/chat/composer/RemoteDeviceModelEmptyState'
import { lastHistoryIndex } from '@/features/workbench/runtimeConversationTurns'
import {
  findNativeLocalWorkbenchDevice,
  findWorkbenchDevice,
  getWorkbenchDeviceUnavailableDisplayName,
  isWorkbenchDeviceOnline,
} from '@/lib/workbench-device'
import {
  WEWORK_MIN_EXECUTOR_VERSION,
  isClaudeCodeDevice,
  isCloudDevice,
  isDeviceBelowWeWorkVersion,
  isRemoteTaskDevice,
  isWeWorkCompatibleDevice,
} from '@/lib/device-capabilities'
import type { WorkspaceFileOpenRequest } from '@/types/workspace-files'
import {
  type RightWorkspaceBrowserState,
  type RightWorkspaceBrowserTab,
} from './workspace-panels/RightWorkspacePanel'
import { useRightWorkspaceShortcuts } from './workspace-panels/useRightWorkspaceShortcuts'
import { defaultLocalHarnessPreferences, type LocalHarnessId } from '@/lib/local-harness'
import { WORKBENCH_NEW_CHAT_FOCUS_EVENT } from '@/lib/workbenchComposerFocus'
import { pendingRequestUserInputPayload } from './requestUserInputOverlay'
import { useDeadlineExpired } from '@wegent/collaboration/clock'
import { type BottomPanelRenderContext } from './desktopWorkbenchPaneTypes'
import { type TaskSupervisorConfig } from './TaskSupervisorControl'
import { isEditableShortcutTarget, WEWORK_TOGGLE_WORKSPACE_PANEL_EVENT } from '@/lib/keybindings'
import {
  WORKSPACE_TABS_CLOSED_EVENT,
  type WorkspaceTabsClosedEventDetail,
} from '@/features/workspace-tabs/workspaceTabs'
import { isWorktreeCreationPending } from './worktreeCreationState'
import {
  resolveAutomaticModel,
  selectedModelExecutionFields,
} from '@/features/workbench/runtimeModelSelection'
import { titleModelForGeneration } from '@/features/workbench/useWorkbenchRuntimeMessaging'
import {
  isConversationPasteShortcut,
  findSelectedAssistantPlanContent,
  createInitialBrowserWorkspaceState,
  isRightWorkspaceBrowserTab,
} from './desktopWorkbenchMainHelpers'
import { createSubagentCollector } from '@wegent/collaboration/conversation'
import { getSubagentConversationId } from '@/components/chat/blocks/subagentPresentation'

export function useDesktopWorkbenchPaneModel(props: DesktopWorkbenchPaneProps) {
  const paneContext = useDesktopPaneContext(props)
  recordComponentRenderDiagnostic(
    'desktop-workbench-pane-model',
    paneContext.paneVisible && props.workbenchVisible
  )

  const [harnessSessionPickerTarget, setHarnessSessionPickerTarget] = useState<
    'main' | 'right' | null
  >(null)

  const [turnNavigationPortalTarget, setTurnNavigationPortalTarget] =
    useState<HTMLDivElement | null>(null)

  const [newChatLauncher, setNewChatLauncher] = useState<'conversation' | RuntimeProviderId>(
    'conversation'
  )
  const modelTool = conversationExecutionTool(paneContext.paneModelChat.selectedModel)
  const [toolChoice, setToolChoice] = useState<{ scope: string; id: string } | null>(null)
  const [toolMenuOpen, setMenuOpen] = useState(false)
  const draftToolId =
    !paneContext.currentRuntimeTask && toolChoice?.scope === paneContext.paneSession.scopeKey
      ? toolChoice.id
      : modelTool?.id
  const [localHarnessModelKeys, setLocalHarnessModelKeys] = useState<
    Partial<Record<LocalHarnessId, string | null>>
  >({})
  const [fileOpenError, setFileOpenError] = useState<string | null>(null)
  const [additionalHarnessError, setAdditionalHarnessError] = useState<string | null>(null)
  const [pendingSupervisorConfig, setPendingSupervisorConfig] =
    useState<TaskSupervisorConfig | null>(null)
  const supervisorTaskKey = paneContext.currentRuntimeTask
    ? `${paneContext.currentRuntimeTask.deviceId}:${paneContext.currentRuntimeTask.taskId}`
    : null
  const supervisorDialogScopeKey = supervisorTaskKey ?? `${paneContext.paneKey}:new`
  const [supervisorDialogTaskKey, setSupervisorDialogTaskKey] = useState<string | null>(null)
  const supervisorDialogOpen = supervisorDialogTaskKey === supervisorDialogScopeKey

  const supervisorFeatureAvailable = Boolean(
    paneContext.services?.runtimeWorkApi &&
    (paneContext.currentRuntimeTask
      ? paneContext.currentRuntimeTaskSupportsSupervisor
      : newChatLauncher === 'conversation' && draftToolId)
  )

  const conversationActions = useDesktopPaneConversationActions({
    workbenchVisible: props.workbenchVisible,
    onRuntimeTaskCreated: props.onRuntimeTaskCreated,
    onParallelTasksReady: props.onParallelTasksReady,
    paneActive: paneContext.paneActive,
    paneVisible: paneContext.paneVisible,
    t: paneContext.t,
    currentRuntimeTask: paneContext.currentRuntimeTask,
    paneKey: paneContext.paneKey,
    paneSession: paneContext.paneSession,
    sendPaneInput: paneContext.sendPaneInput,
    getDraftEditVersion: paneContext.getDraftEditVersion,
    pendingSupervisorConfig: supervisorFeatureAvailable ? pendingSupervisorConfig : null,
    setPendingSupervisorConfig,
    prepareSubmission: paneContext.prepareSubmission,
    runtimeWorkApi: paneContext.runtimeWorkApi,
  })

  const [initialBrowserWorkspaceState] = useState(() =>
    createInitialBrowserWorkspaceState({
      initialWorkspaceState: props.initialWorkspaceState,
      defaultEmbeddedBrowserLabel: paneContext.defaultEmbeddedBrowserLabel,
    })
  )
  const browserTransferSourceLabels = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(paneContext.initialBlankWorkspaceState?.browserStates ?? {})
          .filter((entry): entry is [RightWorkspaceBrowserTab, RightWorkspaceBrowserState] =>
            Boolean(entry[1]?.label)
          )
          .map(([tab, state]) => [tab, state.label])
      ) as Partial<Record<RightWorkspaceBrowserTab, string>>,
    [paneContext.initialBlankWorkspaceState]
  )
  const questionPanels = useQuestionDiscussionPanels({
    address: paneContext.currentRuntimeConversationSource,
    active: paneContext.paneActive && paneContext.paneVisible && props.workbenchVisible,
  })
  const mcpAppPanels = useMcpAppPanels(paneContext.currentRuntimeConversationSource)
  const [panelState] = useState(() =>
    createDesktopPaneWorkspaceStateForPane(
      props.initialWorkspaceState,
      initialBrowserWorkspaceState.states
    )
  )
  const [panelSession] = useState(() =>
    createDesktopPaneWorkspaceSession(
      panelState,
      paneContext.paneKey,
      initialBrowserWorkspaceState.maxSequence
    )
  )

  const tabs = useContext(WorkspaceTabsSessionContext)
  const paneAccountConnection = useOptionalCloudConnection()
  const ownershipKey = resolveWorkbenchOwnership(paneAccountConnection, paneContext.state.user).key
  const panelObservation = panelSession.observe({
    get isRightPanelTabAvailable() {
      return paneLayout.isRightPanelTabAvailable
    },
    get sidebar() {
      return {
        active: paneContext.paneActive && paneContext.paneVisible && props.workbenchVisible,
        scope: panelActions.rightWorkspaceExtensionScope,
        openExtensionTab: panelActions.openRightWorkspaceExtensionTab,
        openTab: panelActions.openRightPanelTab,
        closeTab: panelActions.closeRightPanelTab,
      }
    },
    get workspaceLaunchDeviceId() {
      return workspaceLaunchDeviceId
    },
    get workspaceLaunchPath() {
      return workspaceLaunchPath
    },
    get replacePaneInput() {
      return paneContext.replacePaneInput
    },
    get openWorkspaceFileFromMessage() {
      return fileActions.openWorkspaceFileFromMessage
    },
    get openReviewFromDiffLoader() {
      return fileActions.openReviewFromDiffLoader
    },
    tabs,
    workspaceTabId: paneContext.workspaceTabId,
    ownershipKey,
    workspaceSource: props.workspaceSource,
    get browser(): DesktopPaneBrowserInput {
      return {
        paneKey: paneContext.paneKey,
        active: paneContext.paneActive && paneContext.paneVisible && props.workbenchVisible,
        visible: paneContext.paneVisible && props.workbenchVisible,
        workspaceTabId: paneContext.workspaceTabId,
        sourceBrowserLabel: paneContext.defaultEmbeddedBrowserLabel,
        initialBlankWorkspaceState: paneContext.initialBlankWorkspaceState,
        currentTaskKey: paneContext.currentRuntimeTask
          ? JSON.stringify(paneContext.currentRuntimeTask)
          : null,
        pendingBrowserOpenRequest: props.pendingBrowserOpenRequest,
        services: paneContext.services,
        routeBrowserOpenRequest: browserActions.routeEmbeddedBrowserOpenRequest,
        openBrowserTab: browserActions.openBrowserTab,
        onBrowserPanelShortcut: (action, tab) => {
          if (!paneContext.paneActive) props.onFocusPane?.(paneContext.paneId, props.pane)
          if (action === 'close') {
            panelActions.navigateRightWorkspace(() => void panelActions.closeRightPanelTab(tab))
          } else if (action === 'toggle') {
            panelActions.toggleRightPanel()
          } else if (action === 'new-tab') {
            panelActions.navigateRightWorkspace(() => browserActions.selectBrowserView(tab))
          } else if (action === 'reopen-tab') {
            panelActions.navigateRightWorkspace(() => panelActions.reopenClosedBrowserTab())
          } else if (action === 'select-tab-last') {
            const target = paneLayout.effectiveRightPanelTabs.at(-1)
            if (target) {
              panelActions.navigateRightWorkspace(() => panelActions.selectRightPanelTab(target))
            }
          } else if (action.startsWith('select-tab-')) {
            const index = Number.parseInt(action.slice('select-tab-'.length), 10) - 1
            const target = index >= 0 ? paneLayout.effectiveRightPanelTabs[index] : undefined
            if (target) {
              panelActions.navigateRightWorkspace(() => panelActions.selectRightPanelTab(target))
            }
          }
        },
        loadSmartPreview: browserActions.loadSmartAppDevelopmentPreview,
        onBrowserOpenRequestHandled: props.onBrowserOpenRequestHandled,
      }
    },
    paneKey: paneContext.paneKey,
    paneActive: paneContext.paneActive,
    paneVisible: paneContext.paneVisible,
    workbenchVisible: props.workbenchVisible,
    services: paneContext.services,
    sourceBrowserLabel: paneContext.defaultEmbeddedBrowserLabel,
    rightPanelSessionKey: paneContext.paneKey,
    startupSurfaceReady: paneContext.startupSurfaceReady,
    startupSurfaceSource: paneContext.startupSurfaceSource,
    currentRuntimeTask: paneContext.currentRuntimeTask,
    loadRuntimeTranscriptForPane: paneContext.loadRuntimeTranscriptForPane,
    tChat: paneContext.tChat,
    onWorkspaceStateChange: props.onWorkspaceStateChange,
    onPaneResourceRetained: props.onPaneResourceRetained,
    questionPanels: questionPanels.snapshot,
    mcpAppPanels: mcpAppPanels,
    get selectedSubagent() {
      return selectedSubagentBlock
    },
    get paneMessages() {
      return paneContext.paneSession.transcript.getSnapshot().messages
    },
    get activeBottomPanelContext() {
      return workspaceTargets.activeBottomPanelContext
    },
    get environmentInfoLayoutRightPanelOpen() {
      return paneLayout.rightPanelPresent
    },
    get environmentInfoDocked() {
      return paneLayout.environmentInfoDocked
    },
    get setEnvironmentInfoOpen() {
      return paneLayout.setEnvironmentInfoOpen
    },
    onEnvironmentOverlayDismiss() {
      props.onEnvironmentInfoVisibilityChange(paneContext.paneId, { overlayOpen: false })
    },
    get setHasPreviousTurnReview() {
      return setHasPreviousTurnReview
    },
  })
  const panelSnapshot = useSyncExternalStore(
    panelObservation.subscribe,
    panelObservation.getSnapshot,
    panelObservation.getSnapshot
  )

  const paneVisible = paneContext.paneVisible && props.workbenchVisible
  const showSubagentTurns =
    paneVisible && panelSnapshot.rightPanelOpen && panelSnapshot.rightPanelView === 'subagents'
  const loadedHistories = paneVisible ? panelSnapshot.subagentBranches : undefined
  const [collectSubagentConversations] = useState(createSubagentCollector)
  const navigation = showSubagentTurns ? paneContext.paneSession.turnNavigation : undefined
  const subagentOverview = useMemo(
    () =>
      collectSubagentConversations(
        paneContext.paneSession.messages,
        showSubagentTurns,
        navigation,
        paneContext.paneKey,
        loadedHistories,
        panelSnapshot.selectedSubagentActivityId
      ),
    [
      collectSubagentConversations,
      paneContext.paneSession.messages,
      showSubagentTurns,
      navigation,
      paneContext.paneKey,
      loadedHistories,
      panelSnapshot.selectedSubagentActivityId,
    ]
  )
  const selectedSubagentBlock = panelSnapshot.selectedSubagentActivityId
    ? subagentOverview.getActivity(panelSnapshot.selectedSubagentActivityId)
    : undefined
  const selectedSubagentTranscript = selectedSubagentBlock
    ? panelSnapshot.subagentTranscripts[getSubagentConversationId(selectedSubagentBlock)]
    : undefined

  const [bottomPanelOpenByKey, setBottomPanelOpenByKey] = useState<Record<string, boolean>>({})
  const [bottomPanelContexts, setBottomPanelContexts] = useState<BottomPanelRenderContext[]>([])
  const [openFileRequest, setOpenFileRequest] = useState<WorkspaceFileOpenRequest | null>(null)
  const [forkDialogOpen, setForkDialogOpen] = useState(false)
  const [hasPreviousTurnReview, setHasPreviousTurnReview] = useState(false)

  const issueScope = `${ownershipKey}|${paneContext.paneKey}`
  const [issueSelection, setIssueSelection] = useState<{
    scope: string
    issue: CloudIssueAddress
  } | null>(null)
  const selectedCloudIssue = issueSelection?.scope === issueScope ? issueSelection.issue : null
  const { boundCloudProject, boundCloudItem, workItemContextAvailable } = paneContext
  const referencedCloudIssue =
    selectedCloudIssue &&
    !(
      workItemContextAvailable &&
      boundCloudProject?.project_store === 'backend' &&
      boundCloudProject.id === selectedCloudIssue.projectId &&
      boundCloudItem?.id === selectedCloudIssue.issueId &&
      boundCloudItem.can_view_detail !== false &&
      !boundCloudItem.invited_only
    )
      ? selectedCloudIssue
      : null

  const paneLayout = useDesktopPaneLayout({
    workbenchVisible: props.workbenchVisible,
    sidebarResizing: props.sidebarResizing ?? false,
    onEnvironmentInfoVisibilityChange: props.onEnvironmentInfoVisibilityChange,
    activeLocalHarnessSession: props.activeLocalHarnessSession,
    paneActive: paneContext.paneActive,
    paneVisible: paneContext.paneVisible,
    paneId: paneContext.paneId,
    environmentInfoPinned: paneContext.environmentInfoPinned,
    environmentInfoOverlayOpen: paneContext.environmentInfoOverlayOpen,
    currentRuntimeTask: paneContext.currentRuntimeTask,
    workItemContextAvailable: paneContext.workItemContextAvailable || Boolean(referencedCloudIssue),
    workspaceProject: paneContext.workspaceProject,
    workspaceTarget: paneContext.workspaceTarget,
    supervisorDialogScopeKey,
    setSupervisorDialogTaskKey,
    rightPanelOpen: panelSnapshot.rightPanelOpen,
    rightPanelExpanded: panelSnapshot.rightPanelExpanded,
    rightPanelView: panelSnapshot.rightPanelView,
    rightPanelTabs: panelSnapshot.rightPanelTabs,
    selectedWorkspaceFile: panelSnapshot.selectedWorkspaceFile,
    fileTabs: panelSnapshot.fileTabs,
    setRightPanelOpen: panelState.setRightPanelOpen,
    setRightPanelExpanded: panelState.setRightPanelExpanded,
    openFileRequest,
  })

  const workspaceTargets = useDesktopPaneWorkspaceTargets({
    activeLocalHarnessSession: props.activeLocalHarnessSession,
    state: paneContext.state,
    services: paneContext.services,
    currentRuntimeTask: paneContext.currentRuntimeTask,
    currentProject: paneContext.currentProject,
    runtimeWork: paneContext.runtimeWork,
    currentRuntimeConversationSource: paneContext.currentRuntimeConversationSource,
    workbenchTitle: paneContext.workbenchTitle,
    workspaceProject: paneContext.workspaceProject,
    workspaceTarget: paneContext.workspaceTarget,
    paneProjectWork: paneContext.paneProjectWork,
    devices: paneContext.devices,
    selectedFileWorkspaceTargetKey: panelSnapshot.selectedFileWorkspaceTargetKey,
    selectedWorkspaceFile: panelSnapshot.selectedWorkspaceFile,
    bottomPanelOpenByKey,
    bottomPanelContexts,
    openFileRequest,
  })

  const deviceIdForTools =
    paneContext.currentRuntimeTask?.deviceId ?? workspaceTargets.activeDeviceId
  const paneModelDeviceId = paneContext.paneModelDeviceId
  const paneDeviceModels = paneContext.paneProjectChat.models
  const paneModelProviderInstances = paneContext.paneProjectChat.modelProviderInstances
  const paneModelCatalogLoading = Boolean(paneContext.paneProjectChat.modelDeviceCatalogLoading)
  const paneModelCatalogError = paneContext.paneProjectChat.modelDeviceCatalogError ?? null
  const refreshPaneModels = paneContext.paneProjectChat.refreshModels
  const nativeLocalDevice =
    !paneContext.currentProject && !paneContext.currentRuntimeTask
      ? findNativeLocalWorkbenchDevice(paneContext.devices, workspaceTargets.activeDeviceId)
      : null
  const activeDevice =
    nativeLocalDevice ?? findWorkbenchDevice(paneContext.devices, workspaceTargets.activeDeviceId)
  const usesLocalDevice = !deviceIdForTools || (activeDevice && !isRemoteTaskDevice(activeDevice))
  const localHarnessPreferences =
    paneContext.appPreferences?.preferences.localHarnesses ?? defaultLocalHarnessPreferences
  const { enabledLocalHarnesses, localHarnesses } = useLocalHarnessCatalog(
    props.pane.surface !== 'assistant',
    localHarnessPreferences,
    (toolMenuOpen && Boolean(usesLocalDevice)) ||
      harnessSessionPickerTarget !== null ||
      newChatLauncher !== 'conversation'
  )
  const configuredFallbackProviders = useMemo(() => {
    const matched = listRuntimeProviders().filter(
      provider =>
        provider.capabilities.supportsNativeCliFallback &&
        enabledLocalHarnesses.some(preference => preference.id === provider.id)
    )
    return matched.length > 0 ? matched : EMPTY_PROVIDERS
  }, [enabledLocalHarnesses])

  const localFallbackProviders = useMemo(() => {
    if (!usesLocalDevice || configuredFallbackProviders.length === 0) return EMPTY_PROVIDERS
    const matched = configuredFallbackProviders.filter(provider =>
      localHarnesses.some(harness => harness.id === provider.id && harness.installed)
    )
    return matched.length > 0 ? matched : EMPTY_PROVIDERS
  }, [usesLocalDevice, configuredFallbackProviders, localHarnesses])
  const currentRuntime =
    paneContext.runtimeTaskSummary?.runtime ?? paneContext.currentRuntimeTask?.runtime
  const currentProvider = findRuntimeProvider(currentRuntime)
  const canSwitchTools = !paneContext.currentRuntimeTask
  const conversationToolCatalog = useConversationToolCatalog(
    deviceIdForTools,
    paneContext.services.standInApi?.catalog,
    !paneModelDeviceId &&
      !paneModelProviderInstances &&
      (toolMenuOpen ||
        (paneContext.paneActive &&
          paneContext.paneVisible &&
          (canSwitchTools || Boolean(currentProvider?.capabilities.isInstanceBound)))),
    canSwitchTools
  )
  const providerInstances = paneModelProviderInstances ?? conversationToolCatalog.instances
  const { toolIndex, hasPreferredConversationTool } = useMemo(() => {
    const tools = conversationExecutionTools(
      paneDeviceModels,
      providerInstances ?? [],
      canSwitchTools
    )
    let hasPreferred = false
    if (canSwitchTools) {
      for (const tool of tools.values()) {
        if (tool.preferredModel) {
          hasPreferred = true
          break
        }
      }
    }
    for (const provider of localFallbackProviders) {
      if (!tools.has(provider.id)) {
        tools.set(provider.id, {
          id: provider.id,
          label: provider.label,
          runtime: provider.id,
          models: [],
          preferredModel: null,
        })
      }
    }
    return { toolIndex: tools, hasPreferredConversationTool: hasPreferred }
  }, [paneDeviceModels, providerInstances, localFallbackProviders, canSwitchTools])
  const nativeFallbackRuntimes = useMemo(() => {
    if (
      localFallbackProviders.length === 0 &&
      (usesLocalDevice || configuredFallbackProviders.length === 0)
    ) {
      return EMPTY_RUNTIME_IDS
    }
    const runtimes = new Set<RuntimeProviderId>()
    for (const provider of localFallbackProviders) {
      runtimes.add(provider.id)
    }
    if (!usesLocalDevice) {
      for (const provider of configuredFallbackProviders) {
        if (toolIndex.get(provider.id)?.available) {
          runtimes.add(provider.id)
        }
      }
    }
    return runtimes.size > 0 ? runtimes : EMPTY_RUNTIME_IDS
  }, [localFallbackProviders, usesLocalDevice, configuredFallbackProviders, toolIndex])
  const boundToolId = currentProvider?.modelPolicy.resolveToolIdForTask(
    paneContext.currentRuntimeTask,
    paneContext.runtimeTaskSummary
  )
  const {
    selectedToolId: pickerId,
    modelToolId,
    unavailable,
  } = useMemo(
    () =>
      conversationPickerIds(
        toolIndex,
        draftToolId,
        paneContext.paneModelChat.selectedModel,
        modelTool?.id,
        canSwitchTools
      ),
    [toolIndex, draftToolId, paneContext.paneModelChat.selectedModel, modelTool?.id, canSwitchTools]
  )
  const selectedToolId = boundToolId ?? pickerId
  const conversationTool = selectedToolId ? toolIndex.get(selectedToolId) : undefined
  const unavailableDraftTool =
    !paneContext.currentRuntimeTask &&
    Boolean(selectedToolId) &&
    (unavailable ||
      !conversationTool ||
      (conversationTool.available === false &&
        !nativeFallbackRuntimes.has(conversationTool.runtime)))
  const chooseConversationTool = (tool: ConversationExecutionTool) => {
    setNewChatLauncher(
      !tool.preferredModel && nativeFallbackRuntimes.has(tool.runtime)
        ? tool.runtime
        : 'conversation'
    )
    panelState.setCentralHarnessError(null)
    setToolChoice({ scope: paneContext.paneSession.scopeKey, id: tool.id })
    if (tool.id !== modelToolId && tool.preferredModel) {
      paneContext.paneModelChat.setSelectedModel(
        modelForNewChatToolSwitch(
          ownershipKey,
          paneContext.paneModelChat.selectedModel,
          tool,
          modelToolId
        )
      )
    }
  }
  const harnessActions = useDesktopPaneHarnessActions({
    captureScope: panelSession.captureScope,
    onLocalHarnessSessionStarted: props.onLocalHarnessSessionStarted,
    activeLocalHarnessSession: props.activeLocalHarnessSession,
    projectChat: paneContext.paneProjectChat,
    services: paneContext.services,
    t: paneContext.t,
    pickerOpen: harnessSessionPickerTarget !== null,
    setHarnessSessionPickerTarget,
    currentRuntimeTask: paneContext.currentRuntimeTask,
    currentProject: paneContext.currentProject,
    paneModelChat: paneContext.paneModelChat,
    newChatLauncher,
    localHarnessModelKeys,
    enabledLocalHarnesses,
    localHarnesses,
    centralHarnessStarting: panelSnapshot.centralHarnessStarting,
    setCentralHarnessStarting: panelState.setCentralHarnessStarting,
    centralHarnessError: panelSnapshot.centralHarnessError,
    setCentralHarnessError: panelState.setCentralHarnessError,
    setAdditionalHarnessError,
    defaultEmbeddedBrowserLabel: paneContext.defaultEmbeddedBrowserLabel,
    submitPaneInput: conversationActions.submitPaneInput,
    paneProjectWork: paneContext.paneProjectWork,
    centralHarnessRequestIdRef: panelSession.resources.centralHarnessRequestIdRef,
    ownershipKey,
    setRightPanelOpen: panelState.setRightPanelOpen,
    setRightPanelView: panelState.setRightPanelView,
    setRightPanelTabs: panelState.setRightPanelTabs,
    composerWorkspaceTarget: workspaceTargets.composerWorkspaceTarget,
    centralHarnessTargetDevice: workspaceTargets.centralHarnessTargetDevice,
    centralHarnessCwd: workspaceTargets.centralHarnessCwd,
    preferLocalWorkspaceTerminal: workspaceTargets.preferLocalWorkspaceTerminal,
    canPrepareHarnessWorktree: workspaceTargets.canPrepareHarnessWorktree,
  })

  useDOMEvent(
    'window',
    WORKBENCH_NEW_CHAT_FOCUS_EVENT,
    () => {
      panelSession.cancelHarnessLaunch()
      panelState.setCentralHarnessStarting(false)
      panelState.setCentralHarnessError(null)
      setNewChatLauncher('conversation')
    },
    { enabled: true, capture: false }
  )

  const rememberActiveBottomPanelContext = useCallback(() => {
    const context = panelSession.resources.activeBottomPanelContextRef.current
    setBottomPanelContexts(current => {
      const existingIndex = current.findIndex(item => item.key === context.key)
      if (existingIndex < 0) {
        return [...current, context]
      }
      if (current[existingIndex] === context) {
        return current
      }
      const next = [...current]
      next[existingIndex] = context
      return next
    })
  }, [panelSession.resources.activeBottomPanelContextRef])

  const paneMessages = paneContext.paneSession.messages
  const terminalMessages = useTerminalMessages(
    paneContext.paneSession,
    paneLayout.effectiveRightPanelTabs
  )
  const answeredRequestUserInputIds = paneContext.paneSession.answeredRequestUserInputIds
  const pendingRequestUserInputCandidate = useMemo(
    () => pendingRequestUserInputPayload(paneMessages, answeredRequestUserInputIds),
    [paneMessages, answeredRequestUserInputIds]
  )
  const pendingRequestExpired = useDeadlineExpired(
    pendingRequestUserInputCandidate?.expiresAtUnixMs
  )
  const pendingRequestUserInput = pendingRequestExpired ? null : pendingRequestUserInputCandidate
  const hasPendingQuestion = Boolean(pendingRequestUserInput)
  const [draftEditorOverride, setDraftEditorOverride] = useState<boolean | null>(null)
  const bindDraftEditor = useCallback(
    (ready: boolean | null) => {
      // A question replaces the ordinary draft unless a mounted editor reports otherwise.
      setDraftEditorOverride(ready === true && !hasPendingQuestion ? null : ready)
    },
    [hasPendingQuestion]
  )
  // Expansion unmounts the main composer, but an open sequence draft survives it.
  const expandedSequenceOpen = useSequenceDraftOpen(
    paneLayout.temporaryChatExpanded ? paneContext.paneSession.draftStore : undefined,
    paneContext.paneSession.scopeKey
  )
  const selectedAssistantPlanContent = findSelectedAssistantPlanContent(
    paneMessages,
    panelSnapshot.selectedAssistantPlan
  )
  const rightPanelPlanContent =
    selectedAssistantPlanContent ?? panelSnapshot.selectedAssistantPlan?.fallbackContent ?? null
  const paneQueuedMessages = paneContext.paneSession.queuedMessages
  const paneGuidanceMessages = paneContext.paneSession.guidanceMessages
  const paneIsBusy = paneContext.paneSession.status.isBusy
  const latestPreviousTurnSubtaskId = useMemo(() => {
    const index = lastHistoryIndex(
      paneMessages,
      message => Boolean(message.fileChanges) && typeof message.subtaskId === 'string'
    )
    return index < 0 ? null : (paneMessages[index].subtaskId ?? null)
  }, [paneMessages])

  const [modelSelectorOpenSignal, setModelSelectorOpenSignal] = useState(0)
  const retryFailedMessage = paneContext.paneSession.retryFailedMessage
  const [projectMenuOpenSignal, setProjectMenuOpenSignal] = useState(0)
  const [projectMenuAnchorElement, setProjectMenuAnchorElement] =
    useState<HTMLButtonElement | null>(null)
  const hasConversation = paneMessages.length > 0 || Boolean(paneContext.currentRuntimeTask)
  const isCreatingWorktree = isWorktreeCreationPending(
    paneContext.runtimeTaskSummary,
    paneContext.paneSession.status.sendPhase,
    paneContext.paneSession.status.workspaceCreationKind
  )
  const hasMainBackground = Boolean(
    paneContext.background.imagePath && paneContext.background.inMain
  )
  const activeDeviceSupportsGoal = Boolean(activeDevice && isClaudeCodeDevice(activeDevice))
  const resolvedCurrentProvider = resolveRuntimeProvider(currentRuntime)
  const currentRuntimeSupportsGoal = resolvedCurrentProvider.capabilities.supportsGoal
  const currentRuntimeTaskSupportsGoal = Boolean(
    paneContext.currentRuntimeTask && currentRuntimeSupportsGoal && activeDeviceSupportsGoal
  )
  const messageEditPolicy = paneContext.currentRuntimeTask
    ? resolvedCurrentProvider.conversationPolicy.resolveMessageEditPolicy(
        paneContext.currentRuntimeTask,
        paneContext.runtimeTaskSummary
      )
    : { kind: 'none' as const }
  const editableTurnId = messageEditPolicy.kind === 'turn' ? messageEditPolicy.turnId : undefined
  const canEditTurnMessage = useCallback(
    (message: { turnId?: string | null; subtaskId?: string | null }) =>
      editableTurnId === (message.turnId ?? message.subtaskId),
    [editableTurnId]
  )
  const canEditLastUserMessage =
    Boolean(
      paneContext.currentRuntimeTask &&
      activeDeviceSupportsGoal &&
      activeDevice?.device_type !== 'app' &&
      !paneContext.paneSession.status.isBusy
    ) &&
    (messageEditPolicy.kind === 'all' || (messageEditPolicy.kind === 'turn' && canEditTurnMessage))
  const { activeNewChatLauncher } = harnessActions
  const activeNewChatRuntime =
    activeNewChatLauncher === 'conversation' ? conversationTool?.runtime : activeNewChatLauncher
  const requiresConversationToolSelection =
    canSwitchTools &&
    activeNewChatLauncher === 'conversation' &&
    (!selectedToolId || unavailableDraftTool)
  const showToolRequiredModelOverride =
    requiresConversationToolSelection &&
    (hasPreferredConversationTool || nativeFallbackRuntimes.size > 0)
  const composerSupportsGoal = paneContext.currentRuntimeTask
    ? currentRuntimeTaskSupportsGoal
    : supportsRuntimeCapability(activeNewChatRuntime, 'supportsGoal') && activeDeviceSupportsGoal
  const activeDeviceUnavailable =
    Boolean(workspaceTargets.activeDeviceId) && !isWorkbenchDeviceOnline(activeDevice)
  const showConversationDeviceBanner =
    Boolean(workspaceTargets.activeDeviceId) && (!activeDevice || activeDevice.status === 'offline')
  const activeDeviceVersionUnsupported = Boolean(
    activeDevice && isDeviceBelowWeWorkVersion(activeDevice)
  )
  const noStandaloneCompatibleDevice =
    !paneContext.currentProject &&
    !paneContext.currentRuntimeTask &&
    !workspaceTargets.activeDeviceId &&
    !paneContext.devices.some(
      device => isWorkbenchDeviceOnline(device) && isWeWorkCompatibleDevice(device)
    )
  const composerDisabled =
    activeDeviceUnavailable || activeDeviceVersionUnsupported || noStandaloneCompatibleDevice
  const composerDisabledReason = activeDeviceUnavailable
    ? paneContext.t('workbench.device_status_active_unavailable', {
        device:
          getWorkbenchDeviceUnavailableDisplayName(activeDevice) ||
          paneContext.t('workbench.current_device', '当前设备'),
      })
    : activeDeviceVersionUnsupported
      ? paneContext.t(
          activeDevice && isCloudDevice(activeDevice)
            ? 'workbench.device_status_cloud_version_required'
            : 'workbench.device_status_active_upgrade_required',
          {
            device:
              activeDevice?.name ||
              workspaceTargets.activeDeviceId ||
              paneContext.t('workbench.project_device'),
            version: WEWORK_MIN_EXECUTOR_VERSION,
          }
        )
      : noStandaloneCompatibleDevice
        ? paneContext.t('workbench.device_status_no_online_device')
        : undefined
  const inlineComposerDisabledReason = showConversationDeviceBanner
    ? undefined
    : composerDisabledReason
  const retryFailedMessageAfterModelSelect = useCallback(() => {
    const message = panelSession.takePendingModelRetry()
    if (!message) return
    panelSession.clearPendingModelRetry()
    queueMicrotask(() => {
      void retryFailedMessage(message)
    })
  }, [panelSession, retryFailedMessage])
  const fallbackSelectedModel =
    currentProvider?.modelPolicy.resolveFallbackSelectedModel(
      paneContext.paneModelChat.activeModel
    ) ?? null
  const remoteModelEmptyState = useMemo(
    () =>
      paneModelDeviceId ? (
        <RemoteDeviceModelEmptyState
          loading={paneModelCatalogLoading}
          error={paneModelCatalogError}
          onRetry={refreshPaneModels}
        />
      ) : undefined,
    [paneModelCatalogError, paneModelCatalogLoading, paneModelDeviceId, refreshPaneModels]
  )
  const remoteModelCatalogNotice = useMemo(
    () =>
      paneModelDeviceId && paneModelCatalogError && !paneModelCatalogLoading ? (
        <RemoteDeviceModelEmptyState
          compact
          loading={false}
          error={paneModelCatalogError}
          onRetry={refreshPaneModels}
        />
      ) : undefined,
    [paneModelCatalogError, paneModelCatalogLoading, paneModelDeviceId, refreshPaneModels]
  )
  const retryBillingCatalog =
    boundToolId && conversationToolCatalog.failed
      ? conversationToolCatalog.refreshInventory
      : undefined
  const composerControls = useMemo<ProjectChatControls>(
    () => ({
      ...paneContext.paneModelChat,
      models: paneDeviceModels,
      ...(selectedToolId
        ? {
            models: unavailableDraftTool ? [] : (conversationTool?.models ?? []),
            selectedModel: unavailableDraftTool
              ? null
              : modelToolId === selectedToolId
                ? paneContext.paneModelChat.selectedModel
                : fallbackSelectedModel,
          }
        : {}),
      modelSelectorEmptyState: remoteModelEmptyState,
      modelSelectorCatalogNotice: remoteModelCatalogNotice,
      scopeKey: paneContext.paneSession.scopeKey,
      attachments: paneContext.paneSession.attachments,
      uploadingFiles: paneContext.paneSession.uploadingFiles,
      errors: paneContext.paneSession.attachmentErrors,
      dismissAttachmentError: paneContext.paneSession.dismissAttachmentError,
      handleFileSelect: paneContext.paneSession.handleFileSelect,
      removeAttachment: paneContext.paneSession.removeAttachment,
      modelSelectorOpenSignal,
      setSelectedModel: model => {
        paneContext.paneModelChat.setSelectedModel(model)
        if (model) retryFailedMessageAfterModelSelect()
      },
      setSelectedModelAndOptions: paneContext.paneModelChat.setSelectedModelAndOptions
        ? (model, options) => {
            paneContext.paneModelChat.setSelectedModelAndOptions?.(model, options)
            retryFailedMessageAfterModelSelect()
          }
        : undefined,
      onModelSelectorOpenChange: (open, closeReason) => {
        if (open) retryBillingCatalog?.()
        paneContext.paneModelChat.onModelSelectorOpenChange?.(open, closeReason)
        if (!open && closeReason !== 'selection') panelSession.clearPendingModelRetry()
      },
      onRefineTrialPrompt: paneContext.refinePluginTrialPrompt,
    }),
    [
      paneContext.paneModelChat,
      paneDeviceModels,
      modelToolId,
      selectedToolId,
      fallbackSelectedModel,
      conversationTool?.models,
      unavailableDraftTool,
      remoteModelEmptyState,
      remoteModelCatalogNotice,
      paneContext.paneSession.scopeKey,
      paneContext.paneSession.attachments,
      paneContext.paneSession.uploadingFiles,
      paneContext.paneSession.attachmentErrors,
      paneContext.paneSession.dismissAttachmentError,
      paneContext.paneSession.handleFileSelect,
      paneContext.paneSession.removeAttachment,
      paneContext.refinePluginTrialPrompt,
      modelSelectorOpenSignal,
      retryFailedMessageAfterModelSelect,
      retryBillingCatalog,
      panelSession,
    ]
  )
  const projectChatWithModelSelectorSignal = useAntigravityBillingPicker(
    composerControls,
    toolIndex,
    boundToolId,
    paneContext.currentRuntimeTask,
    paneContext.runtimeTaskSummary?.runtimeHandle ?? paneContext.currentRuntimeTask?.runtimeHandle,
    paneDeviceModels,
    conversationToolCatalog.useAppKey,
    conversationToolCatalog.billingReady
  )
  const branchNameApi = paneContext.services?.branchNameApi
  const composerWorkspaceDeviceId = workspaceTargets.composerWorkspaceTarget?.deviceId
  const { paneModelChat, t: translate } = paneContext
  const attachmentScope = paneContext.paneSession.scopeKey
  const { getAttachmentForScope } = paneContext.projectChat
  const getDraftAttachment = useCallback(
    (id: number) => getAttachmentForScope(attachmentScope, id),
    [attachmentScope, getAttachmentForScope]
  )
  const preferences = paneContext.appPreferences?.preferences
  const branchDeviceId = paneContext.currentRuntimeTask?.deviceId ?? composerWorkspaceDeviceId
  const generateBranchName = useCallback(
    async (sourceText: string) => {
      if (!branchNameApi) {
        throw new Error(translate('workbench.environment_branch_generate_failed'))
      }
      const selectedModel =
        paneModelChat.getSelectedModel?.() ??
        paneModelChat.selectedModel ??
        resolveAutomaticModel(paneModelChat.models)
      const selectedOptions =
        paneModelChat.getSelectedModelOptions?.() ?? paneModelChat.selectedModelOptions
      const executionModel = selectedModelExecutionFields(selectedModel, selectedOptions)
      const generationModel =
        titleModelForGeneration(preferences, paneModelChat.models, executionModel) ??
        (executionModel.modelId
          ? {
              modelId: executionModel.modelId,
              modelType: executionModel.modelType,
              modelOptions: executionModel.modelOptions,
            }
          : null)
      console.info('[Wework] Branch name generation model resolved', {
        selectedModel: selectedModel?.name ?? null,
        configuredTitleModel: preferences?.friendlyTaskTitleModel?.modelName ?? null,
        generationModel: generationModel?.modelId ?? null,
        availableModelCount: paneModelChat.models.length,
      })
      if (!generationModel) {
        throw new Error(translate('workbench.environment_branch_generate_model_unavailable'))
      }
      return branchNameApi.generateBranchName({
        sourceText,
        deviceId: branchDeviceId,
        ...generationModel,
      })
    },
    [branchNameApi, branchDeviceId, paneModelChat, preferences, translate]
  )
  const emptyProjectWork = {
    ...paneContext.paneProjectWork,
    projectMenuOpenSignal,
    projectMenuAnchorElement,
  }
  const popoutComposerPlaceholder = getPopoutComposerPlaceholder(
    paneContext.currentProject?.name,
    paneContext.paneProjectWork.executionMode
  )
  const selectTaskSuggestion = useCallback(
    (prompt: string) => {
      paneContext.paneSession.replaceInput(prompt)
    },
    [paneContext.paneSession]
  )

  const browserActions = useDesktopPaneBrowserActions({
    services: paneContext.services,
    workspaceTabId: paneContext.workspaceTabId,
    t: paneContext.t,
    defaultEmbeddedBrowserLabel: paneContext.defaultEmbeddedBrowserLabel,
    browserStatesRef: panelSession.resources.browserStatesRef,
    allocateBrowserTab: panelSession.allocateBrowserTab,
    smartAppDevelopmentPreviewRequestsRef:
      panelSession.resources.smartAppDevelopmentPreviewRequestsRef,
    rightPanelView: panelSnapshot.rightPanelView,
    setRightPanelOpen: panelState.setRightPanelOpen,
    setRightPanelView: panelState.setRightPanelView,
    setRightPanelTabs: panelState.setRightPanelTabs,
    setBrowserStates: panelState.setBrowserStates,
    getHarnessModelOptions: harnessActions.getHarnessModelOptions,
  })

  useDOMEvent(
    'window',
    WORKSPACE_TABS_CLOSED_EVENT,
    (event: CustomEvent<WorkspaceTabsClosedEventDetail>) =>
      panelSession.closeWorkspaceTabs(new Set(event.detail?.tabIds ?? [])),
    { enabled: true, capture: false }
  )

  useDOMEvent(
    'window',
    'keydown',
    (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !isConversationPasteShortcut(event)) {
        return
      }
      const conversationSurface = paneLayout.conversationSurfaceRef.current
      if (!conversationSurface) return
      const activeElement = document.activeElement
      if (isEditableShortcutTarget(activeElement)) return
      if (
        activeElement &&
        activeElement !== document.body &&
        activeElement !== document.documentElement &&
        !conversationSurface.contains(activeElement)
      ) {
        return
      }
      conversationSurface
        .querySelector<HTMLElement>('[data-testid="chat-message-input"][contenteditable="true"]')
        ?.focus({ preventScroll: true })
    },
    {
      enabled:
        hasConversation &&
        paneContext.paneActive &&
        paneContext.paneVisible &&
        props.workbenchVisible,
      capture: false,
    }
  )

  const panelActions = useDesktopPanePanelActions({
    workbenchVisible: props.workbenchVisible,
    onPaneResourceRetained: props.onPaneResourceRetained,
    onLocalHarnessSessionClose: props.onLocalHarnessSessionClose,
    paneActive: paneContext.paneActive,
    paneVisible: paneContext.paneVisible,
    services: paneContext.services,
    workspaceTabId: paneContext.workspaceTabId,
    t: paneContext.t,
    currentRuntimeTask: paneContext.currentRuntimeTask,
    currentProject: paneContext.currentProject,
    paneKey: paneContext.paneKey,
    currentRuntimeConversationSource: paneContext.currentRuntimeConversationSource,
    issueExecutionReadOnly: paneContext.issueExecutionReadOnly,
    runtimeWorkApi: paneContext.runtimeWorkApi,
    questionPanels,
    rightPanelExtensionTabsRef: panelSession.resources.rightPanelExtensionTabsRef,
    browserStatesRef: panelSession.resources.browserStatesRef,
    restoreEnvironmentInfoAfterSubagentsRef:
      panelSession.resources.restoreEnvironmentInfoAfterSubagentsRef,
    allocateTerminalTab: panelSession.allocateTerminalTab,
    allocateChatTab: panelSession.allocateChatTab,
    smartAppDevelopmentPreviewRequestsRef:
      panelSession.resources.smartAppDevelopmentPreviewRequestsRef,
    temporaryChatInitialInputsRef: panelSession.resources.temporaryChatInitialInputsRef,
    removeRightPanelTab: panelSession.removeRightPanelTab,
    removeBrowserTabs: panelSession.removeBrowserTabs,
    setRightPanelOpen: panelState.setRightPanelOpen,
    setRightPanelExpanded: panelState.setRightPanelExpanded,
    setRightPanelView: panelState.setRightPanelView,
    setRightPanelTabs: panelState.setRightPanelTabs,
    setSelectedAssistantPlan: panelState.setSelectedAssistantPlan,
    setSelectedSubagentActivityId: panelState.setSelectedSubagentActivityId,
    setRightPanelExtensionTabs: panelState.setRightPanelExtensionTabs,
    setTemporaryChatAddresses: panelState.setTemporaryChatAddresses,
    setFileTabs: panelState.setFileTabs,
    popClosedBrowserTab: panelState.popClosedBrowserTab,
    toggleBrowserTabPinned: panelState.toggleBrowserTabPinned,
    draftStore: paneContext.paneSession.draftStore,
    draftScope: paneContext.paneSession.scopeKey,
    onDraftEdit: paneContext.paneSession.onDraftEdit,
    setBottomPanelOpenByKey,
    setOpenFileRequest,
    rightWorkspacePanelRef: paneLayout.rightWorkspacePanelRef,
    environmentInfoDocked: paneLayout.environmentInfoDocked,
    environmentInfoOpen: paneLayout.environmentInfoOpen,
    setEnvironmentInfoOpen: paneLayout.setEnvironmentInfoOpen,
    effectiveRightPanelTabs: paneLayout.effectiveRightPanelTabs,
    workspacePanelTarget: workspaceTargets.workspacePanelTarget,
    workspacePanelPrefersLocalTerminal:
      workspaceTargets.activeBottomPanelContext.preferLocalTerminal ?? false,
    bottomPanelOpen: workspaceTargets.bottomPanelOpen,
    bottomPanelWorkspaceKey: workspaceTargets.bottomPanelWorkspaceKey,
    rememberActiveBottomPanelContext,
    paneMessages: terminalMessages,
    updateBrowserState: browserActions.updateBrowserState,
    syncActiveEmbeddedBrowserLabel: browserActions.syncActiveEmbeddedBrowserLabel,
    openBrowserTab: browserActions.openBrowserTab,
    closeSmartAppDevelopmentPreviewBrowser: browserActions.closeSmartAppDevelopmentPreviewBrowser,
    loadSmartAppDevelopmentPreview: browserActions.loadSmartAppDevelopmentPreview,
  })

  const { openRightPanelTab, closeRightPanelTab, navigateRightWorkspace, selectRightPanelTab } =
    panelActions
  const onBrowserPanelRequest = useCallback(
    (tab: RightWorkspaceBrowserTab, visible: boolean, nativeLabel: string) => {
      const { rightPanelOpen, rightPanelView } = panelState.getSnapshot()
      if (rightPanelView === tab) {
        if (rightPanelOpen !== visible) panelState.setRightPanelOpen(visible)
      } else if (visible) {
        navigateRightWorkspace(() => {
          // A pending file edit can defer selection until after this guest closes.
          if (panelState.getSnapshot().browserStates[tab]?.nativeLabel === nativeLabel) {
            selectRightPanelTab(tab)
          }
        })
      }
    },
    [navigateRightWorkspace, panelState, selectRightPanelTab]
  )
  const closePanelTab = useCallback<typeof closeRightPanelTab>(
    (tab, closedNativeLabel) => {
      if (tab === 'work-item') setIssueSelection(null)
      return closeRightPanelTab(tab, closedNativeLabel)
    },
    [closeRightPanelTab]
  )
  const openCloudIssue = useCallback(
    (issue: CloudIssueAddress) => {
      navigateRightWorkspace(() => {
        setIssueSelection({ scope: issueScope, issue })
        openRightPanelTab('work-item')
      })
    },
    [issueScope, navigateRightWorkspace, openRightPanelTab, setIssueSelection]
  )
  const boundIssueOpen =
    workItemContextAvailable &&
    !referencedCloudIssue &&
    panelSnapshot.rightPanelOpen &&
    panelSnapshot.rightPanelView === 'work-item'
  const toggleBoundIssuePanel = useCallback(() => {
    if (boundIssueOpen) {
      panelState.setRightPanelExpanded(false)
      panelState.setRightPanelOpen(false)
      return
    }
    navigateRightWorkspace(() => {
      setIssueSelection(null)
      openRightPanelTab('work-item')
    })
  }, [boundIssueOpen, panelState, navigateRightWorkspace, openRightPanelTab, setIssueSelection])

  const workspaceLaunchDeviceId = workspaceTargets.composerWorkspaceTarget?.deviceId
  const workspaceLaunchPath = workspaceTargets.composerWorkspaceTarget?.path
  const projectSpaceContext = useDesktopPaneProjectGuide(
    paneContext,
    toggleBoundIssuePanel,
    boundIssueOpen
  )
  const fileActions = useDesktopPaneFileActions({
    captureScope: panelSession.captureScope,
    loadTurnFileChangesDiff: paneContext.loadTurnFileChangesDiff,
    getDeviceHomeDirectory: paneContext.getDeviceHomeDirectory,
    deviceApi: paneContext.deviceApi,
    t: paneContext.t,
    tChat: paneContext.tChat,
    currentRuntimeTask: paneContext.currentRuntimeTask,
    setFileOpenError,
    workspaceProject: paneContext.workspaceProject,
    workspaceTarget: paneContext.workspaceTarget,
    environmentInfo: paneContext.environmentInfo,
    refreshEnvironmentInfo: paneContext.refreshEnvironmentInfo,
    loadEnvironmentDiff: paneContext.loadEnvironmentDiff,
    devices: paneContext.devices,
    paneMessagesRef: panelSession.resources.paneMessagesRef,
    nextReviewRequest: panelSession.nextReviewRequest,
    isReviewRequestCurrent: panelSession.isReviewRequestCurrent,
    previousTurnReviewRef: panelSession.resources.previousTurnReviewRef,
    rightPanelOpen: panelSnapshot.rightPanelOpen,
    rightPanelView: panelSnapshot.rightPanelView,
    rightPanelTabs: panelSnapshot.rightPanelTabs,
    selectedWorkspaceFile: panelSnapshot.selectedWorkspaceFile,
    reviewState: panelSnapshot.reviewState,
    setSelectedFileWorkspaceTargetKey: panelState.setSelectedFileWorkspaceTargetKey,
    setSelectedWorkspaceFile: panelState.setSelectedWorkspaceFile,
    setFileTabs: panelState.setFileTabs,
    setReviewState: panelState.setReviewState,
    setOpenFileRequest,
    hasPreviousTurnReview,
    canBrowseFiles: paneLayout.canBrowseFiles,
    effectiveWorkspaceTarget: workspaceTargets.effectiveWorkspaceTarget,
    fileWorkspaceTargets: workspaceTargets.fileWorkspaceTargets,
    fileWorkspaceTarget: workspaceTargets.fileWorkspaceTarget,
    latestPreviousTurnSubtaskId,
    openRightPanelTab: panelActions.openRightPanelTab,
  })

  useRightWorkspaceShortcuts({
    active: paneContext.paneActive && paneContext.paneVisible && props.workbenchVisible,
    canOpenReview: Boolean(paneContext.loadEnvironmentDiff && paneContext.workspaceTarget),
    allowTemporaryChat: paneLayout.temporaryChatAvailable,
    canBrowseFiles: paneLayout.canBrowseFiles,
    onNavigate: panelActions.navigateRightWorkspace,
    onSelectReview: fileActions.selectReviewView,
    onSelectBrowser: browserActions.selectBrowserView,
    onReopenBrowserTab:
      panelSnapshot.closedBrowserTabs.length > 0 ? panelActions.reopenClosedBrowserTab : undefined,
    onToggleBrowserPanel: () => {
      const { rightPanelOpen, rightPanelView } = panelState.getSnapshot()
      if (rightPanelOpen) panelActions.toggleRightPanel()
      else if (isRightWorkspaceBrowserTab(rightPanelView)) panelState.setRightPanelOpen(true)
      else browserActions.selectBrowserView()
    },
    onSelectChat: panelActions.selectChatView,
    onSelectFiles: fileActions.selectFilesView,
  })

  const {
    pauseCurrentResponse: pauseCurrentResponseAction,
    compactContext: compactContextAction,
    setCurrentGoal: setCurrentGoalAction,
    pauseCurrentGoal: pauseCurrentGoalAction,
    resumeCurrentGoal: resumeCurrentGoalAction,
    clearCurrentGoal: clearCurrentGoalAction,
  } = paneContext.paneSession
  const pauseCurrentResponse = useCallback(
    () => void pauseCurrentResponseAction(),
    [pauseCurrentResponseAction]
  )
  const compactCurrentContext = useCallback(
    () => void compactContextAction(),
    [compactContextAction]
  )
  const setCurrentGoal = useCallback(() => void setCurrentGoalAction(), [setCurrentGoalAction])
  const {
    eventCancellationUnsupported,
    refreshCurrentEventSubscription,
    cancelCurrentEventSubscription,
    eventSubscriptionScope,
  } = useDesktopPaneConnectionEvents({
    activeDevice,
    activeDeviceUnavailable,
    deviceApi: paneContext.deviceApi,
    currentRuntimeTask: paneContext.currentRuntimeTask,
    t: paneContext.t,
  })
  const pauseCurrentGoal = useCallback(
    () => void pauseCurrentGoalAction(),
    [pauseCurrentGoalAction]
  )
  const resumeCurrentGoal = useCallback(
    () => void resumeCurrentGoalAction(),
    [resumeCurrentGoalAction]
  )
  const clearCurrentGoal = useCallback(
    () => void clearCurrentGoalAction(),
    [clearCurrentGoalAction]
  )

  useDOMEvent<CustomEvent<'right' | 'bottom'>>(
    'window',
    WEWORK_TOGGLE_WORKSPACE_PANEL_EVENT,
    event => {
      if (event.detail === 'right') panelActions.toggleRightPanel()
      else if (event.detail === 'bottom' && props.pane.surface !== 'assistant')
        panelActions.toggleBottomPanel()
    },
    { enabled: paneContext.paneActive && paneContext.paneVisible && props.workbenchVisible }
  )

  return {
    ...panelSession.resources,
    observeInteractionView: panelSession.observeInteractionView,
    activeDeviceUnavailable,
    eventCancellationUnsupported,
    refreshCurrentEventSubscription,
    cancelCurrentEventSubscription,
    eventSubscriptionScope,
    ...paneLayout,
    ...panelActions,
    bindDraftEditor,
    addSelectionToConversation:
      !paneContext.issueExecutionReadOnly &&
      !composerDisabled &&
      !isCreatingWorktree &&
      (hasConversation || !panelSnapshot.centralHarnessStarting) &&
      !expandedSequenceOpen &&
      (draftEditorOverride ?? !hasPendingQuestion)
        ? panelActions.addSelectionToConversation
        : undefined,
    closeRightPanelTab: closePanelTab,
    openCloudIssue,
    referencedCloudIssue,
    ...paneContext,
    ...conversationActions,
    ...panelSnapshot,
    ...workspaceTargets,
    ...harnessActions,
    activeNewChatRuntime,
    conversationToolLabel: unavailableDraftTool
      ? undefined
      : conversationExecutionToolLabel(selectedToolId, conversationTool, modelTool),
    toolSetup:
      canSwitchTools && toolMenuOpen && usesLocalDevice
        ? conversationToolSetup(toolIndex)
        : undefined,
    conversationTools: canSwitchTools && toolMenuOpen ? [...toolIndex.values()] : [],
    selectedToolId,
    chooseConversationTool,
    nativeFallbackRuntimes,
    conversationToolCatalogError: conversationToolCatalog.failed,
    retryConversationToolCatalog: conversationToolCatalog.reload,
    setToolMenuOpen(open: boolean) {
      setMenuOpen(open)
      if (
        open &&
        (conversationToolCatalog.failed ||
          (usesLocalDevice && conversationToolSetup(toolIndex).claudeCode))
      ) {
        conversationToolCatalog.refreshInventory?.()
      }
    },
    requiresConversationToolSelection,
    showToolRequiredModelOverride,
    selectedConversationToolUnavailable: Boolean(
      requiresConversationToolSelection ||
      (canSwitchTools &&
        activeNewChatLauncher === 'conversation' &&
        selectedToolId &&
        (!conversationTool?.preferredModel || modelToolId !== selectedToolId))
    ),
    ...browserActions,
    onBrowserPanelRequest,
    ...fileActions,
    retargetFileTab: panelState.retargetFileTab,
    workbenchVisible: props.workbenchVisible,
    sidebarCollapsed: props.sidebarCollapsed,
    sidebarResizing: props.sidebarResizing ?? false,
    presentation: props.presentation,
    workspaceSessionApi: props.workspaceSessionApi,
    localHarnessSessions: props.localHarnessSessions,
    activeLocalHarnessSession: props.activeLocalHarnessSession,
    onLocalHarnessSessionClose: props.onLocalHarnessSessionClose,
    onLocalHarnessSessionExit: props.onLocalHarnessSessionExit,
    harnessSessionPickerTarget,
    setHarnessSessionPickerTarget,
    turnNavigationPortalTarget,
    setTurnNavigationPortalTarget,
    setLocalHarnessModelKeys,
    localHarnessPreferences,
    enabledLocalHarnesses,
    localHarnesses,
    centralHarnessStarting: panelSnapshot.centralHarnessStarting,
    centralHarnessError: panelSnapshot.centralHarnessError,
    setCentralHarnessError: panelState.setCentralHarnessError,
    fileOpenError,
    setFileOpenError,
    additionalHarnessError,
    setAdditionalHarnessError,
    pendingSupervisorConfig,
    supervisorDialogScopeKey,
    setSupervisorDialogTaskKey,
    supervisorDialogOpen,
    supervisorFeatureAvailable,
    browserTransferSourceLabels,
    setRightPanelExpanded: panelState.setRightPanelExpanded,
    setSelectedSubagentActivityId: panelState.setSelectedSubagentActivityId,
    setTemporaryChatAddresses: panelState.setTemporaryChatAddresses,
    setFileWorkspaceDirty: panelState.setFileWorkspaceDirty,
    subagentOverview,
    selectedSubagentBlock,
    selectedSubagentTranscript,
    bottomPanelOpenByKey,
    openFileRequest,
    getDraftAttachment,
    forkDialogOpen,
    setForkDialogOpen,
    setHasPreviousTurnReview,
    pendingRequestUserInput,
    rightPanelPlanContent,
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
    currentRuntimeProvider: resolvedCurrentProvider,
    canEditLastUserMessage,
    composerSupportsGoal,
    showConversationDeviceBanner,
    noStandaloneCompatibleDevice,
    composerDisabled,
    inlineComposerDisabledReason,
    paneDeviceModels,
    projectChatWithModelSelectorSignal,
    emptyProjectWork,
    popoutComposerPlaceholder,
    selectTaskSuggestion,
    projectSpaceContext,
    canLaunchParallelTasks: Boolean(props.onParallelTasksReady),
    pauseCurrentResponse,
    compactCurrentContext,
    setCurrentGoal,
    pauseCurrentGoal,
    resumeCurrentGoal,
    clearCurrentGoal,
    onSidebarCollapsedChange: props.onSidebarCollapsedChange,
    branchNameApi,
    generateBranchName,
  }
}
