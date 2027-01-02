import type { ProjectDevicePluginApi } from '@/providers'
import type { LocalRuntimeSidebarIdentity } from '@/lib/local-runtime-sidebar-identity'
import { createDeviceApi } from '@/api/devices'
import type { createRuntimeComposerApi } from '@wegent/chat-core/runtime-composer-api'
import type { createLocalProjectAutomationApi } from '@/api/local/localProjectAutomations'
import type { createAgentResourceApi } from '@/api/agentResources'
import { createDeliveryApi } from '@/api/deliveries'
import type { AITableApi } from '@/api/aitable'
import type { DwsApi } from '@/api/dws'
import {
  createExecutorClientFromApis,
  type ExecutorClient,
  type ExecutorTransportKind,
} from '@/api/executorAccess'
import { createGitApi } from '@/api/git'
import { createImSessionApi } from '@/api/imSessions'
import { createBackendWorkbenchServices } from '@/api/backend/backendServices'
import { createCloudProjectSpaceApi } from '@/api/hybrid/cloudProjectSpaceApi'
import { createHybridWorkbenchServices } from '@/api/hybrid/hybridServices'
import { createLocalAppServices } from '@/api/local/localServices'
import type { ModelApi } from '@/api/models'
import { createProjectApi } from '@/api/projects'
import type {
  createLocalLoopItemExecutionApi,
  createLocalProjectChatAgentApi,
} from '@/api/local/localDelivery'
import {
  createRuntimeWorkApi,
  type createProjectRuntimeTaskSnapshotReader,
} from '@/api/runtimeWork'
import type { RuntimeBackgroundTerminalsApi } from '@/api/runtimeBackgroundTerminals'
import type { RuntimeMcpAppsApi } from '@/api/mcpApps'
import { createSkillApi } from '@/api/skills'
import { createTaskApi } from '@/api/tasks'
import { createTeamApi } from '@/api/teams'
import { createUserApi } from '@/api/users'
import { isDesktopRuntime } from '@/lib/runtime-environment'
import { isLocalFirstAppRuntime } from '@/lib/runtime-mode'
import type { RemoteTerminalClientFactory } from '@/lib/remote-terminal-socket'
import { createChatStream } from '@/stream/chatStream'
import type {
  Attachment,
  ModelOptions,
  ModelSelectionConfig,
  ModelType,
  RuntimeTaskAddress,
  ProjectDeviceSessionResponse,
  RuntimeProjectPluginRef,
  User,
} from '@/types/api'
import type { DeviceSessionResponse } from '@/types/devices'
import type {
  Automation,
  AutomationAddress,
  AutomationListResponse,
  AutomationMutation,
  AutomationRun,
  AutomationRunListResponse,
} from '@/types/automation'
import type { WorkspaceFileApi } from '@/types/workspace-files'
import type { AuthenticatedSocketClient, SocketAccount } from '@wegent/chat-core'
import type { SharedWorkspaceApi, WeworkWorkspaceRuntimePort } from '@wegent/collaboration'
import type { createExternalIssueApi } from '@/api/local/localDelivery'
import type { ProjectChatClient } from '@/api/backend/projectChatSocket'
import type { createProjectChatAgentApi } from '@/api/projectChatAgents'
import type {
  LocalHarnessModelLaunchConfig,
  LocalHarnessModelOption,
} from '@/features/local-harness/localHarnessModels'
import type { LocalHarnessId } from '@/lib/local-harness'
import type { createProjectAutomationApi } from '@/api/projectAutomations'
import type { createRuntimeProfileApi } from '@/api/runtimeProfiles'
import type { createProjectIncomingHookApi } from '@/api/projectIncomingHooks'

export interface WorkspaceSessionApi {
  startProjectTerminal: (projectId: number) => Promise<ProjectDeviceSessionResponse>
  startProjectCodeServer: (projectId: number) => Promise<ProjectDeviceSessionResponse>
  startDeviceTerminal: (deviceId: string, cwd?: string) => Promise<DeviceSessionResponse>
  startDeviceCodeServer: (deviceId: string, cwd?: string) => Promise<DeviceSessionResponse>
  startDeviceExtensionSession: (
    deviceId: string,
    sessionType: string
  ) => Promise<DeviceSessionResponse>
  revokeDeviceExtensionSession?: (sessionType: string, sessionId: string) => Promise<void>
  createRemoteTerminalClient: RemoteTerminalClientFactory
}

export type ProjectSpaceLocation = 'local' | 'cloud'
export type DeliveryApi = ReturnType<typeof createDeliveryApi>
export interface LocalProjectMigrationSnapshot {
  version: number
  fingerprint: string
  archived: boolean
  migration_target: string | null
  migration_fingerprint: string | null
}
export type LocalProjectSpaceApi = DeliveryApi & {
  subscribeMyWorkChanges?(listener: () => void): () => void
  batchMyWorkChanges?<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T>
  adoptPersonalTeam?(
    userId: number,
    projectId: string,
    input: import('@wegent/collaboration').PersonalTeamAdoptionInput
  ): Promise<void>
  issueCoordination?: {
    get(
      userId: number,
      projectId: string,
      loopItemId: string
    ): Promise<import('@wegent/collaboration').IssueCoordination | null>
    write(
      action: 'submit' | 'decide',
      userId: number,
      projectId: string,
      input: Record<string, unknown>
    ): Promise<void>
  }
  readProjectMigrationSnapshot?(projectId: string): Promise<LocalProjectMigrationSnapshot>
  archiveMigratedProject?(
    projectId: string,
    version: number,
    fingerprint: string,
    target: string
  ): Promise<void>
}
export type ExternalIssueApi = ReturnType<typeof createExternalIssueApi>

export interface ProjectSpaceApis {
  local?: LocalProjectSpaceApi
  cloud?: DeliveryApi
  defaultLocation: ProjectSpaceLocation
}

export interface ProjectSpaceDetailServices {
  deliveryApi: DeliveryApi
  projectChatClient?: ProjectChatClient
  projectChatAgentApi?: ReturnType<typeof createProjectChatAgentApi>
  localProjectChatAgentApi?: ReturnType<typeof createLocalProjectChatAgentApi>
  localProjectAutomationApi?: ReturnType<typeof createLocalProjectAutomationApi>
  projectAutomationApi?: ReturnType<typeof createProjectAutomationApi>
  runtimeProfileApi?: ReturnType<typeof createRuntimeProfileApi>
  projectIncomingHookApi?: ReturnType<typeof createProjectIncomingHookApi>
  loopItemExecutionApi?: ReturnType<typeof createLocalLoopItemExecutionApi>
  deviceApi: WorkbenchServices['deviceApi']
  modelApi: WorkbenchServices['modelApi']
  teamApi: WorkbenchServices['teamApi']
  pluginApi?: ProjectPluginCatalogApi
}

export interface ProjectPluginCatalogApi {
  listPlugins: (deviceId: string, source?: 'local' | 'cloud') => Promise<RuntimeProjectPluginRef[]>
}

export interface ProjectSpaceDetailServiceMap {
  local?: ProjectSpaceDetailServices
  cloud?: ProjectSpaceDetailServices
}

export interface AutomationApi {
  listAutomations: (options?: {
    deviceId?: string
    assistantDeviceIds?: readonly string[]
    cached?: boolean
  }) => Promise<AutomationListResponse>
  getAutomation: (address: AutomationAddress) => Promise<{ automation: Automation }>
  createAutomation: (data: AutomationMutation) => Promise<{ automation: Automation }>
  updateAutomation: (
    address: AutomationAddress,
    data: AutomationMutation
  ) => Promise<{ automation: Automation }>
  deleteAutomation: (address: AutomationAddress) => Promise<{ deleted: boolean }>
  toggleAutomation: (
    address: AutomationAddress,
    enabled: boolean
  ) => Promise<{ automation: Automation }>
  runAutomationNow: (address: AutomationAddress) => Promise<{ run: AutomationRun | null }>
  listAutomationRuns: (address?: AutomationAddress) => Promise<AutomationRunListResponse>
}

/**
 * Launch descriptor for the Wework built-in decision router.
 *
 * The renderer only forwards this to the Smart App host; it never inspects or
 * assembles the decision upstream, and it never reads the upstream credential.
 */
export interface LocalDecisionRouterLaunch {
  token: string
  baseUrl: string
  protocolVersion: 1
}

export interface LocalDecisionRouterApi {
  resolveLaunch(scope?: string): Promise<LocalDecisionRouterLaunch>
  unregister(token: string): Promise<void>
}

/** Local participation discovery, not cloud authorization or a global user alias. */
export interface LocalParticipationIdentity {
  readonly nativeOwnerUserId: 0
  readonly currentUser: Readonly<Pick<User, 'id' | 'user_name'>>
  readonly viewerUserIds: readonly number[]
}

export interface WorkbenchServices {
  temporaryConnectionApprovalApi?: import('@/api/backend/temporaryConnectionApproval').TemporaryConnectionApprovalApi
  localParticipationIdentity?: LocalParticipationIdentity
  issueHumanRequestsApi?: import('@/api/issueHumanRequests').IssueHumanRequestsApi
  localIssueHumanRequestsApi?: import('@/api/issueHumanRequests').IssueHumanRequestsApi
  standInApi?: import('@/api/standIn').StandInExecutorApi
  personalAssistantAccountApi?: ReturnType<
    typeof import('@/api/personalAssistantAccount').createPersonalAssistantAccountApi
  >
  /** Read the current healthy local IPC identity, independently of the device catalog. */
  getLocalRuntimeSidebarIdentity?: () => Promise<LocalRuntimeSidebarIdentity | null>
  tailRemoteDeviceLogs?: (
    deviceId: string,
    options?: { maxBytes?: number; timeoutMs?: number }
  ) => Promise<{
    deviceId: string
    executorVersion?: string | null
    os?: string | null
    arch?: string | null
    logs: Array<{
      name: string
      content: string
      truncated?: boolean
      sourceBytes?: number
    }>
  }>
  agentResourceApi?: ReturnType<typeof createAgentResourceApi>
  teamApi: ReturnType<typeof createTeamApi>
  modelApi: ModelApi
  skillApi: ReturnType<typeof createSkillApi>
  projectApi: Omit<ReturnType<typeof createProjectApi>, 'createGitWorkspaceProject'> & {
    createGitWorkspaceProject?: ReturnType<typeof createProjectApi>['createGitWorkspaceProject']
  }
  gitApi?: ReturnType<typeof createGitApi>
  taskApi: Pick<
    ReturnType<typeof createTaskApi>,
    'getTurnFileChangesDiff' | 'revertTurnFileChanges'
  >
  deviceApi: Pick<
    ReturnType<typeof createDeviceApi>,
    | 'listDevices'
    | 'getRuntimeSettings'
    | 'updateRuntimeSettings'
    | 'getHomeDirectory'
    | 'getProjectWorkspaceRoot'
    | 'listDirectories'
    | 'createDirectory'
    | 'executeCommand'
    | 'upgradeDevice'
    | 'listSkills'
  > & {
    listWorkspaceEntries: WorkspaceFileApi['listWorkspaceEntries']
    readWorkspaceTextFile: WorkspaceFileApi['readWorkspaceTextFile']
    readWorkspaceFileChunk: NonNullable<WorkspaceFileApi['readWorkspaceFileChunk']>
    writeWorkspaceTextFile?: NonNullable<WorkspaceFileApi['writeWorkspaceTextFile']>
    createDockerRemoteDeviceCommand?: ReturnType<
      typeof createDeviceApi
    >['createDockerRemoteDeviceCommand']
  }
  deliveryApi?: DeliveryApi
  subscribeProgramChanges?: (
    deviceId: string,
    subscription: string,
    wake: () => void
  ) => Promise<() => void>
  projectProgramRequest?: <T>(deviceId: string, payload: Record<string, unknown>) => Promise<T>
  projectWorkbenchRequest?: <T>(path: string, init?: RequestInit) => Promise<T>
  sharedWorkspaceApi?: SharedWorkspaceApi
  workspaceRuntimePort?: WeworkWorkspaceRuntimePort
  aitableApi?: AITableApi
  dwsApi?: DwsApi
  externalIssueApi?: ExternalIssueApi
  projectSpaceApis?: ProjectSpaceApis
  projectSpaceDetailServices?: ProjectSpaceDetailServiceMap
  imSessionApi?: ReturnType<typeof createImSessionApi>
  runtimeWorkApi?: ReturnType<typeof createRuntimeWorkApi> &
    Partial<RuntimeBackgroundTerminalsApi & RuntimeMcpAppsApi> & {
      getRuntimeTask?: ExecutorClient['runtime']['getRuntimeTask']
    }
  readProjectRuntimeTaskSnapshot?: ReturnType<typeof createProjectRuntimeTaskSnapshotReader>
  /** Backend-free execution ports for locally owned projects in a connected workbench. */
  localExecutionServices?: Pick<WorkbenchServices, 'runtimeWorkApi' | 'deviceApi'>
  composerCatalogApi?: Pick<ReturnType<typeof createRuntimeComposerApi>, 'readCatalog'> &
    Partial<Pick<ReturnType<typeof createRuntimeComposerApi>, 'readPluginImage' | 'sessionConfig'>>
  pluginApi?: ProjectPluginCatalogApi
  projectDevicePluginApi?: (deviceId: string) => ProjectDevicePluginApi
  automationApi?: AutomationApi
  attachmentApi?: {
    uploadAttachment: (file: File, onProgress?: (progress: number) => void) => Promise<Attachment>
    deleteAttachment?: (attachmentId: number) => Promise<void>
    fetchAttachmentBlob?: (attachmentId: number) => Promise<Blob>
    uploadLocalAttachmentToCloud?: (attachment: Attachment) => Promise<Attachment>
  }
  executorClient?: ExecutorClient
  userApi?: ReturnType<typeof createUserApi>
  socketClient?: Pick<AuthenticatedSocketClient, 'ensureConnected' | 'dispose'>
  recoverRuntimeConnections?: () => Promise<void>
  projectChatClient?: ProjectChatClient
  localProjectChatClient?: ProjectChatClient
  projectChatAgentApi?: ReturnType<typeof createProjectChatAgentApi>
  projectAutomationApi?: ReturnType<typeof createProjectAutomationApi>
  runtimeProfileApi?: ReturnType<typeof createRuntimeProfileApi>
  projectIncomingHookApi?: ReturnType<typeof createProjectIncomingHookApi>
  localProjectChatAgentApi?: ReturnType<typeof createLocalProjectChatAgentApi>
  localLoopItemExecutionApi?: ReturnType<typeof createLocalLoopItemExecutionApi>
  localHarnessModelApi?: {
    resolveLaunch: (
      harnessId: LocalHarnessId,
      option: LocalHarnessModelOption | null,
      scope?: string,
      includeContext?: boolean
    ) => Promise<LocalHarnessModelLaunchConfig | null>
    unregisterProxy: (token: string) => Promise<void>
    unregisterContext: (token: string) => Promise<void>
  }
  /**
   * Wework built-in decision router. Kept separate from
   * `localHarnessModelApi`: it speaks the decision protocol and does not depend
   * on a `LocalHarnessModelOption`.
   */
  localDecisionRouterApi?: LocalDecisionRouterApi
  workspaceSessionApi?: WorkspaceSessionApi
  branchNameApi?: {
    generateBranchName: (data: {
      sourceText: string
      deviceId?: string | null
      modelId: string
      modelType?: ModelType | null
      modelOptions?: ModelOptions
    }) => Promise<string>
  }
  replyPredictionApi?: {
    predict: (data: {
      address: RuntimeTaskAddress
      modelSelection?: ModelSelectionConfig | null
      latestTurnId?: string | null
      signal?: AbortSignal
    }) => Promise<{ suggestion: string | null }>
    learning?: ReplyPredictionLearningApi
  }
  textGenerationApi?: {
    generateText: (data: {
      prompt: string
      title?: string
      deviceId?: string | null
      modelId: string
      modelType?: ModelType | null
      modelOptions?: ModelOptions
      outputSchema?: Record<string, unknown>
      signal?: AbortSignal
      timeoutMs?: number
      onProgress?: (phase: 'preparing' | 'generating') => void
      onDelta?: (delta: string) => void
    }) => Promise<string>
  }
  chatStream: ReturnType<typeof createChatStream>
  cloudBackgroundApi?: {
    listTeams?: ReturnType<typeof createTeamApi>['listTeams']
    listDevices?: ReturnType<typeof createDeviceApi>['listDevices']
    listRuntimeWork?: ReturnType<typeof createRuntimeWorkApi>['listRuntimeWork']
  }
}

export interface ReplyPredictionLearningModelConfig {
  modelName: string
  modelType?: ModelSelectionConfig['modelType']
  executionModelId?: string
  executionModelType?: ModelSelectionConfig['modelType']
  options?: ModelSelectionConfig['options']
}

export interface ReplyPredictionLearningSettings {
  enabled: boolean
  model: ReplyPredictionLearningModelConfig | null
  intervalHours: number
  updatedAt: string | null
  version: number
}

export interface ReplyPredictionLearningError {
  code: string
  message: string
  failedAt: string
}

export interface ReplyPredictionStyleProfile {
  content: string
  customInstructions: string
  version: number
  updatedAt: string | null
  previous: {
    content: string
    version: number
    updatedAt: string | null
    roundId: string | null
    iteration: number | null
  } | null
  lastEvaluatedAt: string | null
  lastEvaluatedSampleAt: string | null
  lastError?: ReplyPredictionLearningError | null
}

export interface ReplyPredictionLearningStats {
  totalSamples: number
  newSamplesSinceLastRun: number
  newFeedbackSamplesSinceLastRun: number
  acceptedExact: number
  acceptedEdited: number
  ignored: number
}

export interface ReplyPredictionLearningRound {
  id: string
  iteration: number
  status: 'applied' | 'unchanged' | 'insufficient' | 'reverted'
  baselineScore: number | null
  candidateScore: number | null
  sampleCount: number | null
  checked: number | null
  blockedBy: string | null
  blockReason: string | null
  reason: string | null
  beforeProfile?: string
  afterProfile?: string
  evaluatedAt: string
  undone?: boolean
}

export interface ReplyPredictionLearningRevision {
  id: string
  iteration: number | null
  before: string
  after: string
  updatedAt: string | null
}

export interface ReplyPredictionLearningReport {
  settings: ReplyPredictionLearningSettings
  profile: ReplyPredictionStyleProfile
  stats: ReplyPredictionLearningStats
  iterations: number
  latest: ReplyPredictionLearningRound | null
  history: ReplyPredictionLearningRound[]
  revision: ReplyPredictionLearningRevision | null
  lastError?: ReplyPredictionLearningError | null
}

export interface ReplyPredictionLearningSavePatch {
  enabled?: boolean
  model?: ReplyPredictionLearningModelConfig | null
  intervalHours?: number
  customInstructions?: string
  content?: string
}

export interface ReplyPredictionLearningApi {
  get: () => Promise<ReplyPredictionLearningReport>
  save: (patch: ReplyPredictionLearningSavePatch) => Promise<ReplyPredictionLearningReport>
  run: (model?: ReplyPredictionLearningModelConfig | null) => Promise<{
    status: 'started' | 'busy' | 'disabled' | 'insufficient'
    report: ReplyPredictionLearningReport
  }>
  undo: () => Promise<ReplyPredictionLearningReport>
  clear: (options?: {
    clearSamples?: boolean
    clearProfile?: boolean
  }) => Promise<ReplyPredictionLearningReport>
}

interface CloudConnectionServicesSnapshot {
  isConnected: boolean
  impersonating?: boolean
  backendUrl?: string
  apiBaseUrl?: string
  socketBaseUrl?: string
  socketPath?: string
  getToken: () => string | null
  account?: SocketAccount
  user?: User
}

export function createExecutorClientForWorkbenchServices(
  services: WorkbenchServices
): ExecutorClient {
  if (services.executorClient) return services.executorClient
  const transportKind: ExecutorTransportKind = isLocalFirstAppRuntime()
    ? 'local-ipc'
    : 'backend-relay'
  if (!services.runtimeWorkApi) {
    throw new Error('Runtime work API is unavailable')
  }
  return createExecutorClientFromApis({
    transportKind,
    deviceApi: services.deviceApi,
    runtimeWorkApi: services.runtimeWorkApi,
    reviewApi: {
      loadTurnFileChangesDiff: services.taskApi.getTurnFileChangesDiff,
    },
  })
}

export function createDefaultWorkbenchServices(
  cloudConnection?: CloudConnectionServicesSnapshot
): WorkbenchServices {
  if (isLocalFirstAppRuntime()) {
    if (cloudConnection?.isConnected) {
      if (
        !cloudConnection.backendUrl ||
        !cloudConnection.apiBaseUrl ||
        !cloudConnection.socketBaseUrl ||
        !cloudConnection.socketPath ||
        !cloudConnection.getToken() ||
        !cloudConnection.user
      ) {
        throw new Error('Connected cloud runtime configuration is incomplete')
      }
      return createHybridWorkbenchServices({
        backendUrl: cloudConnection.backendUrl,
        apiBaseUrl: cloudConnection.apiBaseUrl,
        socketBaseUrl: cloudConnection.socketBaseUrl,
        socketPath: cloudConnection.socketPath,
        getToken: cloudConnection.getToken,
        account: cloudConnection.account,
        user: cloudConnection.user,
      })
    }
    return createLocalAppServices({ user: cloudConnection?.user })
  }

  const cloudServices = createBackendWorkbenchServices(
    cloudConnection?.impersonating
      ? {
          apiBaseUrl: cloudConnection.apiBaseUrl,
          socketBaseUrl: cloudConnection.socketBaseUrl,
          socketPath: cloudConnection.socketPath,
          getToken: cloudConnection.getToken,
          account: cloudConnection.account,
          redirectOnUnauthorized: false,
        }
      : undefined
  )
  if (!isDesktopRuntime()) return cloudServices

  const localServices = createLocalAppServices({ user: cloudConnection?.user })
  const cloudProjectSpaceApi = createCloudProjectSpaceApi(cloudServices.deliveryApi!)
  return {
    ...cloudServices,
    localParticipationIdentity: localServices.localParticipationIdentity,
    localIssueHumanRequestsApi: localServices.localIssueHumanRequestsApi,
    localProjectChatClient: localServices.localProjectChatClient,
    aitableApi: localServices.aitableApi,
    dwsApi: localServices.dwsApi,
    externalIssueApi: localServices.externalIssueApi,
    projectSpaceApis: {
      local: localServices.deliveryApi,
      cloud: cloudProjectSpaceApi,
      defaultLocation: 'cloud',
    },
    projectSpaceDetailServices: {
      local: localServices.projectSpaceDetailServices?.local,
      cloud: cloudServices.projectSpaceDetailServices?.cloud,
    },
  }
}
