import type { ProjectEditingSave } from '@/lib/project-editing-save'
import type { RuntimeProjectUpdate } from '@/lib/runtime-project-update'
import type { HarnessAppLaunchRequest } from '@/features/harness-apps/harnessAppLaunchActor'
import type { EnvironmentDiffMode, EnvironmentInfoLoadOptions } from '@/api/environment'
import type { PersonalHomeTaskDraftStore } from '../todo/personalHomeTaskDrafts'
import type { ModelSelectorCloseReason } from '@wegent/collaboration/controls/model-selector-types'
import type { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle'
import type { ModelSelectionDiagnostics } from './modelSelectionDiagnostics'
import type {
  Attachment,
  CloneGitRepositoryInput,
  CreatedRuntimeProject,
  CreateGitWorkspaceProjectRequest,
  CreateProjectRequest,
  DeleteDeviceWorkspaceRequest,
  DeviceWorkspacePrepareRequest,
  DeviceWorkspacePrepareResponse,
  GitBranch,
  GitRepoInfo,
  LocalDeviceApp,
  IMPrivateSessionListResponse,
  LocalDeviceSkill,
  MultiAttachmentUploadState,
  ModelOptions,
  ModelSelectionConfig,
  ModelType,
  PluginPathComponent,
  ProjectExecutionMode,
  RuntimeContextUsage,
  ProjectWithTasks,
  RuntimeGoalClearResponse,
  RuntimeGoalCreateInput,
  RuntimeAdditionalContext,
  RuntimeGoalGetResponse,
  RuntimeGoalSetRequest,
  RuntimeGoalSetResponse,
  RuntimeGuidanceRequest,
  RuntimeGlobalIMNotificationUpdateRequest,
  RuntimeRollbackRequest,
  RuntimeIMNotificationSettingsResponse,
  RuntimeName,
  RuntimeSendRequest,
  RuntimeSendResponse,
  RuntimeSupervisorCreateInput,
  RuntimeTaskAddress,
  RuntimeProjectWork,
  RuntimeTaskSummary,
  RuntimeTranscriptSearchResponse,
  RuntimeTaskQueueReorderRequest,
  RuntimeTaskCreateRequest,
  RuntimeTaskForkTarget,
  RuntimeProjectAppearanceRequest,
  RuntimeProjectPinRequest,
  RuntimeProjectReorderRequest,
  RuntimeProjectTaskReorderRequest,
  RuntimeTaskPinRequest,
  RuntimeTaskIMNotificationSubscriptionRequest,
  RuntimeTaskIMNotificationSubscriptionResponse,
  RuntimeWorkSearchRequest,
  RuntimeWorkSearchResponse,
  SkillRef,
  TurnFileChangesSummary,
  UnifiedModel,
  UnifiedSkill,
  User,
  UserPreferences,
} from '@/types/api'
import type { WorkbenchWorkspaceLaunchOptions } from './workspaceLaunchRequest'
import type { DeviceUpgradeState } from '@/types/device-events'
import type { EnvironmentInfo } from '@/types/environment'
import type { CodeCommentContext, WorkspaceFileApi, WorkspaceTarget } from '@/types/workspace-files'
import type {
  CloudWorkStatus,
  RuntimeTranscriptLoader,
  WorkbenchMessage,
  WorkbenchState,
} from '@/types/workbench'
import type { ReactNode } from 'react'
import type { RuntimeTaskStreamHandlers } from './runtimePaneMessages'
import type { WorkbenchServices } from './workbenchServices'

export type ProjectMutationOptions = {
  refreshWorkLists?: boolean
}

export interface WorkbenchSelectionOptions {
  navigate?: boolean
}

// A sidebar can belong to a different tab from the composer it opens.
export type ProjectInventory = Pick<WorkbenchState, 'projects' | 'runtimeWork'>

export type ArchiveRuntimeTaskOptions = {
  force?: boolean
}

export type ConfirmedProjectArchive = {
  verifyOwner(): void
  work: RuntimeProjectWork
  cloudTasks: ReadonlySet<string>
}

export type ArchiveRuntimeTaskResult = {
  status: 'archived' | 'dirty_worktree' | 'failed'
}

export type RefreshWorkLists = (options?: {
  priority?: 'foreground'
  onRuntimeWorkRefreshed?: () => void
  syncCloud?: boolean
  refreshDevices?: boolean | { unlessOnline: string }
  unarchivedTasks?: RuntimeTaskAddress[]
}) => Promise<void>

export type ArchiveRuntimeConversationsResult = ArchiveRuntimeTaskResult

export interface RuntimeAttachmentTransport {
  attachmentIds: number[]
  attachments: Attachment[]
}

export interface RuntimeTaskLaunchBatch {
  attachmentsByDevice: Map<string, Promise<RuntimeAttachmentTransport>>
  pluginUsageRecorded?: boolean
  reconcile?: (address: RuntimeTaskAddress) => void
}

type RollbackTaskPreparation = () => void | Promise<void>

export type RuntimeTaskPreparation =
  | void
  | RollbackTaskPreparation
  | { executionDeviceId?: string; rollback: RollbackTaskPreparation }

export interface SendCurrentInputOptions {
  initialMessageSequence?: RuntimeTaskCreateRequest['initialMessageSequence']
  prepareInitialMessageSequence?: (
    deviceId: string
  ) => Promise<NonNullable<RuntimeTaskCreateRequest['initialMessageSequence']>>
  forceNewTask?: boolean
  openInMainPane?: boolean
  launchBatch?: RuntimeTaskLaunchBatch
  attachments?: Attachment[]
  preserveAttachments?: boolean
  runtime?: RuntimeName
  runtimeExecutablePath?: string
  runtimePermissionMode?: 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions'
  modelSelection?: ModelSelectionConfig | null
  nativeModelOptions?: ModelOptions
  additionalSkills?: SkillRef[]
  clientUserMessageId?: string
  optimisticUserMessage?: WorkbenchMessage & { role: 'user' }
  codeCommentContexts?: CodeCommentContext[]
  initialGoal?: RuntimeGoalCreateInput | null
  initialSupervisor?: RuntimeSupervisorCreateInput | null
  onError?: (error: string) => void
  onRuntimeTaskOptimisticOpen?: (
    address: RuntimeTaskAddress,
    context?: { previousAddress?: RuntimeTaskAddress }
  ) => void | Promise<void>
  onRuntimeTaskOptimisticRemoved?: (address: RuntimeTaskAddress) => void
  prepareRuntimeTask?: (
    address: RuntimeTaskAddress
  ) => RuntimeTaskPreparation | Promise<RuntimeTaskPreparation>
  additionalContext?: RuntimeAdditionalContext
  cloudProjectId?: string
  origin?: RuntimeTaskCreateRequest['origin']
  wegentTeamId?: number
}

export interface CreateTemporaryRuntimeTaskOptions {
  additionalContext?: RuntimeAdditionalContext
  project?: ProjectWithTasks | null
  source?: RuntimeTaskAddress | null
  executionModel?: Pick<RuntimeSendRequest, 'modelId' | 'modelType' | 'modelOptions'>
  attachments?: Attachment[]
  optimisticUserMessage?: WorkbenchMessage & { role: 'user' }
  onError?: (error: string) => void
  onRuntimeTaskOptimisticOpen?: SendCurrentInputOptions['onRuntimeTaskOptimisticOpen']
}

export type ProjectRuntimeTaskDraft = Omit<RuntimeTaskCreateRequest, 'runtime'> &
  Partial<Pick<RuntimeTaskCreateRequest, 'runtime'>>

export interface CreateProjectRuntimeTaskOptions {
  wegentTeamId?: number
  project?: ProjectWithTasks | null
  /** Select a project workspace without mutating the global workbench
   * selection, for embedded project-space composers. */
  deviceWorkspaceId?: number | null
  taskRequest?: ProjectRuntimeTaskDraft | null
  /** Override the globally selected project execution strategy. Pass null to
   * bind the task to the selected project's main workspace. */
  workspaceExecution?: RuntimeTaskCreateRequest['execution'] | null
  /** Reuse the exact workspace or worktree from a previous runtime task
   * without inheriting its conversation. */
  workspaceSource?: RuntimeTaskAddress | null
  /** Project-space entry points can pin the shell independently from the
   * globally selected model. */
  runtime?: RuntimeName
  attachments?: Attachment[]
  optimisticUserMessage?: WorkbenchMessage & { role: 'user' }
  initialGoal?: RuntimeGoalCreateInput | null
  initialSupervisor?: RuntimeSupervisorCreateInput | null
  collaborationMode?: 'default' | 'plan'
  deliveryId?: string
  cloudProjectId?: string
  origin?: RuntimeTaskCreateRequest['origin']
  modelId?: string | null
  /** Full execution model fields resolved from a UnifiedModel; replaces the
   * global workbench model when provided, matching task-message execution. */
  executionModel?: {
    modelId?: string | null
    modelType?: string | null
    modelOptions?: ModelOptions
  } | null
  /** Model selection used for the created runtime task handle; replaces the
   * global workbench selection when provided. */
  modelSelection?: {
    modelName: string
    modelType: ModelType | null
    options: ModelOptions
  } | null
  /** Force the runtime task onto a specific device (robot execution
   * environment), bypassing the default project/standalone device pick. */
  deviceId?: string | null
  additionalContext?: RuntimeAdditionalContext
  onError?: (error: string) => void
  prepareRuntimeTask?: SendCurrentInputOptions['prepareRuntimeTask']
  onRuntimeTaskOptimisticOpen?: SendCurrentInputOptions['onRuntimeTaskOptimisticOpen']
}

export interface RuntimePaneActionOptions {
  pendingClientUserMessageId?: string
  isCurrent?: () => boolean
  onError?: (error: string) => void
  onQueued?: (response: RuntimeSendResponse) => void
  onAccepted?: (response: RuntimeSendResponse) => void
  onGuided?: () => void
  silentBusyRetry?: boolean
  optimisticUserMessage?: WorkbenchMessage & { role: 'user' }
}

export interface RuntimePaneGuidanceResult {
  sent: boolean
  turnId?: string
  code?: string | null
  error?: string | null
}

export interface RuntimeTaskModelSelectionControls {
  billingModelUnavailable?: boolean
  fixedModelName?: string
  /** Task-local edits and handoff commits advance this revision, catalog refreshes do not. */
  selectionRevision?: number
  activeSegmentId?: string | null
  /** Whether the conversation's persisted selection has been loaded, even when it has none. */
  selectionResolved: boolean
  /** Whether the resolved selection can be used to send, i.e. its model is available. */
  selectionReady: boolean
  taskSelection: ModelSelectionConfig | null
  selectedModel: UnifiedModel | null
  activeModel: UnifiedModel | null
  supportsModelProviderSwitch?: boolean
  selectedModelOptions: ModelOptions
}

export interface BlankPaneModelSelectionControls {
  selectionReady: boolean
  selectedModel: UnifiedModel | null
  selectedModelOptions: ModelOptions
}

export interface WorkbenchContextValue {
  services: WorkbenchServices
  workspaceTabId?: string
  state: WorkbenchState
  isStartupReady: boolean
  workspaceFileApi: WorkspaceFileApi
  cloudWorkStatus: CloudWorkStatus
  projectChat: {
    scopeKey: string
    draftStore: import('./scopedDraftStore').ScopedDraftStore
    goalDraftActiveByScope: Readonly<Record<string, boolean>>
    personalHomeTaskDraftStore: PersonalHomeTaskDraftStore
    setGoalDraftActiveForScope: (scopeKey: string, active: boolean) => void
    /** Clears goal mode of a scope and, with a target, turns it on there if it was active. */
    moveGoalDraftToScope: (scopeKey: string, targetScopeKey: string | null) => void
    models: UnifiedModel[]
    activeModelDeviceId?: string | null
    modelProviderInstances?: import('@/types/api').UnifiedModelListResponse['providerInstances']
    modelDeviceCatalogLoading?: boolean
    modelDeviceCatalogError?: import('@/types/api').DeviceModelCatalogError | null
    refreshModels?: () => void
    skills: UnifiedSkill[]
    selectedModel: UnifiedModel | null
    activeModel?: UnifiedModel | null
    supportsModelProviderSwitch?: boolean
    selectedModelOptions: ModelOptions
    selectionRevision?: number
    getModelSelectionDiagnostics?: () => ModelSelectionDiagnostics
    isModelCatalogReady: boolean
    isModelSelectionReady: boolean
    onModelSelectorOpenChange?: (open: boolean, closeReason?: ModelSelectorCloseReason) => void
    composerError?: string | null
    composerErrorByScope?: Readonly<Record<string, string>>
    trialTemplates: PluginPathComponent[]
    trialPluginName?: string
    trialPluginApp?: LocalDeviceApp
    hasConversationContext?: boolean
    dismissTrialGuide?: () => void
    showTrialGuide?: (title: string, app: LocalDeviceApp) => void
    selectedSkills: SkillRef[]
    attachmentStateByScope: Readonly<Record<string, MultiAttachmentUploadState>>
    attachments: Attachment[]
    uploadingFiles: Map<string, { file: File; progress: number }>
    errors: Map<string, string>
    contextUsage?: RuntimeContextUsage
    isOptionsLocked: boolean
    isAttachmentReadyToSend: boolean
    setSelectedModel: (model: UnifiedModel | null) => void
    setSelectedModelAndOptions?: (model: UnifiedModel, options: ModelOptions) => void
    setSelectedModelOption: (optionId: string, value: string) => void
    getSelectedModel?: () => UnifiedModel | null
    getSelectedModelOptions?: () => ModelOptions
    resolveRuntimeTaskModelSelection: (
      address: RuntimeTaskAddress,
      task?: RuntimeTaskSummary | null
    ) => RuntimeTaskModelSelectionControls
    setRuntimeTaskSelectedModel: (address: RuntimeTaskAddress, model: UnifiedModel | null) => void
    setRuntimeTaskSelectedModelAndOptions: (
      address: RuntimeTaskAddress,
      model: UnifiedModel | null,
      options: ModelOptions,
      origin?: 'handoff'
    ) => void
    setRuntimeTaskSelectedModelOption: (
      address: RuntimeTaskAddress,
      optionId: string,
      value: string
    ) => void
    resolveBlankPaneModelSelection?: (
      scopeKey: string,
      projectId?: number | null
    ) => BlankPaneModelSelectionControls
    setBlankPaneSelectedModel?: (
      scopeKey: string,
      model: UnifiedModel | null,
      projectId?: number | null
    ) => void
    setBlankPaneSelectedModelAndOptions?: (
      scopeKey: string,
      model: UnifiedModel,
      options: ModelOptions,
      projectId?: number | null
    ) => void
    setBlankPaneSelectedModelOption?: (
      scopeKey: string,
      optionId: string,
      value: string,
      projectId?: number | null
    ) => void
    onBlockedModelSelect: (model: UnifiedModel, message?: string) => void
    setInput: (value: string) => void
    setInputForScope: (scopeKey: string, value: string) => void
    replaceInputForScope: (scopeKey: string, value: string) => void
    setComposerError?: (error: string | null) => void
    setComposerErrorForScope?: (scopeKey: string, error: string | null) => void
    setSelectedSkills: (skills: SkillRef[]) => void
    toggleSkill: (skill: SkillRef) => void
    captureAttachmentsForScope: (scope: string) => Attachment[]
    handleFileSelect: (files: File | File[]) => Promise<void>
    handleFileSelectForScope: (scopeKey: string, files: File | File[]) => Promise<void>
    addExistingAttachment: (attachment: Attachment) => void
    addExistingAttachmentForScope: (scopeKey: string, attachment: Attachment) => void
    mergeAttachmentsForScope: (scopeKey: string, attachments: Attachment[]) => void
    replaceImageAttachmentForScope: (
      scopeKey: string,
      attachmentId: number,
      file: File,
      comments: NonNullable<Attachment['image_markup_comments']>,
      signal: AbortSignal
    ) => Promise<Attachment | null>
    getAttachment: (attachmentId: number) => Attachment | undefined
    getAttachmentForScope: (scopeKey: string, attachmentId: number) => Attachment | undefined
    removeAttachment: (attachmentId: number) => Promise<void>
    removeAttachmentForScope: (scopeKey: string, attachmentId: number) => Promise<void>
    releaseAttachment: (attachmentId: number) => void
    releaseAttachmentForScope: (scopeKey: string, attachmentId: number) => void
    dismissAttachmentError: (filename: string) => void
    dismissAttachmentErrorForScope: (scopeKey: string, filename: string) => void
    resetAttachments: () => void
    resetAttachmentsForScope: (scopeKey: string) => void
    listLocalSkills: () => Promise<LocalDeviceSkill[]>
    listLocalApps: () => Promise<LocalDeviceApp[]>
    requestCatalogs?: () => void
  }
  upgradingDevices: Record<string, DeviceUpgradeState>
  projectExecutionMode: ProjectExecutionMode
  setProjectExecutionMode: (mode: ProjectExecutionMode) => void
  updateUserPreferences: (patch: UserPreferences) => Promise<UserPreferences>
  setWorkbenchError: (error: string | null) => void
  projectWorktreeBranch: string | null
  setProjectWorktreeBranch: (branchName: string | null) => void
  selectProject: (projectId: number | null, options?: WorkbenchSelectionOptions) => void
  selectProjectWorkspace: (
    projectId: number,
    deviceWorkspaceId: number | null,
    options?: WorkbenchSelectionOptions
  ) => void
  selectStandaloneDevice: (deviceId: string | null, options?: WorkbenchSelectionOptions) => void
  openStandaloneWorkspace: (
    deviceId: string,
    workspacePath: string,
    label?: string,
    projectRoots?: string[],
    launchOptions?: WorkbenchWorkspaceLaunchOptions
  ) => Promise<void>
  startNewChat: (options?: import('@/lib/workbenchComposerFocus').NewWorkbenchChatOptions) => void
  startNewSkillChat: (
    skillNames: string[],
    options?: { allowLocalSkills?: boolean; initialText?: string }
  ) => Promise<boolean>
  startStandaloneChat: (deviceId?: string) => void
  startNewProjectChat: (projectId: number, inventory?: ProjectInventory) => void
  openRuntimeTask: (address: RuntimeTaskAddress) => Promise<void>
  cancelRuntimeTask: (address: RuntimeTaskAddress) => Promise<void>
  forceStartRuntimeTask: (address: RuntimeTaskAddress) => Promise<void>
  reorderQueuedRuntimeTask: (data: RuntimeTaskQueueReorderRequest) => Promise<void>
  searchRuntimeWork: (request: RuntimeWorkSearchRequest) => Promise<RuntimeWorkSearchResponse>
  loadRuntimeTranscriptForPane: RuntimeTranscriptLoader
  searchRuntimeTranscriptForPane: (
    address: RuntimeTaskAddress,
    query: string,
    options?: { outcomeOnly?: boolean }
  ) => Promise<RuntimeTranscriptSearchResponse>
  subscribeRuntimeTaskStream: (
    address: RuntimeTaskAddress,
    handlers: RuntimeTaskStreamHandlers
  ) => () => void
  renameRuntimeTask: (address: RuntimeTaskAddress, title: string) => Promise<void>
  archiveRuntimeTask: (
    address: RuntimeTaskAddress,
    options?: ArchiveRuntimeTaskOptions
  ) => Promise<ArchiveRuntimeTaskResult>
  archiveProjectConversations: (
    runtimeProjectKey: string,
    options?: ArchiveRuntimeTaskOptions & { confirmedProject?: ConfirmedProjectArchive }
  ) => Promise<ArchiveRuntimeConversationsResult>
  archiveProjectsConversations: (
    runtimeProjectKeys: string[],
    options?: ArchiveRuntimeTaskOptions
  ) => Promise<ArchiveRuntimeConversationsResult>
  archiveChatConversations: (
    addresses: RuntimeTaskAddress[],
    options?: ArchiveRuntimeTaskOptions
  ) => Promise<ArchiveRuntimeConversationsResult>
  forkCurrentRuntimeTask: (
    target: RuntimeTaskForkTarget,
    options?: {
      source?: RuntimeTaskAddress
      lastTurnId?: string
      title?: string
      modelSelection?: ModelSelectionConfig | null
    }
  ) => Promise<void>
  getRuntimeGoal: (address: RuntimeTaskAddress) => Promise<RuntimeGoalGetResponse>
  setRuntimeGoal: (request: RuntimeGoalSetRequest) => Promise<RuntimeGoalSetResponse>
  clearRuntimeGoal: (address: RuntimeTaskAddress) => Promise<RuntimeGoalClearResponse>
  listImPrivateSessions: () => Promise<IMPrivateSessionListResponse>
  getImNotificationSettings: () => Promise<RuntimeIMNotificationSettingsResponse>
  updateGlobalImNotification: (
    data: RuntimeGlobalIMNotificationUpdateRequest
  ) => Promise<RuntimeIMNotificationSettingsResponse>
  subscribeRuntimeTaskNotifications: (
    data: RuntimeTaskIMNotificationSubscriptionRequest
  ) => Promise<RuntimeTaskIMNotificationSubscriptionResponse>
  unsubscribeRuntimeTaskNotifications: (
    address: RuntimeTaskAddress
  ) => Promise<RuntimeTaskIMNotificationSubscriptionResponse>
  refreshWorkLists: RefreshWorkLists
  refreshDevices: (options?: { cloudOnly?: boolean }) => Promise<void>
  upgradeDevice: (deviceId: string) => Promise<void>
  createProject: (
    data: CreateProjectRequest,
    options?: ProjectMutationOptions
  ) => Promise<ProjectWithTasks>
  createLocalRuntimeProject: (data: {
    deviceId: string
    name: string
    roots: string[]
  }) => Promise<CreatedRuntimeProject>
  createGitWorkspaceProject: (data: CreateGitWorkspaceProjectRequest) => Promise<ProjectWithTasks>
  prepareDeviceWorkspace: (
    data: DeviceWorkspacePrepareRequest,
    options?: ProjectMutationOptions
  ) => Promise<DeviceWorkspacePrepareResponse>
  deleteDeviceWorkspace: (data: DeleteDeviceWorkspaceRequest) => Promise<void>
  listGitRepositories: () => Promise<GitRepoInfo[]>
  listGitBranches: (repo: GitRepoInfo) => Promise<GitBranch[]>
  updateProjectName: (projectId: number, name: string) => Promise<void>
  updateLocalRuntimeProject: (
    data: ProjectEditingSave,
    onConfirmed?: (project: RuntimeProjectUpdate) => void
  ) => Promise<void>
  removeProject: (projectId: number) => Promise<void>
  reorderRuntimeProjects: (data: RuntimeProjectReorderRequest) => Promise<void>
  setRuntimeProjectPinned: (data: RuntimeProjectPinRequest) => Promise<void>
  setRuntimeProjectAppearance: (data: RuntimeProjectAppearanceRequest) => Promise<void>
  reorderRuntimeProjectTasks: (data: RuntimeProjectTaskReorderRequest) => Promise<void>
  setRuntimeTaskPinned: (data: RuntimeTaskPinRequest) => Promise<void>
  getDeviceHomeDirectory: (deviceId: string) => Promise<string>
  getProjectWorkspaceRoot: (deviceId: string) => Promise<string>
  listDeviceDirectories: (deviceId: string, path: string) => Promise<string[]>
  createDeviceDirectory: (deviceId: string, path: string) => Promise<void>
  cloneGitRepository: (deviceId: string, input: CloneGitRepositoryInput) => Promise<void>
  loadEnvironmentInfo: (
    project: ProjectWithTasks | null,
    workspaceTarget?: WorkspaceTarget | null,
    options?: EnvironmentInfoLoadOptions
  ) => Promise<EnvironmentInfo>
  loadEnvironmentDiff: (
    project: ProjectWithTasks | null,
    workspaceTarget?: WorkspaceTarget | null,
    mode?: EnvironmentDiffMode
  ) => Promise<string>
  commitEnvironmentChanges: (
    project: ProjectWithTasks | null,
    message: string,
    workspaceTarget?: WorkspaceTarget | null
  ) => Promise<void>
  commitAndPushEnvironmentChanges: (
    project: ProjectWithTasks | null,
    message: string,
    workspaceTarget?: WorkspaceTarget | null
  ) => Promise<void>
  pushEnvironmentChanges: (
    project: ProjectWithTasks | null,
    workspaceTarget?: WorkspaceTarget | null
  ) => Promise<void>
  listEnvironmentBranches: (
    project: ProjectWithTasks | null,
    workspaceTarget?: WorkspaceTarget | null
  ) => Promise<string[]>
  checkoutEnvironmentBranch: (
    project: ProjectWithTasks | null,
    branchName: string,
    workspaceTarget?: WorkspaceTarget | null
  ) => Promise<void>
  createEnvironmentBranch: (
    project: ProjectWithTasks | null,
    branchName: string,
    workspaceTarget?: WorkspaceTarget | null
  ) => Promise<void>
  sendRuntimePaneMessage: (
    request: RuntimeSendRequest,
    options?: RuntimePaneActionOptions
  ) => Promise<boolean>
  interruptAndSendRuntimePaneMessage: (
    request: RuntimeSendRequest,
    options?: RuntimePaneActionOptions
  ) => Promise<boolean>
  sendRuntimePaneGuidance: (request: RuntimeGuidanceRequest) => Promise<RuntimePaneGuidanceResult>
  compactRuntimePaneTask: (
    address: RuntimeTaskAddress,
    options?: RuntimePaneActionOptions
  ) => Promise<boolean>
  editLastUserMessage: (request: RuntimeRollbackRequest) => Promise<boolean>
  cancelRuntimePaneTask: (
    address: RuntimeTaskAddress,
    options?: RuntimePaneActionOptions
  ) => Promise<boolean>
  sendCurrentInput: (
    inputOverride?: string,
    options?: SendCurrentInputOptions
  ) => Promise<boolean | RuntimeTaskAddress>
  createTemporaryRuntimeTask: (
    input: string,
    options?: CreateTemporaryRuntimeTaskOptions
  ) => Promise<RuntimeTaskAddress | false>
  createEphemeralRuntimeTask: (
    input: string,
    options?: CreateTemporaryRuntimeTaskOptions
  ) => Promise<RuntimeTaskAddress | false>
  createProjectRuntimeTask: (
    input: string,
    options: CreateProjectRuntimeTaskOptions
  ) => Promise<RuntimeTaskAddress | false>
  pauseCurrentResponse: (messagesOverride?: WorkbenchMessage[]) => Promise<void>
  loadTurnFileChangesDiff: (
    subtaskId: string,
    messagesOverride?: WorkbenchMessage[],
    fileChangesOverride?: TurnFileChangesSummary,
    runtimeTaskOverride?: RuntimeTaskAddress | null
  ) => Promise<string>
  revertTurnFileChanges: (
    subtaskId: string,
    messagesOverride?: WorkbenchMessage[],
    fileChangesOverride?: TurnFileChangesSummary,
    runtimeTaskOverride?: RuntimeTaskAddress | null
  ) => Promise<TurnFileChangesSummary>
}

export type WorkbenchPaneState = Pick<
  WorkbenchState,
  | 'isBootstrapping'
  | 'projects'
  | 'devices'
  | 'runtimeWork'
  | 'standaloneDeviceId'
  | 'standaloneWorkspacePath'
  | 'selectedDeviceWorkspaceId'
  | 'pendingProjectWorkspaceProjectId'
  | 'user'
  | 'error'
> & { initialWorkLoadSettled: boolean; projectSelectionSettled: boolean }

export type WorkbenchPaneContextValue = Omit<
  WorkbenchContextValue,
  'state' | 'cloudWorkStatus' | 'updateUserPreferences'
> & {
  state: WorkbenchPaneState
}

export interface WorkbenchProviderProps {
  appshotReceiver?: { onOpenWework(): void }
  taskRouteActive?: boolean
  harnessAppLaunch?: HarnessAppLaunchRequest
  children: ReactNode
  user: User
  services?: WorkbenchServices
  lifecycleStore?: RuntimeTaskLifecycleStore
  onStartupReadyChange?: (ready: boolean) => void
  workspaceTabId?: string
  composerAppsSourceActive?: boolean
  debugSnapshotEnabled?: boolean
  consumePluginTrials?: boolean
  loadTaskComposerCatalogs?: boolean
  publishDebugSnapshots?: boolean
  syncCoreDshModels?: boolean
  syncRemoteProjects?: boolean
  temporaryProjectSession?: boolean
  syncRuntimeTaskLifecycle?: boolean
  syncStreams?: boolean
  devicesOnly?: boolean
}
