import { cloudAutomationTargetsKey, eligibleCloudAutomationDevices } from './cloudAutomationDevices'
import type { RuntimeTaskArchiveRequest } from '../../../../packages/chat-core/src/runtime-management-types'
import {
  createLocalDevicePluginApi,
  resolveLocalPluginDeviceRouteId,
} from '@/features/plugins/pluginDeviceApi'
import { createReplyPredictionApi } from '@/api/runtime/replyPredictionApi'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import {
  hasNativeModelReference,
  isNativeModelRuntimeMethod,
} from '../../../electron/src/host/model-interface-runtime'
import {
  assertLocalRuntimeSidebarIdentity,
  getLocalRuntimeSourceIdentity,
  isInvalidLocalRuntimeIdentityError,
  type LocalRuntimeSidebarOptions,
  type LocalRuntimeSidebarIdentity,
} from '@/lib/local-runtime-sidebar-identity'
import {
  listRuntimeProviders,
  resolveRuntimeProviderExtension,
  type ProjectDevicePluginApi,
} from '@/providers'
import {
  AmbiguousExecutorIdentityError,
  attachDeletedDeviceIds,
  attachRegisteredDeviceIds,
  createWorkbenchDeviceResolver,
  getWorkbenchDeviceIds,
  LOCAL_WORKBENCH_DEVICE_ALIAS as LOCAL_DEVICE_ID,
  mergeDeviceLists,
  readDeletedDeviceIds,
  readRegisteredDeviceIds,
  workbenchDevicesShareRuntimeIdentity,
} from '@/lib/workbench-device'
import { mergeRuntimeWorkLists as mergeRuntimeWorkPair } from '@/features/workbench/runtimeWorkMerge'
import { createBackendWorkbenchServices } from '@/api/backend/backendServices'
import { createRequestCache } from '@wegent/chat-core/request-cache'
import type { SocketAccount } from '@wegent/chat-core'
import { runtimeExecutionSnapshot } from '@wegent/chat-core/runtime-execution-snapshot'
import { indexRuntimeDevices } from './runtimeDeviceDirectory'
import { logRuntimeExecutionProjection } from './runtimeExecutionProjectionDiagnostics'
import { ApiError, createHttpClient } from '@/api/http'
import { createPluginApi } from '@/api/plugins'
import {
  createCloudRuntimeIpcClient,
  RUNTIME_TRANSCRIPT_ACK_TIMEOUT_MS,
} from '@/api/backend/runtimeIpc'
import { createExecutorClientFromApis } from '@/api/executorAccess'
import {
  createAutomationApiFromIpc,
  createLocalAppServices,
  createRuntimeWorkApiFromIpc,
  materializeCodexTaskModelConfig,
} from '@/api/local/localServices'
import { createRuntimeChatStream } from '@/api/runtime/runtimeChatStream'
import { REMOTE_TEAM_BACKEND_UNSUPPORTED } from '@/api/runtimeWork'
import type { ChatStreamHandlers } from '@/stream/chatStream'
import { createCloudProjectSpaceApi } from './cloudProjectSpaceApi'
import { createCloudArchiveCache } from './cloudArchiveCache'
import { createModelCatalog } from './modelCatalog'
import { createRemoteDeviceCatalogRegistry } from './remoteDeviceCatalog'
import {
  canonicalCloudTaskPort,
  registeredCloudDeviceId,
  registeredCloudDeviceIdentity,
} from './canonicalCloudTaskPort'

const PEER_APP_WORKSPACE_READ_COMMAND_KEYS = new Set([
  'workspace_tree',
  'workspace_read_text_file',
  'workspace_read_file_chunk',
  'git_branch',
  'git_branch_list',
  'git_is_worktree',
  'git_branch_diff',
  'git_branch_diff_shortstat',
  'git_diff_unstaged',
  'git_diff_staged',
  'git_diff_last_commit',
  'git_status_porcelain',
  'git_remote_url',
  'turn_file_changes_review',
])
const PEER_DIRECTORY_LIST_PAGE_SIZE = 200
const PEER_DIRECTORY_LIST_MAX_PAGES = 5

interface PeerDirectoryListResponse {
  directories?: string[]
  hasMore?: boolean
  nextCursor?: string | null
  truncated?: boolean
}
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import {
  notifyWorkbenchArchivesChanged,
  notifyWorkbenchCloudSearchResults,
  rememberSearchResults,
  notifyWorkbenchAutomationsChanged,
} from '@/features/workbench/workbenchCloudDataEvents'
import { requestCloudModelCatalogSync } from '@/features/model-settings/cloudModelCatalogSyncRequest'
import { LOCAL_MODEL_NAME_PREFIX } from '@/features/model-settings/localModelSettings'
import type { RuntimeWorkListRequestOptions } from '@/api/runtimeWork'
import {
  isAppDeviceRegistration,
  isCurrentAppDevice,
  isCurrentAppDeviceId,
} from '@/lib/app-device-registration'
import { isRemoteTaskDevice, isUsableDevice } from '@/lib/device-capabilities'
import {
  normalizeAbsoluteWorkspacePath,
  normalizeWorkspaceFileChunk,
  normalizeWorkspaceTextFile,
  normalizeWorkspaceTree,
  splitAbsoluteWorkspaceFilePath,
} from '@/lib/workspace-file-contract'
import { shouldUseCloudDeviceCommand } from '@extensions/device-command-routing'
import { readElectronLocalFile } from '@/lib/electron-local-file'
import { logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'
import type { LocalExecutorEvent } from '@/desktop/localExecutor'
import { EMPTY_RUNTIME_WORK } from '@/features/workbench/workbenchCloudStatus'
import { supportsCloudExecution } from '@/features/cloud-connection/modelExecution'
import type {
  Attachment,
  ArchivedConversationsListRequest,
  DeleteDeviceWorkspaceRequest,
  DeviceCommandResponse,
  DeviceInfo as RuntimeDeviceInfo,
  DeviceWorkspacePrepareRequest,
  RuntimeArchivedConversationCleanupResponse,
  RuntimeCompactRequest,
  RuntimeRollbackRequest,
  RuntimeFileChangesRevertRequest,
  RuntimeGlobalIMNotificationUpdateRequest,
  RuntimeIMNotificationPresenceUpdateRequest,
  RuntimeLocalProjectUpsertRequest,
  RuntimeSendRequest,
  RuntimeSidebarMutationResponse,
  RuntimeTaskAddress,
  RuntimeTaskCancelRequest,
  RuntimeTaskCreateRequest,
  RuntimeTaskForkRequest,
  RuntimeTaskIMNotificationSubscriptionRequest,
  RuntimeTranscriptRequest,
  RuntimeTranscriptSearchRequest,
  RuntimeWorkspaceOpenRequest,
  RuntimeWorkspaceOpenResponse,
  RuntimeWorkspaceRemoveRequest,
  RuntimeWorkspaceRenameRequest,
  RuntimeWorkListResponse,
  RuntimeWorkSearchRequest,
  RuntimeWorkSearchResponse,
  RuntimeWorkSearchItem,
  UnifiedModel,
  UnifiedModelListResponse,
  User,
} from '@/types/api'
import type { Automation } from '@/types/automation'
import type { DeviceInfo } from '@/types/devices'
import { mergeProjectPluginCatalogs } from '@/features/plugins/projectPluginCatalog'

async function uploadLocalAttachmentToCloud(
  attachment: Attachment,
  uploadAttachment: (file: File) => Promise<Attachment>
): Promise<Attachment> {
  const localPath = attachment.local_path?.trim()
  if (!localPath) {
    throw new Error(`Attachment ${attachment.filename} has no local file path`)
  }

  const payload = {
    name: attachment.filename,
    bytes: Array.from(await readElectronLocalFile(localPath)),
  }
  if (!payload) {
    throw new Error(`Attachment file is unavailable: ${attachment.filename}`)
  }

  const file = new File([Uint8Array.from(payload.bytes)], attachment.filename || payload.name, {
    type: attachment.mime_type || 'application/octet-stream',
  })
  return uploadAttachment(file)
}

export interface HybridWorkbenchServicesOptions {
  backendUrl?: string
  apiBaseUrl: string
  socketBaseUrl: string
  socketPath: string
  getToken: () => string | null
  account?: SocketAccount
  user: User
}

function runtimeAddressDebug(address: RuntimeTaskAddress): Record<string, unknown> {
  return {
    deviceId: address.deviceId,
    taskId: address.taskId,
    workspacePath: address.workspacePath ?? null,
  }
}

function isRuntimeCodexModel(model: UnifiedModel): boolean {
  return listRuntimeProviders().some(provider =>
    provider.modelPolicy.isManagedRuntimeModel?.(model)
  )
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function cloudExecutableModels(models: UnifiedModel[]): UnifiedModel[] {
  return models.filter(supportsCloudExecution)
}

function normalizedModelId(model: UnifiedModel): string {
  return model.modelId?.trim().toLowerCase() || ''
}

function canonicalModelKey(model: UnifiedModel): string {
  return [
    model.type,
    model.name.trim().toLowerCase(),
    model.namespace?.trim().toLowerCase() ?? '',
    model.resourceUserId ?? '',
  ].join(':')
}

function mergeModelCatalogs(
  localModels: UnifiedModel[],
  cloudModels: UnifiedModel[]
): UnifiedModel[] {
  const localCodexModelIds = new Set(
    localModels.filter(isRuntimeCodexModel).map(normalizedModelId).filter(Boolean)
  )
  const seenModelKeys = new Set(localModels.map(canonicalModelKey))
  const uniqueCloudModels = cloudModels.filter(model => {
    const key = canonicalModelKey(model)
    if (seenModelKeys.has(key)) return false
    if (
      isRuntimeCodexModel(model) &&
      normalizedModelId(model) &&
      localCodexModelIds.has(normalizedModelId(model))
    ) {
      return false
    }
    seenModelKeys.add(key)
    return true
  })
  return [...localModels, ...uniqueCloudModels]
}

function modelIdentityForLog(model: UnifiedModel): Record<string, unknown> {
  return {
    name: model.name,
    displayName: model.displayName ?? null,
    type: model.type,
    provider: model.provider ?? null,
    modelId: model.modelId ?? null,
    namespace: model.namespace ?? null,
    resourceUserId: model.resourceUserId ?? null,
  }
}

function removeCurrentAppCloudRuntimeWork(
  cloudWork: RuntimeWorkListResponse,
  localDeviceIds: Set<string>
): RuntimeWorkListResponse {
  const projects = cloudWork.projects
    .map(projectWork => {
      const deviceWorkspaces = projectWork.deviceWorkspaces.filter(
        workspace => !isCurrentAppDeviceId(workspace.deviceId, localDeviceIds)
      )
      return {
        ...projectWork,
        deviceWorkspaces,
        totalTasks: deviceWorkspaces.reduce(
          (total, workspace) => total + workspace.tasks.length,
          0
        ),
      }
    })
    .filter(projectWork => projectWork.deviceWorkspaces.length > 0)
  const chats = cloudWork.chats.filter(
    workspace => !isCurrentAppDeviceId(workspace.deviceId, localDeviceIds)
  )

  return {
    projects,
    chats,
    totalTasks:
      projects.reduce((total, projectWork) => total + (projectWork.totalTasks ?? 0), 0) +
      chats.reduce((total, workspace) => total + workspace.tasks.length, 0),
  }
}

function emptyCleanupResponse(): RuntimeArchivedConversationCleanupResponse {
  return {
    success: true,
    deleted: false,
    taskCount: 0,
    targetCount: 0,
    cleanableCount: 0,
    skippedCount: 0,
    errorCount: 0,
    bytes: 0,
    results: [],
  }
}

function mergeSearchResults(
  localResults: RuntimeWorkSearchResponse,
  cloudResults: RuntimeWorkSearchResponse,
  limit?: number
): RuntimeWorkSearchResponse {
  const items = [...localResults.items, ...cloudResults.items].sort(compareSearchItemUpdatedAt)
  return {
    items: typeof limit === 'number' && limit > 0 ? items.slice(0, limit) : items,
  }
}

function compareSearchItemUpdatedAt(
  left: RuntimeWorkSearchItem,
  right: RuntimeWorkSearchItem
): number {
  const leftTime = left.updatedAt ? new Date(left.updatedAt).getTime() : 0
  const rightTime = right.updatedAt ? new Date(right.updatedAt).getTime() : 0
  return rightTime - leftTime
}

function requestCacheKey(value: object): string {
  return JSON.stringify(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
  )
}

function withoutSearchSource(data: RuntimeWorkSearchRequest): RuntimeWorkSearchRequest {
  const request = { ...data }
  delete request.source
  return request
}

function withoutArchiveSource(
  data: ArchivedConversationsListRequest = {}
): ArchivedConversationsListRequest {
  const request = { ...data }
  delete request.source
  return request
}

function cloudDeviceIdFromData(data?: Record<string, unknown> | null): string | undefined {
  if (!data) return undefined
  const direct = stringField(data, 'deviceId') ?? stringField(data, 'device_id')
  if (direct) return direct
  const address = recordValue(data.address)
  return stringField(address, 'deviceId') ?? stringField(address, 'device_id')
}

function projectCloudRuntimeEventDeviceId(
  event: LocalExecutorEvent,
  devices: DeviceInfo[]
): LocalExecutorEvent {
  const eventDeviceId = cloudDeviceIdFromData(event.payload)
  if (!eventDeviceId) return event

  const device = createWorkbenchDeviceResolver(devices).resolve(eventDeviceId)
  const logicalDeviceId = device?.device_id.trim()
  if (!logicalDeviceId || logicalDeviceId === eventDeviceId) return event

  return {
    ...event,
    payload: {
      ...event.payload,
      deviceId: logicalDeviceId,
      device_id: logicalDeviceId,
    },
  }
}

export function createHybridWorkbenchServices(
  options: HybridWorkbenchServicesOptions
): WorkbenchServices {
  const { getToken, account } = options
  const cloudRuntimeTransport = createCloudRuntimeIpcClient({
    account,
    socketBaseUrl: options.socketBaseUrl,
    socketPath: options.socketPath,
    getToken,
  })
  const cloudRuntimeIpc = {
    ...cloudRuntimeTransport,
    request: async <T>(
      method: string,
      params?: Record<string, unknown>,
      deviceId?: string,
      ...optionsForRequest: [timeoutMs?: number, signal?: AbortSignal]
    ): Promise<T> => {
      account?.signal.throwIfAborted()
      return isNativeModelRuntimeMethod(method) && hasNativeModelReference(params)
        ? invokeDesktopHost<T>(
            'modelConfiguration.requestRuntime',
            {
              method,
              params,
              deviceId,
              timeoutMs: optionsForRequest[0],
              expectedUserId: options.user.id,
              target: {
                apiBaseUrl: options.apiBaseUrl,
                socketBaseUrl: options.socketBaseUrl,
                socketPath: options.socketPath,
              },
            },
            account?.signal
          )
        : cloudRuntimeTransport.request<T>(method, params, deviceId, ...optionsForRequest)
    },
  }
  const cloudServices = createBackendWorkbenchServices({
    account,
    apiBaseUrl: options.apiBaseUrl,
    socketBaseUrl: options.socketBaseUrl,
    socketPath: options.socketPath,
    getToken,
    redirectOnUnauthorized: false,
    transportKind: 'backend-relay',
    runtimeIpc: cloudRuntimeIpc,
  })
  const cloudModelGateway = {
    baseUrl: `${options.apiBaseUrl.replace(/\/+$/, '')}/runtime-work/llm-responses-proxy`,
    get apiKey() {
      const token = getToken()
      if (!token) throw new ApiError('Cloud authorization expired', 401)
      return token
    },
    ...(options.backendUrl ? { backendUrl: options.backendUrl } : {}),
  }
  const materializeRuntimeTask = async (request: RuntimeTaskCreateRequest) => {
    try {
      return await cloudServices.runtimeWorkApi!.materializeRuntimeTask(request)
    } catch (error) {
      if (isUnsupportedRuntimeMaterialization(error)) {
        throw new Error(REMOTE_TEAM_BACKEND_UNSUPPORTED, { cause: error })
      }
      throw error
    }
  }
  const localProjectServices = createLocalAppServices({
    cloudModelGateway,
    listCloudModels: () => cloudServices.agentResourceApi!.listModels(),
    resolveCloudModel: (name, type) =>
      cloudServices.modelApi.getModel!(name, type, 'wework', 'llm'),
    user: options.user,
  })
  const connectionDependencyPlugins = createLocalDevicePluginApi(
    createPluginApi(
      createHttpClient({
        baseUrl: options.apiBaseUrl,
        getToken,
        signal: account?.signal,
        redirectOnUnauthorized: false,
      }),
      options.apiBaseUrl
    ),
    deviceId =>
      resolveLocalPluginDeviceRouteId(deviceId, {
        apiBaseUrl: options.apiBaseUrl,
        token: getToken(),
      })
  )
  const identityRequests = createRequestCache()
  const localServices = createLocalAppServices({
    connectionDependencyPlugins,
    listCloudInstalledPlugins: deviceId =>
      connectionDependencyPlugins.listInstalledPlugins(deviceId).then(response => response.items),
    cloudModelGateway,
    listCloudModels: () => cloudServices.agentResourceApi!.listModels(),
    resolveCloudModel: (name, type) =>
      cloudServices.modelApi.getModel!(name, type, 'wework', 'llm'),
    user: options.user,
    materializeRuntimeTask,
    resolveCloudDeviceId: (boundDeviceId): Promise<string> =>
      registeredCloudDeviceId(
        LOCAL_DEVICE_ID,
        id =>
          identityRequests.get(id, () => localServices.standInApi!.deviceIdentity(id), 'in-flight'),
        boundDeviceId
      ),
  })
  const cloudRuntimeApis = new Map<
    string,
    {
      isAppDevice: boolean
      api: NonNullable<WorkbenchServices['runtimeWorkApi']>
    }
  >()
  const cloudAutomationApis = new Map<string, NonNullable<WorkbenchServices['automationApi']>>()
  const rememberedCloudAutomations = new Map<string, Automation[]>()
  const cloudAutomationRequests = new Map<string, Promise<void>>()
  const automationDevices = new Map<string, string>()
  const localDeviceIds = new Set<string>([LOCAL_DEVICE_ID])
  let rememberedLocalDevices: DeviceInfo[] = []
  const localRuntimeInstanceIds = new Set<string>()
  const localRuntimeProjectKeys = new Set<string>()
  let rememberedCloudDevices: DeviceInfo[] = []
  let rememberedAppDeviceRegistrations: DeviceInfo[] = []
  const appDeviceRegistrationIndex = new Map<string, DeviceInfo | null>()
  let rememberedCloudDevicesRevision = 0
  let nextCloudDevicesRevision = 1
  let unscopedLocalDevicesRequest: Promise<DeviceInfo[]> | null = null
  let unscopedCloudDevicesRequest: Promise<DeviceInfo[]> | null = null
  const cloudDevicesRequestsBySignal = new WeakMap<AbortSignal, Promise<DeviceInfo[]>>()
  const localModels = createModelCatalog('local', async (signal, forceRefresh) => {
    const response = await localServices.modelApi.listModels({ signal, forceRefresh })
    return response.data
  })
  const cloudModels = createModelCatalog('cloud', async (signal, forceRefresh) => {
    const response = await cloudServices.modelApi.listModels({ signal, forceRefresh })
    console.info('[Wework] Cloud model catalog loaded', {
      count: response.data.length,
      models: response.data.map(modelIdentityForLog),
    })
    return cloudExecutableModels(response.data)
  })
  const rememberedCloudSearch = new Map<string, RuntimeWorkSearchResponse>()
  const cloudSearchRequests = new Map<string, Promise<void>>()
  const cloudArchives = createCloudArchiveCache(notifyWorkbenchArchivesChanged)
  const projectDevicePluginApis = new Map<string, ProjectDevicePluginApi>()
  const indexDevices = () =>
    indexRuntimeDevices(
      rememberedLocalDevices,
      rememberedCloudDevices,
      rememberedAppDeviceRegistrations
    )
  let runtimeDevices = indexDevices()
  const observeProjectPluginDevice = (api: ProjectDevicePluginApi, id: string) => {
    const localSource = runtimeDevices.resolveLocal(id)
    api.observeDevice?.(runtimeDevices.resolve(localSource?.runtime_instance_id || id))
  }
  const refreshRuntimeDevices = () => {
    runtimeDevices = indexDevices()
    projectDevicePluginApis.forEach(observeProjectPluginDevice)
  }

  const rememberLocalDevices = (devices: DeviceInfo[]) => {
    if (
      rememberedLocalDevices.some(
        previous =>
          !devices.some(
            current =>
              previous.device_id === current.device_id &&
              previous.runtime_instance_id === current.runtime_instance_id
          )
      )
    ) {
      localRuntimeProjectKeys.clear()
    }
    rememberedLocalDevices = devices
    localDeviceIds.clear()
    localDeviceIds.add(LOCAL_DEVICE_ID)
    localRuntimeInstanceIds.clear()
    devices.forEach(device => {
      localDeviceIds.add(device.device_id)
      if (device.runtime_instance_id) {
        localRuntimeInstanceIds.add(device.runtime_instance_id)
      }
    })
    refreshRuntimeDevices()
  }
  const revokeLocalRuntimeIdentity = () => {
    identityRequests.invalidate()
    rememberedLocalDevices = []
    runtimeDevices = indexDevices()
    localDeviceIds.clear()
    localDeviceIds.add(LOCAL_DEVICE_ID)
    localRuntimeInstanceIds.clear()
    localRuntimeProjectKeys.clear()
    projectDevicePluginApis.forEach(api => api.invalidate?.())
  }
  const reconcileLocalRuntimeIdentity = (identity: LocalRuntimeSidebarIdentity | null) => {
    if (
      !identity ||
      rememberedLocalDevices.some(
        device =>
          device.device_id !== identity.deviceId ||
          device.runtime_instance_id !== identity.runtimeInstanceId
      )
    ) {
      revokeLocalRuntimeIdentity()
    }
  }
  const getLocalRuntimeSidebarIdentity = async () => {
    try {
      const identity = (await localServices.getLocalRuntimeSidebarIdentity?.()) ?? null
      reconcileLocalRuntimeIdentity(identity)
      return identity
    } catch (error) {
      if (isInvalidLocalRuntimeIdentityError(error)) revokeLocalRuntimeIdentity()
      throw error
    }
  }
  const rememberCloudDevices = (
    devices: DeviceInfo[],
    appDeviceRegistrations: DeviceInfo[],
    revision: number
  ) => {
    if (revision < rememberedCloudDevicesRevision) return
    const automationTargetsChanged =
      cloudAutomationTargetsKey(rememberedCloudDevices) !== cloudAutomationTargetsKey(devices)
    rememberedCloudDevices = devices
    rememberedAppDeviceRegistrations = appDeviceRegistrations
    appDeviceRegistrationIndex.clear()
    for (const registration of appDeviceRegistrations) {
      for (const id of new Set(getWorkbenchDeviceIds(registration))) {
        appDeviceRegistrationIndex.set(id, appDeviceRegistrationIndex.has(id) ? null : registration)
      }
    }
    rememberedCloudDevicesRevision = revision
    refreshRuntimeDevices()
    if (automationTargetsChanged) notifyWorkbenchAutomationsChanged()
  }
  const rememberLocalRuntimeWorkDevices = (work: RuntimeWorkListResponse) => {
    work.projects.forEach(project => {
      localRuntimeProjectKeys.add(project.project.key)
      project.deviceWorkspaces.forEach(workspace => {
        if (workspace.workspaceSource !== 'remote') localDeviceIds.add(workspace.deviceId)
      })
    })
    work.chats.forEach(workspace => localDeviceIds.add(workspace.deviceId))
  }
  const isLocalDeviceId = (deviceId?: string | null) =>
    Boolean(deviceId && (localDeviceIds.has(deviceId) || runtimeDevices.localAliases.has(deviceId)))
  const runtimeApiForExecution = (deviceId?: string | null) =>
    runtimeApiForDevice(deviceId, { refreshOffline: true })
  const runtimeApiForCreate = async (
    deviceId: string | null | undefined,
    taskId: string | undefined
  ) => {
    const discoveryRequired = !deviceId || !runtimeDevices.resolve(deviceId)
    const api = await runtimeApiForExecution(deviceId)
    const route = api === localServices.runtimeWorkApi ? 'local' : 'cloud'
    logRuntimeTaskCreateStage('hybrid-route-resolved', {
      taskId: taskId ?? null,
      deviceId: deviceId ?? null,
      route,
      discoveryRequired,
    })
    return api
  }
  const archiveAllCloudConversationsInBackground = () => {
    void Promise.resolve()
      .then(() => cloudServices.runtimeWorkApi!.archiveAllConversations())
      .then(response => {
        if (!response.accepted && !response.acceptedCount) return
        cloudArchives.invalidate()
        notifyWorkbenchArchivesChanged()
      })
      .catch(error => {
        console.warn('[Wework] Failed to archive cloud conversations in background', error)
      })
  }
  const cloudRuntimeApi = (deviceId?: string | null) => {
    const logicalDeviceId = deviceId?.trim()
    if (!logicalDeviceId) {
      throw new Error('Cloud runtime deviceId is required')
    }
    const isAppDevice = runtimeDevices.cloudApps.has(logicalDeviceId)
    const cached = cloudRuntimeApis.get(logicalDeviceId)
    if (cached?.isAppDevice === isAppDevice) return cached.api
    if (isAppDevice) {
      // Personal App tasks use the same Backend task contract as Mobile. The
      // target keeps its own model catalog and installation-local settings.
      const api = {
        ...cloudServices.runtimeWorkApi!,
        async createRuntimeTask(
          data: RuntimeTaskCreateRequest,
          beforeDispatch?: () => Promise<void>
        ) {
          // The App HTTP create contract drops sideSource. Never bill a fresh
          // conversation when the user asked to inherit the native ACP session.
          if (data.sideSource?.runtime === 'acp') {
            throw new Error('remote-app-side-source-unsupported')
          }
          try {
            return await cloudServices.runtimeWorkApi!.createRuntimeTask(data, beforeDispatch)
          } catch (error) {
            if (data.wegentTeamId && rejectsRuntimeTaskCreateV3(error)) {
              throw new Error(REMOTE_TEAM_BACKEND_UNSUPPORTED, { cause: error })
            }
            throw error
          }
        },
        listRuntimeWork: (requestOptions?: RuntimeWorkListRequestOptions) =>
          cloudServices.runtimeWorkApi!.listRuntimeWork({
            ...requestOptions,
            deviceId: logicalDeviceId,
          }),
        searchRuntimeWork: (request: RuntimeWorkSearchRequest) =>
          cloudRuntimeIpc.request<RuntimeWorkSearchResponse>(
            'runtime.tasks.search',
            { ...request },
            logicalDeviceId
          ),
        openRuntimeWorkspace: (request: RuntimeWorkspaceOpenRequest) =>
          cloudRuntimeIpc.request<RuntimeWorkspaceOpenResponse>(
            'runtime.workspaces.open',
            { ...request },
            logicalDeviceId
          ),
        renameRuntimeWorkspace: (request: RuntimeWorkspaceRenameRequest) =>
          cloudRuntimeIpc.request<RuntimeWorkspaceOpenResponse>(
            'runtime.workspaces.rename',
            { ...request },
            logicalDeviceId
          ),
        removeRuntimeWorkspace: (request: RuntimeWorkspaceRemoveRequest) =>
          cloudRuntimeIpc.request<RuntimeWorkspaceOpenResponse>(
            'runtime.workspaces.remove',
            { ...request },
            logicalDeviceId
          ),
      }
      cloudRuntimeApis.set(logicalDeviceId, { isAppDevice, api })
      return api
    }
    const api = createRuntimeWorkApiFromIpc(
      (method, params, _deviceId, requestOptions) => {
        const handle = params?.runtimeHandle as { wegentTeam?: { id?: number } } | undefined
        if (method === 'runtime.tasks.create' && handle?.wegentTeam?.id) {
          // The Backend caps execution at 600 seconds and allows five more for its ACK.
          return cloudRuntimeIpc.request(method, params, logicalDeviceId, 605_000)
        }
        return method === 'runtime.tasks.transcript'
          ? cloudRuntimeIpc.request(
              method,
              params,
              logicalDeviceId,
              RUNTIME_TRANSCRIPT_ACK_TIMEOUT_MS,
              requestOptions?.signal
            )
          : cloudRuntimeIpc.request(method, params, logicalDeviceId)
      },
      async () => logicalDeviceId,
      {
        resolveDeviceId: async data => cloudDeviceIdFromData(data) ?? logicalDeviceId,
        cloudModelGateway,
        user: options.user,
        transportLabel: 'Cloud',
        syncConfiguredModelCatalog: true,
        requestModelCatalogSync: requestCloudModelCatalogSync,
        materializeRuntimeTask,
        resolveDeviceName: deviceId =>
          rememberedCloudDevices.find(device => device.device_id === deviceId)?.name,
      }
    ) as unknown as NonNullable<WorkbenchServices['runtimeWorkApi']>
    cloudRuntimeApis.set(logicalDeviceId, { isAppDevice, api })
    return api
  }
  const runtimeApi = (deviceId?: string | null, getCloudRuntimeApi = cloudRuntimeApi) =>
    isLocalDeviceId(deviceId) ? localServices.runtimeWorkApi! : getCloudRuntimeApi(deviceId)
  const cloudRuntimeHttpApi = () => cloudServices.runtimeWorkApi!
  const automationApiForDevice = (deviceId?: string | null) => {
    const logicalDeviceId = deviceId?.trim()
    if (!logicalDeviceId || isLocalDeviceId(logicalDeviceId)) {
      return localServices.automationApi!
    }
    const cached = cloudAutomationApis.get(logicalDeviceId)
    if (cached) return cached
    const request = <T>(method: string, params?: Record<string, unknown>) =>
      cloudRuntimeIpc.request<T>(method, params, logicalDeviceId)
    const api = createAutomationApiFromIpc(
      request,
      (method, params) => request(method, params as Record<string, unknown>),
      {
        resolveDeviceId: async data => cloudDeviceIdFromData(data) ?? logicalDeviceId,
        cloudModelGateway,
        user: options.user,
        syncConfiguredModelCatalog: true,
        prepareRuntimeModel: data => runtimeApi(logicalDeviceId).prepareRuntimeModel(data),
      },
      logicalDeviceId,
      'cloud'
    )
    cloudAutomationApis.set(logicalDeviceId, api)
    return api
  }
  const deviceApi = (deviceId?: string | null) =>
    isLocalDeviceId(deviceId) ? localServices.deviceApi : cloudServices.deviceApi
  const routeByAddress = (
    address: RuntimeTaskAddress,
    getCloudRuntimeApi?: typeof cloudRuntimeApi
  ) => runtimeApi(address.deviceId, getCloudRuntimeApi)
  // A restored conversation can send before the device catalog has loaded.
  // Routing needs only the IPC identity, never the optional worktree capabilities.
  const discoverLocalRuntime = () =>
    identityRequests.get(
      'runtime',
      async () => {
        const previous = rememberedLocalDevices
        const device = await localServices.getLocalRuntimeDevice()
        if (rememberedLocalDevices === previous) rememberLocalDevices([device])
      },
      'in-flight'
    )
  const runtimeApiForMessage = async ({ address, origin }: RuntimeSendRequest) => {
    const api = localDeviceIds.has(address.deviceId)
      ? localServices.runtimeWorkApi!
      : await runtimeApiForExecution(address.deviceId)
    if (api !== localServices.runtimeWorkApi) return api
    const savedOrigin = address.runtimeHandle?.origin as { projectStore?: string } | undefined
    return origin?.projectStore === 'local' || savedOrigin?.projectStore === 'local'
      ? localProjectServices.runtimeWorkApi!
      : api
  }

  const fetchLocalDevices = async (signal?: AbortSignal) => {
    const devices = signal
      ? await localServices.deviceApi.listDevices({ signal })
      : await localServices.deviceApi.listDevices()
    rememberLocalDevices(devices)
    return devices
  }
  const listLocalDevices = (signal?: AbortSignal) => {
    if (signal) return fetchLocalDevices(signal)
    // Concurrent route misses should share the live device and capability read.
    unscopedLocalDevicesRequest ??= fetchLocalDevices().finally(() => {
      unscopedLocalDevicesRequest = null
    })
    return unscopedLocalDevicesRequest
  }
  const fetchCloudDevices = async (signal?: AbortSignal, deletedDeviceIds?: readonly string[]) => {
    const revision = nextCloudDevicesRevision
    nextCloudDevicesRevision += 1
    const deviceRequestOptions = {
      ...(signal ? { signal } : {}),
      ...(deletedDeviceIds && deletedDeviceIds.length > 0 ? { deletedDeviceIds } : {}),
    }
    const [local, cloud] = await Promise.allSettled([
      rememberedLocalDevices.length === 0 ? listLocalDevices(signal) : rememberedLocalDevices,
      Object.keys(deviceRequestOptions).length > 0
        ? cloudServices.deviceApi.listDevices(deviceRequestOptions)
        : cloudServices.deviceApi.listDevices(),
    ])
    signal?.throwIfAborted()
    if (cloud.status === 'rejected') throw cloud.reason
    if (local.status === 'rejected')
      console.warn('[Wework] Local identity unavailable during cloud discovery', local.reason)
    const discoveredDevices = cloud.value
    const devices = discoveredDevices.filter(
      device =>
        isRemoteTaskDevice(device) &&
        (device.device_type !== 'app' ||
          (rememberedLocalDevices.length > 0 &&
            !isLocalDeviceId(device.device_id) &&
            !rememberedLocalDevices.some(local =>
              workbenchDevicesShareRuntimeIdentity(local, device)
            )))
    )
    const appDeviceRegistrations = discoveredDevices.filter(isAppDeviceRegistration)
    rememberCloudDevices(devices, appDeviceRegistrations, revision)
    // Retain aliases of still-registered remote App devices even when remote access is
    // disabled, offline, or temporarily filtered out so their projects/pins are never pruned.
    const registeredAppDeviceIds = appDeviceRegistrations.flatMap(registration =>
      !isCurrentAppDevice(registration, localDeviceIds) &&
      !rememberedLocalDevices.some(local =>
        workbenchDevicesShareRuntimeIdentity(local, registration)
      )
        ? getWorkbenchDeviceIds(registration)
        : []
    )
    attachRegisteredDeviceIds(devices, registeredAppDeviceIds, rememberedLocalDevices)
    return attachDeletedDeviceIds(devices, readDeletedDeviceIds(discoveredDevices), [
      ...rememberedLocalDevices,
      ...appDeviceRegistrations,
    ])
  }
  const listCloudDevices = (
    signal?: AbortSignal,
    deletedDeviceIds?: readonly string[]
  ): Promise<DeviceInfo[]> => {
    if (signal) {
      // Explicit deletion checks always read their requested IDs. The returned
      // inventory also satisfies ordinary project discovery in the same refresh.
      if (!deletedDeviceIds?.length) {
        const existing = cloudDevicesRequestsBySignal.get(signal)
        if (existing) return existing
      }
      const request = fetchCloudDevices(signal, deletedDeviceIds)
      cloudDevicesRequestsBySignal.set(signal, request)
      return request
    }
    if (deletedDeviceIds?.length) return fetchCloudDevices(signal, deletedDeviceIds)
    if (unscopedCloudDevicesRequest) return unscopedCloudDevicesRequest
    const request = fetchCloudDevices().finally(() => {
      if (unscopedCloudDevicesRequest === request) {
        unscopedCloudDevicesRequest = null
      }
    })
    unscopedCloudDevicesRequest = request
    return request
  }
  const projectDevicePluginApi = (deviceId: string): ProjectDevicePluginApi => {
    const cached = projectDevicePluginApis.get(deviceId)
    if (cached) return cached
    const pluginService = resolveRuntimeProviderExtension('plugins')
    const local = pluginService.createLocalProjectDevicePluginApi(deviceId)
    const remote = pluginService.createRemoteProjectDevicePluginApi(
      deviceId,
      (rpcMethod, rpcParams) => cloudRuntimeIpc.request(rpcMethod, rpcParams, deviceId)
    )
    const resolve = async () => {
      const runtime = await runtimeApiForDevice(deviceId)
      account?.signal.throwIfAborted()
      return runtime === localServices.runtimeWorkApi ? local : remote
    }
    const api: ProjectDevicePluginApi = {
      observeDevice: device => remote.observeDevice?.(device),
      invalidate() {
        local.invalidate?.()
        remote.invalidate?.()
      },
      checkSupport: async () => (await resolve()).checkSupport?.(),
      readInstalledPlugins: async () => (await resolve()).readInstalledPlugins(),
      setPluginEnabled: async (plugin, enabled) =>
        (await resolve()).setPluginEnabled(plugin, enabled),
      readState: async params => (await resolve()).readState(params),
      installAvailablePlugin: async item => (await resolve()).installAvailablePlugin(item),
    }
    projectDevicePluginApis.set(deviceId, api)
    observeProjectPluginDevice(api, deviceId)
    return api
  }
  const runtimeApiForDevice = async (deviceId?: string | null, { refreshOffline = false } = {}) => {
    const normalizedDeviceId = deviceId?.trim()
    if (!normalizedDeviceId) {
      throw new Error('executor-not-found:missing-device-id')
    }

    const resolveDevice = () => runtimeDevices.resolve(normalizedDeviceId)
    let device = resolveDevice()
    if (!device || (device.device_type === 'local' && !isUsableDevice(device))) {
      await discoverLocalRuntime()
      device = resolveDevice()
    }
    if (!device || (refreshOffline && isRemoteTaskDevice(device) && !isUsableDevice(device))) {
      await listCloudDevices()
      device = resolveDevice()
    }
    if (!device) {
      const registration = appDeviceRegistrationIndex.get(normalizedDeviceId)
      if (registration?.runtime_features?.remoteTaskAccess?.enabled === false) {
        throw Object.assign(new Error(`executor-not-found:${normalizedDeviceId}`), {
          code: 'remote_control_disabled',
        })
      }
      throw new Error(`executor-not-found:${normalizedDeviceId}`)
    }
    if (!isUsableDevice(device)) {
      throw new Error(`executor-offline:${normalizedDeviceId}`)
    }
    if (device.device_type === 'local' || isLocalDeviceId(normalizedDeviceId))
      return localServices.runtimeWorkApi!
    if (isRemoteTaskDevice(device)) {
      return cloudRuntimeApi(device.device_id)
    }
    throw new Error(`executor-not-found:${normalizedDeviceId}`)
  }
  const mergeKnownDevices = (
    localDevices: DeviceInfo[],
    cloudDevices: DeviceInfo[]
  ): DeviceInfo[] =>
    mergeDeviceLists(localDevices, [...runtimeDevices.localRegistrations, ...cloudDevices]).filter(
      device =>
        !isAppDeviceRegistration(device) ||
        (isRemoteTaskDevice(device) && !isLocalDeviceId(device.device_id))
    ) as DeviceInfo[]
  const routeLocalSidebarMutation = async (
    deviceId: string,
    options: LocalRuntimeSidebarOptions | undefined,
    mutate: (
      api: NonNullable<WorkbenchServices['runtimeWorkApi']>
    ) => Promise<RuntimeSidebarMutationResponse>
  ) => {
    const identity = options?.localSidebarIdentity
    if (identity) {
      assertLocalRuntimeSidebarIdentity(identity, await getLocalRuntimeSidebarIdentity())
      if (deviceId !== identity.deviceId) throw new Error('local-sidebar-runtime-changed')
      return mutate(localServices.runtimeWorkApi!)
    }
    return mutate(await runtimeApiForDevice(deviceId))
  }
  const listKnownDevices = async (signal?: AbortSignal) =>
    mergeKnownDevices(await listLocalDevices(signal), rememberedCloudDevices)
  const resolveRegisteredCloudDevice = async (deviceId: string): Promise<DeviceInfo | null> =>
    rememberedCloudDevices.find(device => device.device_id === deviceId) ??
    (await listCloudDevices()).find(device => device.device_id === deviceId) ??
    null
  const resolveExecutorDevice = async (deviceId: string): Promise<RuntimeDeviceInfo | null> => {
    const known = runtimeDevices.resolve(deviceId)
    if (known?.device_type === 'remote' || known?.device_type === 'cloud') return known

    await listLocalDevices()
    const current = runtimeDevices.resolve(deviceId)
    if (current) return current

    await listCloudDevices()
    return runtimeDevices.resolve(deviceId)
  }
  const listLocalRuntimeWork = async (
    requestOptions?: Parameters<
      NonNullable<WorkbenchServices['runtimeWorkApi']>['listRuntimeWork']
    >[0]
  ) => {
    try {
      const work = await localServices.runtimeWorkApi!.listRuntimeWork(requestOptions)
      // The IPC layer attaches its identity only after validating both ends of the read.
      const identity = getLocalRuntimeSourceIdentity(work)
      if (!identity) throw new Error('local-sidebar-identity-unavailable')
      reconcileLocalRuntimeIdentity(identity)
      rememberLocalRuntimeWorkDevices(work)
      return work
    } catch (error) {
      if (isInvalidLocalRuntimeIdentityError(error)) revokeLocalRuntimeIdentity()
      throw error
    }
  }
  const listCloudRuntimeWork = async (signal?: AbortSignal) => {
    const localDevices = await listLocalDevices(signal)
    const localRuntimeIds = new Set([
      ...localRuntimeInstanceIds,
      ...localDevices.flatMap(device =>
        device.runtime_instance_id ? [device.runtime_instance_id] : []
      ),
    ])
    const devices = await listCloudDevices(signal)
    const runtimeDevices = devices.filter(
      device =>
        isUsableDevice(device) &&
        !(device.runtime_instance_id && localRuntimeIds.has(device.runtime_instance_id))
    )
    const results = await Promise.allSettled(
      runtimeDevices.map(device =>
        signal
          ? cloudRuntimeApi(device.device_id).listRuntimeWork({ signal })
          : cloudRuntimeApi(device.device_id).listRuntimeWork()
      )
    )
    const failedResult = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    )
    if (failedResult) {
      throw failedResult.reason
    }
    return removeCurrentAppCloudRuntimeWork(
      results.reduce(
        (merged, result) =>
          result.status === 'fulfilled'
            ? mergeRuntimeWorkPair(merged, result.value, {
                devices: mergeKnownDevices(localDevices, devices),
              })
            : merged,
        EMPTY_RUNTIME_WORK
      ),
      localDeviceIds
    )
  }
  const searchCloudRuntimeWork = async (
    data: RuntimeWorkSearchRequest
  ): Promise<RuntimeWorkSearchResponse> => {
    const request = withoutSearchSource(data)
    const devices = await listCloudDevices()
    const results = await Promise.allSettled(
      devices
        .filter(isUsableDevice)
        .map(device => cloudRuntimeApi(device.device_id).searchRuntimeWork(request))
    )
    return mergeSearchResults(
      { items: [] },
      {
        items: results.flatMap(result => (result.status === 'fulfilled' ? result.value.items : [])),
      },
      request.limit
    )
  }
  const searchCloudRuntimeWorkInBackground = (data: RuntimeWorkSearchRequest) => {
    const request = withoutSearchSource(data)
    const key = requestCacheKey(request)
    if (cloudSearchRequests.has(key)) return
    const pending = searchCloudRuntimeWork(request)
      .then(response => {
        if (account?.signal.aborted) return
        rememberSearchResults(rememberedCloudSearch, key, response)
        notifyWorkbenchCloudSearchResults({ request, response })
      })
      .catch(error => {
        console.warn('[Wework] Failed to refresh cloud search results in background', error)
      })
      .finally(() => {
        cloudSearchRequests.delete(key)
      })
    cloudSearchRequests.set(key, pending)
  }

  const resolvePeerAppRouteId = (deviceId: string): string | null => {
    if (isLocalDeviceId(deviceId)) return null
    const resolvedDevice = runtimeDevices.resolve(deviceId)
    const isPeerApp =
      (resolvedDevice?.device_type === 'app' && !isLocalDeviceId(resolvedDevice.device_id)) ||
      (!resolvedDevice && deviceId.startsWith('app-record-'))
    if (!isPeerApp) return null
    return resolvedDevice?.execution_target_id || resolvedDevice?.device_id || deviceId
  }
  const mapPeerOfflineError = (deviceId: string) => (error: unknown) => {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'device_offline') {
      throw new Error(`executor-offline:${deviceId}`, { cause: error })
    }
    throw error
  }
  const readPeerWorkspaceCommand = async (
    deviceId: string,
    peerRouteId: string,
    root: string,
    path: string,
    commandKey: string,
    args?: string[]
  ): Promise<DeviceCommandResponse> =>
    cloudRuntimeIpc
      .request<DeviceCommandResponse>(
        'runtime.workspace.read',
        {
          root,
          path,
          commandKey,
          ...(args?.length ? { args } : {}),
        },
        peerRouteId
      )
      .catch(mapPeerOfflineError(deviceId))

  const hybridDeviceApi: WorkbenchServices['deviceApi'] = {
    async listDevices(requestOptions) {
      const devices = await listKnownDevices(requestOptions?.signal)
      return devices as Awaited<ReturnType<WorkbenchServices['deviceApi']['listDevices']>>
    },
    async getRuntimeSettings(deviceId) {
      if (!isLocalDeviceId(deviceId)) {
        return deviceApi(deviceId).getRuntimeSettings(deviceId)
      }
      const settings = await localServices.runtimeWorkApi!.getRuntimeSettings()
      return {
        device_id: deviceId,
        max_concurrent_tasks: settings.maxConcurrentTasks,
        max_concurrent_stand_in_tasks: settings.maxConcurrentStandInTasks,
        max_concurrent_agent_tasks: settings.maxConcurrentAgentTasks,
        active_tasks: 0,
        queued_tasks: 0,
      }
    },
    async updateRuntimeSettings(deviceId, limits) {
      if (!isLocalDeviceId(deviceId)) {
        return deviceApi(deviceId).updateRuntimeSettings(deviceId, limits)
      }
      const settings = await localServices.runtimeWorkApi!.updateRuntimeSettings({
        maxConcurrentTasks: limits.max_concurrent_tasks,
        maxConcurrentStandInTasks: limits.max_concurrent_stand_in_tasks,
        maxConcurrentAgentTasks: limits.max_concurrent_agent_tasks,
      })
      return {
        device_id: deviceId,
        max_concurrent_tasks: settings.maxConcurrentTasks,
        max_concurrent_stand_in_tasks: settings.maxConcurrentStandInTasks,
        max_concurrent_agent_tasks: settings.maxConcurrentAgentTasks,
        active_tasks: 0,
        queued_tasks: 0,
      }
    },
    async getHomeDirectory(deviceId) {
      const peerRouteId = resolvePeerAppRouteId(deviceId)
      if (peerRouteId) {
        const response = await cloudRuntimeIpc
          .request<{ path?: string }>('runtime.directories.home', {}, peerRouteId)
          .catch(mapPeerOfflineError(deviceId))
        const path = response.path?.trim()
        if (!path) throw new Error('Failed to resolve home directory')
        return path
      }
      return deviceApi(deviceId).getHomeDirectory(deviceId)
    },
    async getProjectWorkspaceRoot(deviceId) {
      const peerRouteId = resolvePeerAppRouteId(deviceId)
      if (peerRouteId) {
        const response = await cloudRuntimeIpc
          .request<{ path?: string }>('runtime.directories.workspace_root', {}, peerRouteId)
          .catch(mapPeerOfflineError(deviceId))
        const path = response.path?.trim()
        if (!path) throw new Error('Failed to resolve project directory')
        return path
      }
      return deviceApi(deviceId).getProjectWorkspaceRoot(deviceId)
    },
    async listDirectories(deviceId, path) {
      const peerRouteId = resolvePeerAppRouteId(deviceId)
      if (peerRouteId) {
        const seen = new Set<string>()
        const directories: string[] = []
        let cursor: string | undefined
        for (let page = 0; page < PEER_DIRECTORY_LIST_MAX_PAGES; page += 1) {
          const response = await cloudRuntimeIpc
            .request<PeerDirectoryListResponse>(
              'runtime.directories.list',
              {
                path,
                limit: PEER_DIRECTORY_LIST_PAGE_SIZE,
                ...(cursor ? { cursor } : {}),
              },
              peerRouteId
            )
            .catch(mapPeerOfflineError(deviceId))
          if (Array.isArray(response.directories)) {
            for (const directory of response.directories) {
              if (!seen.has(directory)) {
                seen.add(directory)
                directories.push(directory)
              }
            }
          }
          const nextCursor =
            typeof response.nextCursor === 'string' && response.nextCursor.trim()
              ? response.nextCursor.trim()
              : undefined
          if (!response.hasMore || !nextCursor || nextCursor === cursor) {
            break
          }
          cursor = nextCursor
        }
        return directories
      }
      return deviceApi(deviceId).listDirectories(deviceId, path)
    },
    async createDirectory(deviceId, path) {
      const peerRouteId = resolvePeerAppRouteId(deviceId)
      if (peerRouteId) {
        await cloudRuntimeIpc
          .request('runtime.directories.create', { path }, peerRouteId)
          .catch(mapPeerOfflineError(deviceId))
        return
      }
      return deviceApi(deviceId).createDirectory(deviceId, path)
    },
    executeCommand(deviceId, data) {
      if (isLocalDeviceId(deviceId)) {
        return localServices.deviceApi.executeCommand(deviceId, data)
      }
      const peerRouteId = resolvePeerAppRouteId(deviceId)
      const workspacePath = data.path ?? data.cwd
      if (
        peerRouteId &&
        PEER_APP_WORKSPACE_READ_COMMAND_KEYS.has(data.command_key) &&
        workspacePath
      ) {
        return cloudRuntimeIpc
          .request<DeviceCommandResponse>(
            'runtime.workspace.read',
            {
              root: workspacePath,
              path: workspacePath,
              ...(data.task_id ? { taskId: data.task_id } : {}),
              commandKey: data.command_key,
              ...(data.args?.length ? { args: data.args } : {}),
            },
            peerRouteId
          )
          .catch(mapPeerOfflineError(deviceId))
      }
      const commandData: typeof data = { ...data }
      delete commandData.task_id
      if (shouldUseCloudDeviceCommand(commandData.command_key)) {
        return cloudServices.deviceApi.executeCommand(deviceId, commandData)
      }
      return cloudRuntimeIpc
        .request<DeviceCommandResponse>('device.execute_command', { ...commandData }, deviceId)
        .catch(mapPeerOfflineError(deviceId))
    },
    upgradeDevice(deviceId, options) {
      return deviceApi(deviceId).upgradeDevice(deviceId, options)
    },
    listSkills(deviceId) {
      return deviceApi(deviceId).listSkills(deviceId)
    },
    async listWorkspaceEntries(deviceId, path, workspaceRoot) {
      const peerRouteId = resolvePeerAppRouteId(deviceId)
      if (peerRouteId) {
        const normalizedPath = normalizeAbsoluteWorkspacePath(
          path,
          'Workspace path must be absolute'
        )
        const root = workspaceRoot
          ? normalizeAbsoluteWorkspacePath(workspaceRoot, 'Workspace root must be absolute')
          : normalizedPath
        const response = await readPeerWorkspaceCommand(
          deviceId,
          peerRouteId,
          root,
          normalizedPath,
          'workspace_tree'
        )
        if (!response.success) {
          throw new Error(response.error || response.stderr || 'Failed to list workspace files')
        }
        return normalizeWorkspaceTree(response.stdout, normalizedPath)
      }
      return deviceApi(deviceId).listWorkspaceEntries(deviceId, path, workspaceRoot)
    },
    async readWorkspaceTextFile(deviceId, filePath, workspaceRoot) {
      const peerRouteId = resolvePeerAppRouteId(deviceId)
      if (peerRouteId) {
        const { parentPath, fileName } = splitAbsoluteWorkspaceFilePath(filePath)
        const root = workspaceRoot
          ? normalizeAbsoluteWorkspacePath(workspaceRoot, 'Workspace root must be absolute')
          : parentPath
        const response = await readPeerWorkspaceCommand(
          deviceId,
          peerRouteId,
          root,
          parentPath,
          'workspace_read_text_file',
          [fileName]
        )
        if (!response.success) {
          throw new Error(response.error || response.stderr || 'Failed to read workspace file')
        }
        return normalizeWorkspaceTextFile(response.stdout, filePath)
      }
      return deviceApi(deviceId).readWorkspaceTextFile(deviceId, filePath, workspaceRoot)
    },
    async readWorkspaceFileChunk(deviceId, filePath, offset, workspaceRoot) {
      const peerRouteId = resolvePeerAppRouteId(deviceId)
      if (peerRouteId) {
        const { parentPath, fileName } = splitAbsoluteWorkspaceFilePath(filePath)
        const root = workspaceRoot
          ? normalizeAbsoluteWorkspacePath(workspaceRoot, 'Workspace root must be absolute')
          : parentPath
        const response = await readPeerWorkspaceCommand(
          deviceId,
          peerRouteId,
          root,
          parentPath,
          'workspace_read_file_chunk',
          [fileName, String(offset)]
        )
        if (!response.success) {
          throw new Error(response.error || response.stderr || 'Failed to read workspace file')
        }
        return normalizeWorkspaceFileChunk(response.stdout, filePath, offset)
      }
      return deviceApi(deviceId).readWorkspaceFileChunk(deviceId, filePath, offset, workspaceRoot)
    },
    writeWorkspaceTextFile(deviceId, filePath, content, expectedRevision) {
      if (!isLocalDeviceId(deviceId) || !localServices.deviceApi.writeWorkspaceTextFile) {
        throw new Error('Workspace file editing is only available for local devices')
      }
      return localServices.deviceApi.writeWorkspaceTextFile(
        deviceId,
        filePath,
        content,
        expectedRevision
      )
    },
    createDockerRemoteDeviceCommand(data) {
      if (!cloudServices.deviceApi.createDockerRemoteDeviceCommand) {
        throw new Error('Remote device startup command is unavailable')
      }
      return cloudServices.deviceApi.createDockerRemoteDeviceCommand(data)
    },
  }
  const projectSpaceDeviceApi: WorkbenchServices['deviceApi'] = {
    ...hybridDeviceApi,
    async listDevices(requestOptions) {
      const localDevices = await listLocalDevices(requestOptions?.signal)
      let cloudDevices: DeviceInfo[] = []
      try {
        cloudDevices = await listCloudDevices(requestOptions?.signal)
      } catch (error) {
        console.warn(
          '[Wework] Failed to load cloud devices for project execution configuration',
          error
        )
      }
      return mergeKnownDevices(localDevices, cloudDevices)
    },
  }

  const standInApiForDevice = async (deviceId: string, refreshOffline = false) => {
    const api =
      (await runtimeApiForDevice(deviceId, { refreshOffline })) === localServices.runtimeWorkApi
        ? localServices.standInApi
        : cloudServices.standInApi
    if (!api) throw new Error('Executor settings are unavailable')
    return api
  }
  const resolveRemoteCatalogDeviceId = (deviceId?: string | null): string | null => {
    const trimmed = deviceId?.trim()
    if (!trimmed || isLocalDeviceId(trimmed)) return null
    let resolved: DeviceInfo | null = null
    try {
      resolved = runtimeDevices.resolve(trimmed)
    } catch (error) {
      if (!(error instanceof AmbiguousExecutorIdentityError)) throw error
    }
    if (resolved && (resolved.device_type === 'local' || isLocalDeviceId(resolved.device_id))) {
      return null
    }
    return resolved?.device_id ?? trimmed
  }
  const remoteDeviceCatalogs = createRemoteDeviceCatalogRegistry(async deviceId => {
    const api = await standInApiForDevice(deviceId, true)
    return api.catalog(deviceId, { includeCodex: true })
  })

  const EMPTY_MODELS: UnifiedModel[] = []
  let cachedPortableLocal: { source: UnifiedModel[]; models: UnifiedModel[] } | null = null
  const getPortableLocalModels = (models: UnifiedModel[]): UnifiedModel[] => {
    if (cachedPortableLocal && cachedPortableLocal.source === models) {
      return cachedPortableLocal.models
    }
    const filtered = models.filter(model => model.name.startsWith(LOCAL_MODEL_NAME_PREFIX))
    const previous = cachedPortableLocal?.models ?? EMPTY_MODELS
    const stable =
      filtered.length === 0
        ? EMPTY_MODELS
        : filtered.length === previous.length &&
            filtered.every((model, index) => model === previous[index])
          ? previous
          : filtered
    cachedPortableLocal = { source: models, models: stable }
    return stable
  }
  let cachedLocalMerged: {
    local: UnifiedModel[]
    cloud: UnifiedModel[]
    merged: UnifiedModel[]
  } | null = null
  const getLocalMergedModels = (local: UnifiedModel[], cloud: UnifiedModel[]): UnifiedModel[] => {
    if (
      cachedLocalMerged &&
      cachedLocalMerged.local === local &&
      cachedLocalMerged.cloud === cloud
    ) {
      return cachedLocalMerged.merged
    }
    const merged = mergeModelCatalogs(local, cloud)
    cachedLocalMerged = { local, cloud, merged }
    return merged
  }
  const cachedRemoteMerged = new WeakMap<
    ReturnType<typeof remoteDeviceCatalogs.getOrCreate>,
    {
      remote: UnifiedModel[]
      portableLocal: UnifiedModel[]
      cloud: UnifiedModel[]
      merged: UnifiedModel[]
    }
  >()
  const getRemoteMergedModels = (
    entry: ReturnType<typeof remoteDeviceCatalogs.getOrCreate>,
    remote: UnifiedModel[],
    local: UnifiedModel[],
    cloud: UnifiedModel[]
  ): UnifiedModel[] => {
    const portableLocal = getPortableLocalModels(local)
    const cached = cachedRemoteMerged.get(entry)
    if (
      cached &&
      cached.remote === remote &&
      cached.portableLocal === portableLocal &&
      cached.cloud === cloud
    ) {
      return cached.merged
    }
    const merged = mergeModelCatalogs(mergeModelCatalogs(remote, portableLocal), cloud)
    cachedRemoteMerged.set(entry, { remote, portableLocal, cloud, merged })
    return merged
  }

  const hybridRuntimeWorkApi: NonNullable<WorkbenchServices['runtimeWorkApi']> = {
    async getRuntimeTask(address, options) {
      if (address.projectSession) return null
      const api = await runtimeApiForDevice(address.deviceId)
      return api.getRuntimeTask ? api.getRuntimeTask(address, options) : null
    },
    materializeRuntimeTask(data) {
      return cloudServices.runtimeWorkApi!.materializeRuntimeTask(data)
    },
    prepareRuntimeModel(data) {
      return runtimeApiForExecution(data.deviceId).then(api => api.prepareRuntimeModel(data))
    },
    async listRuntimeWork(requestOptions) {
      if (requestOptions?.deviceId) {
        const api = await runtimeApiForDevice(requestOptions.deviceId)
        return api === localServices.runtimeWorkApi
          ? listLocalRuntimeWork(requestOptions)
          : api.listRuntimeWork(requestOptions)
      }
      return listLocalRuntimeWork(requestOptions)
    },
    getKeybindings() {
      return localServices.runtimeWorkApi!.getKeybindings()
    },
    getRuntimeSettings() {
      return localServices.runtimeWorkApi!.getRuntimeSettings()
    },
    updateRuntimeSettings(data) {
      return localServices.runtimeWorkApi!.updateRuntimeSettings(data)
    },
    updateKeybindings(data) {
      return localServices.runtimeWorkApi!.updateKeybindings(data)
    },
    upsertDeviceWorkspace(data) {
      return runtimeApiForDevice(data.deviceId).then(api => api.upsertDeviceWorkspace(data))
    },
    prepareDeviceWorkspace(data: DeviceWorkspacePrepareRequest) {
      return runtimeApiForDevice(data.deviceId).then(api => api.prepareDeviceWorkspace(data))
    },
    deleteDeviceWorkspace(data: DeleteDeviceWorkspaceRequest) {
      return runtimeApiForDevice(data.deviceId).then(api => api.deleteDeviceWorkspace(data))
    },
    async getRuntimeTranscript(data: RuntimeTranscriptRequest, options?: { signal?: AbortSignal }) {
      const route = isLocalDeviceId(data.deviceId) ? 'local' : 'cloud'
      try {
        const api = data.projectSession ? cloudServices.runtimeWorkApi! : routeByAddress(data)
        const response = await (options
          ? api.getRuntimeTranscript(data, options)
          : api.getRuntimeTranscript(data))
        const snapshot = runtimeExecutionSnapshot(data, response)
        logRuntimeExecutionProjection('read', data, response, snapshot)
        if (
          snapshot &&
          response.origin?.projectStore !== 'local' &&
          (data.runtimeHandle?.origin as { projectStore?: string } | undefined)?.projectStore !==
            'local' &&
          cloudServices.projectChatClient?.reconcileExecutionSnapshot
        ) {
          // Cloud write-back must not prevent an offline local history read.
          // A failed report is retried on the next read, never cached as saved.
          void cloudServices.projectChatClient
            .reconcileExecutionSnapshot(snapshot)
            .then(messages => {
              logRuntimeExecutionProjection('acknowledged', data, response, snapshot, messages)
            })
            .catch(error => {
              console.error('[Wework] Failed to persist runtime execution status', {
                address: runtimeAddressDebug(data),
                error,
              })
            })
        }
        return response
      } catch (error) {
        console.error('[Wework] Hybrid runtime transcript failed', {
          route,
          address: runtimeAddressDebug(data),
          error,
        })
        throw error
      }
    },
    searchRuntimeTranscript(data: RuntimeTranscriptSearchRequest) {
      return (
        data.projectSession ? cloudServices.runtimeWorkApi! : routeByAddress(data)
      ).searchRuntimeTranscript(data)
    },
    async searchRuntimeWork(data: RuntimeWorkSearchRequest) {
      if (data.source === 'cloud') {
        return searchCloudRuntimeWork(data)
      }

      const request = withoutSearchSource(data)
      const localResult = await localServices.runtimeWorkApi!.searchRuntimeWork(request)
      if (data.source === 'local') return localResult

      searchCloudRuntimeWorkInBackground(request)
      const cloudResult = rememberedCloudSearch.get(requestCacheKey(request)) ?? { items: [] }
      return mergeSearchResults(localResult, cloudResult, request.limit)
    },
    searchRuntimeWorkspace(data) {
      return runtimeApiForDevice(data.deviceId).then(api => api.searchRuntimeWorkspace(data))
    },
    revertRuntimeFileChanges(data: RuntimeFileChangesRevertRequest) {
      return routeByAddress(data.address).revertRuntimeFileChanges(data)
    },
    async sendRuntimeMessage(data: RuntimeSendRequest) {
      return (await runtimeApiForMessage(data)).sendRuntimeMessage(data)
    },
    async interruptAndSendRuntimeMessage(data) {
      return (await runtimeApiForMessage(data)).interruptAndSendRuntimeMessage(data)
    },
    async rollbackRuntimeTask(data: RuntimeRollbackRequest) {
      return (await runtimeApiForMessage(data)).rollbackRuntimeTask(data)
    },
    compactRuntimeTask(data: RuntimeCompactRequest) {
      return routeByAddress(data.address).compactRuntimeTask(data)
    },
    getMcpAppSessionTarget(address: RuntimeTaskAddress) {
      return isLocalDeviceId(address.deviceId)
        ? undefined
        : {
            apiBaseUrl: options.apiBaseUrl,
            socketBaseUrl: options.socketBaseUrl,
            socketPath: options.socketPath,
          }
    },
    requestMcpApp<T = unknown>(data: import('@/api/mcpApps').McpAppRequest): Promise<T> {
      const api = routeByAddress(data.address)
      if (!api.requestMcpApp) throw new Error('Executor does not support MCP Apps')
      return api.requestMcpApp<T>(data)
    },
    cleanRuntimeBackgroundTerminals(address: RuntimeTaskAddress) {
      const api = routeByAddress(address)
      if (!api.cleanRuntimeBackgroundTerminals) {
        throw new Error('Executor does not support background terminals')
      }
      return api.cleanRuntimeBackgroundTerminals(address)
    },
    guideRuntimeTask(data) {
      // The backend authorizes uploaded files and issues the executor download token.
      if (data.attachmentIds?.length && !isLocalDeviceId(data.address.deviceId)) {
        return cloudServices.runtimeWorkApi!.guideRuntimeTask({ ...data, attachments: undefined })
      }
      return routeByAddress(data.address).guideRuntimeTask(data)
    },
    controlRuntimeMessageSequence(data) {
      // The Backend RPC also updates the device workspace mapping.
      const api = routeByAddress(data.address, cloudRuntimeHttpApi)
      if (!api?.controlRuntimeMessageSequence) {
        throw new Error('The executor does not support sequential sending')
      }
      return api.controlRuntimeMessageSequence(data)
    },
    getRuntimeGoal(data) {
      return routeByAddress(data.address).getRuntimeGoal(data)
    },
    setRuntimeGoal(data) {
      return routeByAddress(data.address).setRuntimeGoal(data)
    },
    clearRuntimeGoal(data) {
      return routeByAddress(data.address).clearRuntimeGoal(data)
    },
    getRuntimeSupervisor(data) {
      return routeByAddress(data.address).getRuntimeSupervisor(data)
    },
    setRuntimeSupervisor(data) {
      return routeByAddress(data.address).setRuntimeSupervisor(data)
    },
    clearRuntimeSupervisor(data) {
      return routeByAddress(data.address).clearRuntimeSupervisor(data)
    },
    runRuntimeSupervisorNow(data) {
      return routeByAddress(data.address).runRuntimeSupervisorNow(data)
    },
    resolveRuntimeSupervisor(data) {
      return routeByAddress(data.address).resolveRuntimeSupervisor(data)
    },
    openRuntimeWorkspace(data: RuntimeWorkspaceOpenRequest) {
      return runtimeApiForDevice(data.deviceId).then(api => api.openRuntimeWorkspace(data))
    },
    upsertLocalRuntimeProject(data: RuntimeLocalProjectUpsertRequest) {
      return runtimeApiForDevice(data.deviceId).then(api => api.upsertLocalRuntimeProject(data))
    },
    renameRuntimeWorkspace(data: RuntimeWorkspaceRenameRequest) {
      return runtimeApiForDevice(data.deviceId).then(api => api.renameRuntimeWorkspace(data))
    },
    removeRuntimeWorkspace(data: RuntimeWorkspaceRemoveRequest) {
      return runtimeApiForDevice(data.deviceId).then(api => api.removeRuntimeWorkspace(data))
    },
    reorderRuntimeProjects(data) {
      return runtimeApiForDevice(data.deviceId).then(api => api.reorderRuntimeProjects(data))
    },
    setRuntimeProjectPinned(data, options) {
      return routeLocalSidebarMutation(data.deviceId, options, api =>
        api.setRuntimeProjectPinned(data, options)
      )
    },
    setRuntimeProjectAppearance(data) {
      return runtimeApiForDevice(data.deviceId).then(api => api.setRuntimeProjectAppearance(data))
    },
    syncRuntimeRemoteProjects(data, options) {
      return routeLocalSidebarMutation(data.deviceId, options, api =>
        api.syncRuntimeRemoteProjects(data, options)
      )
    },
    activateRuntimeProject(data, options) {
      return routeLocalSidebarMutation(data.deviceId, options, api =>
        api.activateRuntimeProject(data, options)
      )
    },
    reorderRuntimeProjectTasks(data) {
      return runtimeApiForDevice(data.deviceId).then(api => api.reorderRuntimeProjectTasks(data))
    },
    setRuntimeTaskPinned(data) {
      return runtimeApiForDevice(data.deviceId).then(api => api.setRuntimeTaskPinned(data))
    },
    getWorktreeCapabilities(data) {
      return runtimeApiForDevice(data.deviceId).then(api => api.getWorktreeCapabilities(data))
    },
    preflightWorktree(data) {
      return runtimeApiForDevice(data.deviceId).then(api => api.preflightWorktree(data))
    },
    getWorktreeSettings(data) {
      return runtimeApiForDevice(data.deviceId).then(api => api.getWorktreeSettings(data))
    },
    updateWorktreeSettings(data) {
      return runtimeApiForDevice(data.deviceId).then(api => api.updateWorktreeSettings(data))
    },
    listWorktrees(data) {
      return runtimeApiForDevice(data.deviceId).then(api => api.listWorktrees(data))
    },
    prepareWorktree(data) {
      return runtimeApiForDevice(data.deviceId).then(api => api.prepareWorktree(data))
    },
    deleteWorktree(data) {
      return runtimeApiForDevice(data.deviceId).then(api => api.deleteWorktree(data))
    },
    restoreWorktree(data) {
      return runtimeApiForDevice(data.deviceId).then(api => api.restoreWorktree(data))
    },
    getImNotificationSettings() {
      return cloudServices.runtimeWorkApi!.getImNotificationSettings()
    },
    updateGlobalImNotification(data: RuntimeGlobalIMNotificationUpdateRequest) {
      return cloudServices.runtimeWorkApi!.updateGlobalImNotification(data)
    },
    updateImNotificationPresence(data: RuntimeIMNotificationPresenceUpdateRequest) {
      return cloudServices.runtimeWorkApi!.updateImNotificationPresence(data)
    },
    subscribeRuntimeTaskNotifications(data: RuntimeTaskIMNotificationSubscriptionRequest) {
      return cloudServices.runtimeWorkApi!.subscribeRuntimeTaskNotifications(data)
    },
    unsubscribeRuntimeTaskNotifications(address: RuntimeTaskAddress) {
      return cloudServices.runtimeWorkApi!.unsubscribeRuntimeTaskNotifications(address)
    },
    archiveRuntimeTask(address: RuntimeTaskAddress) {
      const request = routeByAddress(address).archiveRuntimeTask(address)
      if (isLocalDeviceId(address.deviceId)) return request
      return request.then(response => {
        if (response.accepted) cloudArchives.invalidate()
        return response
      })
    },
    renameRuntimeTask(data) {
      return routeByAddress(data.address).renameRuntimeTask(data)
    },
    async listArchivedConversations(data = {}, options) {
      if (data.source === 'local') {
        return localServices.runtimeWorkApi!.listArchivedConversations({
          ...withoutArchiveSource(data),
          source: 'local',
        })
      }
      if (data.source === 'cloud') {
        return cloudServices.runtimeWorkApi!.listArchivedConversations(data)
      }
      const request = withoutArchiveSource(data)
      const localResult = await localServices.runtimeWorkApi!.listArchivedConversations({
        ...request,
        source: 'local',
      })
      const loadCloud = () =>
        cloudServices.runtimeWorkApi!.listArchivedConversations({ ...request, source: 'cloud' })
      return cloudArchives.read(requestCacheKey(request), localResult, loadCloud, options)
    },
    archiveConversation(address: RuntimeTaskArchiveRequest) {
      const request = routeByAddress(address).archiveConversation(address)
      if (isLocalDeviceId(address.deviceId)) return request
      return request.then(response => {
        if (response.accepted) cloudArchives.invalidate()
        return { ...response, source: 'cloud' as const }
      })
    },
    archiveProjectConversations(data) {
      const runtimeProjectKey = data.runtimeProjectKey ?? ''
      const isLocalProject =
        runtimeProjectKey.startsWith('local:') || localRuntimeProjectKeys.has(runtimeProjectKey)
      return isLocalProject
        ? localServices.runtimeWorkApi!.archiveProjectConversations(data)
        : cloudServices.runtimeWorkApi!.archiveProjectConversations(data).then(response => {
            if (response.accepted || response.acceptedCount) cloudArchives.invalidate()
            return response
          })
    },
    async archiveAllConversations() {
      const response = await localServices.runtimeWorkApi!.archiveAllConversations()
      archiveAllCloudConversationsInBackground()
      return response
    },
    unarchiveConversation(address: RuntimeTaskAddress) {
      const request = routeByAddress(address).unarchiveConversation(address)
      if (isLocalDeviceId(address.deviceId)) return request
      return request.then(response => {
        if (response.accepted) cloudArchives.clear()
        return response
      })
    },
    deleteArchivedConversation(address: RuntimeTaskAddress) {
      const request = routeByAddress(address).deleteArchivedConversation(address)
      if (isLocalDeviceId(address.deviceId)) return request
      return request.then(response => {
        if (response.accepted) cloudArchives.clear()
        return response
      })
    },
    async deleteArchivedConversationsBulk(data) {
      const localItems = data.items.filter(item => isLocalDeviceId(item.deviceId))
      const cloudItems = data.items.filter(item => !isLocalDeviceId(item.deviceId))
      if (localItems.length > 0 && cloudItems.length > 0) {
        throw new Error('Archived conversation bulk requests must target one source')
      }
      if (localItems.length > 0) {
        return localServices.runtimeWorkApi!.deleteArchivedConversationsBulk({
          items: localItems,
        })
      }
      if (cloudItems.length > 0) {
        const response = await cloudServices.runtimeWorkApi!.deleteArchivedConversationsBulk({
          items: cloudItems,
        })
        if (response.accepted || response.acceptedCount) cloudArchives.clear()
        return response
      }
      return {
        accepted: true,
        requestedCount: 0,
        acceptedCount: 0,
        deletedCount: 0,
        results: [],
      }
    },
    async previewArchivedConversationCleanup(data) {
      const localItems = data.items.filter(item => isLocalDeviceId(item.deviceId))
      return localItems.length > 0
        ? localServices.runtimeWorkApi!.previewArchivedConversationCleanup({ items: localItems })
        : emptyCleanupResponse()
    },
    async cleanupArchivedConversations(data) {
      const localItems = data.items.filter(item => isLocalDeviceId(item.deviceId))
      return localItems.length > 0
        ? localServices.runtimeWorkApi!.cleanupArchivedConversations({ items: localItems })
        : emptyCleanupResponse()
    },
    cancelRuntimeTask(address: RuntimeTaskCancelRequest) {
      return routeByAddress(address).cancelRuntimeTask(address)
    },
    forceStartRuntimeTask(address: RuntimeTaskAddress) {
      return routeByAddress(address).forceStartRuntimeTask(address)
    },
    reorderQueuedRuntimeTask(data) {
      return routeByAddress(data).reorderQueuedRuntimeTask(data)
    },
    async createRuntimeTask(
      data: RuntimeTaskCreateRequest,
      ...dispatchHooks: [beforeDispatch?: () => Promise<void>]
    ) {
      if (data.origin?.projectStore === 'local') {
        return localProjectServices.runtimeWorkApi!.createRuntimeTask(data, ...dispatchHooks)
      }
      const startedAt = Date.now()
      logRuntimeTaskCreateStage('hybrid-create-started', {
        taskId: data.taskId ?? null,
        deviceId: data.deviceId ?? null,
        runtime: data.runtime,
      })
      try {
        const api = await runtimeApiForCreate(data.deviceId, data.taskId)
        logRuntimeTaskCreateStage('hybrid-create-forwarded', {
          taskId: data.taskId ?? null,
          deviceId: data.deviceId ?? null,
          elapsedMs: Date.now() - startedAt,
        })
        const intent = data.wegentTeamId ? { ...data, schemaVersion: 3 as const } : data
        const response = await api.createRuntimeTask(intent, ...dispatchHooks)
        logRuntimeTaskCreateStage('hybrid-create-resolved', {
          taskId: response.taskId || data.taskId || null,
          deviceId: response.deviceId || data.deviceId || null,
          elapsedMs: Date.now() - startedAt,
          accepted: response.accepted,
        })
        return response
      } catch (error) {
        logRuntimeTaskCreateStage('hybrid-create-failed', {
          taskId: data.taskId ?? null,
          deviceId: data.deviceId ?? null,
          elapsedMs: Date.now() - startedAt,
          error: error instanceof Error ? error.name : typeof error,
          errorMessage: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },
    forkRuntimeTask(data: RuntimeTaskForkRequest) {
      return runtimeApiForDevice(data.target.deviceId).then(api => api.forkRuntimeTask(data))
    },
  }
  const rememberAutomationRoutes = (deviceId: string, automations: Automation[]) => {
    automations.forEach(automation => automationDevices.set(automation.id, deviceId))
  }
  const sameAutomationVersions = (left: Automation[], right: Automation[]) =>
    left.length === right.length &&
    left.every(automation =>
      right.some(
        candidate => candidate.id === automation.id && candidate.version === automation.version
      )
    )
  const writeCloudAutomation = (deviceId: string, automation: Automation) => {
    if (isLocalDeviceId(deviceId)) return
    const current = rememberedCloudAutomations.get(deviceId) ?? []
    rememberedCloudAutomations.set(deviceId, [
      ...current.filter(candidate => candidate.id !== automation.id),
      automation,
    ])
  }
  const removeCloudAutomation = (deviceId: string, automationId: string) => {
    if (isLocalDeviceId(deviceId)) return
    const current = rememberedCloudAutomations.get(deviceId) ?? []
    rememberedCloudAutomations.set(
      deviceId,
      current.filter(automation => automation.id !== automationId)
    )
  }
  const refreshCloudAutomationsInBackground = () => {
    eligibleCloudAutomationDevices(rememberedCloudDevices).forEach(device => {
      const deviceId = device.device_id
      if (cloudAutomationRequests.has(deviceId)) return
      const request = automationApiForDevice(deviceId)
        .listAutomations()
        .then(response => {
          const previous = rememberedCloudAutomations.get(deviceId) ?? []
          rememberAutomationRoutes(deviceId, response.items)
          rememberedCloudAutomations.set(deviceId, response.items)
          if (!sameAutomationVersions(previous, response.items)) {
            notifyWorkbenchAutomationsChanged()
          }
        })
        .catch(error => {
          console.warn('[Wework] Failed to refresh cloud automations in background', {
            deviceId,
            error,
          })
        })
        .finally(() => {
          cloudAutomationRequests.delete(deviceId)
        })
      cloudAutomationRequests.set(deviceId, request)
    })
  }
  const automationMutationDeviceId = (data: { taskRequest: { deviceId?: string } }) => {
    const deviceId = data.taskRequest?.deviceId?.trim()
    if (!deviceId) throw new Error('Automation target device is required')
    return deviceId
  }
  const automationDeviceId = async (automationId: string) => {
    const known = automationDevices.get(automationId)
    if (known) return known
    await automationApi.listAutomations()
    const discovered = automationDevices.get(automationId)
    if (!discovered) throw new Error(`Automation ${automationId} was not found`)
    return discovered
  }
  const automationApi: NonNullable<WorkbenchServices['automationApi']> = {
    async listAutomations(deviceId) {
      if (deviceId) {
        const response = await automationApiForDevice(deviceId).listAutomations()
        rememberAutomationRoutes(deviceId, response.items)
        return response
      }
      const localResponse = await localServices.automationApi!.listAutomations()
      rememberAutomationRoutes(LOCAL_DEVICE_ID, localResponse.items)
      refreshCloudAutomationsInBackground()
      return {
        items: [...localResponse.items, ...Array.from(rememberedCloudAutomations.values()).flat()],
      }
    },
    async getAutomation(automationId) {
      const deviceId = await automationDeviceId(automationId)
      const response = await automationApiForDevice(deviceId).getAutomation(automationId)
      rememberAutomationRoutes(deviceId, [response.automation])
      return response
    },
    async createAutomation(data) {
      const deviceId = automationMutationDeviceId(data)
      const response = await automationApiForDevice(deviceId).createAutomation(data)
      rememberAutomationRoutes(deviceId, [response.automation])
      writeCloudAutomation(deviceId, response.automation)
      return response
    },
    async updateAutomation(automationId, data) {
      const deviceId = automationDevices.get(automationId) ?? automationMutationDeviceId(data)
      const response = await automationApiForDevice(deviceId).updateAutomation(automationId, data)
      rememberAutomationRoutes(deviceId, [response.automation])
      writeCloudAutomation(deviceId, response.automation)
      return response
    },
    async deleteAutomation(automationId) {
      const deviceId = await automationDeviceId(automationId)
      const response = await automationApiForDevice(deviceId).deleteAutomation(automationId)
      automationDevices.delete(automationId)
      removeCloudAutomation(deviceId, automationId)
      return response
    },
    async toggleAutomation(automationId, enabled) {
      const deviceId = await automationDeviceId(automationId)
      const response = await automationApiForDevice(deviceId).toggleAutomation(
        automationId,
        enabled
      )
      rememberAutomationRoutes(deviceId, [response.automation])
      writeCloudAutomation(deviceId, response.automation)
      return response
    },
    async runAutomationNow(automationId) {
      const deviceId = await automationDeviceId(automationId)
      return automationApiForDevice(deviceId).runAutomationNow(automationId)
    },
    async listAutomationRuns(automationId) {
      if (automationId) {
        const deviceId = await automationDeviceId(automationId)
        return automationApiForDevice(deviceId).listAutomationRuns(automationId)
      }
      return localServices.automationApi!.listAutomationRuns()
    },
  }

  const cloudRuntimeChatStream = createRuntimeChatStream({
    request: (method, params) => {
      const deviceId = cloudDeviceIdFromData(params)
      return cloudRuntimeIpc.request(method, params, deviceId)
    },
    subscribe: handler =>
      cloudRuntimeIpc.subscribe(event => {
        handler(projectCloudRuntimeEventDeviceId(event, rememberedCloudDevices))
      }),
  })
  const hybridChatStream: WorkbenchServices['chatStream'] = {
    subscribe(handlers) {
      const scopedDeviceId = handlers.scope?.deviceId
      const cleanupLocal =
        !scopedDeviceId || isLocalDeviceId(scopedDeviceId)
          ? localServices.chatStream.subscribe(
              scopedDeviceId
                ? handlers
                : filterRuntimeChatStreamHandlers(handlers, isLocalDeviceId, true)
            )
          : () => undefined
      const cleanupCloudRuntime =
        !scopedDeviceId || !isLocalDeviceId(scopedDeviceId)
          ? cloudRuntimeChatStream.subscribe(
              scopedDeviceId
                ? handlers
                : filterRuntimeChatStreamHandlers(
                    handlers,
                    deviceId => !isLocalDeviceId(deviceId),
                    false
                  )
            )
          : () => undefined
      const cleanupCloudDeviceEvents = cloudServices.chatStream.subscribe({
        onDeviceOnline: handlers.onDeviceOnline,
        onDeviceOffline: handlers.onDeviceOffline,
        onDeviceStatus: handlers.onDeviceStatus,
        onDeviceSlotUpdate: handlers.onDeviceSlotUpdate,
        onDeviceUpgradeStatus: handlers.onDeviceUpgradeStatus,
      })
      return () => {
        cleanupLocal()
        cleanupCloudRuntime()
        cleanupCloudDeviceEvents()
      }
    },
  }
  const cloudProjectSpaceApi = createCloudProjectSpaceApi(cloudServices.deliveryApi!)
  const localProjectSpaceDetailServices = localProjectServices.projectSpaceDetailServices?.local
  const projectPluginApi: NonNullable<WorkbenchServices['pluginApi']> = {
    async listPlugins(deviceId: string) {
      const cloudPlugins = (
        await cloudServices.pluginApi?.listPlugins(deviceId).catch(() => [])
      )?.map(plugin => ({ ...plugin, catalogSource: 'cloud' as const }))
      if (deviceId && !isLocalDeviceId(deviceId)) return cloudPlugins ?? []
      const localPlugins = (
        await localServices.pluginApi?.listPlugins(deviceId).catch(() => [])
      )?.map(plugin => ({ ...plugin, catalogSource: 'local' as const }))
      return mergeProjectPluginCatalogs(localPlugins ?? [], cloudPlugins ?? [])
    },
  }

  return {
    ...cloudServices,
    workspaceRuntimePort: cloudServices.workspaceRuntimePort
      ? canonicalCloudTaskPort(
          cloudServices.workspaceRuntimePort,
          async deviceId => (await standInApiForDevice(deviceId)).deviceIdentity(deviceId),
          resolveRegisteredCloudDevice
        )
      : undefined,
    localParticipationIdentity: localServices.localParticipationIdentity,
    localIssueHumanRequestsApi: localServices.localIssueHumanRequestsApi,
    composerCatalogApi: {
      async readCatalog(address, forceRefresh, options) {
        const runtime = await runtimeApiForDevice(address.deviceId)
        if (runtime === localServices.runtimeWorkApi) {
          if (!localServices.composerCatalogApi)
            throw new Error('Composer catalog service is unavailable')
          return localServices.composerCatalogApi.readCatalog(address, forceRefresh, options)
        }
        if (!cloudServices.composerCatalogApi)
          throw new Error('Composer catalog service is unavailable')
        const resolvedDevice = runtimeDevices.resolve(address.deviceId)
        const targetDeviceId =
          resolvedDevice?.execution_target_id || resolvedDevice?.device_id || address.deviceId
        return cloudServices.composerCatalogApi.readCatalog(
          targetDeviceId === address.deviceId ? address : { ...address, deviceId: targetDeviceId },
          forceRefresh,
          options
        )
      },
      async readPluginImage(deviceId, path) {
        const runtime = await runtimeApiForDevice(deviceId)
        if (runtime === localServices.runtimeWorkApi) {
          if (!localServices.composerCatalogApi?.readPluginImage)
            throw new Error('Composer catalog service is unavailable')
          return localServices.composerCatalogApi.readPluginImage(deviceId, path)
        }
        if (!cloudServices.composerCatalogApi?.readPluginImage)
          throw new Error('Composer catalog service is unavailable')
        const resolvedDevice = runtimeDevices.resolve(deviceId)
        const targetDeviceId =
          resolvedDevice?.execution_target_id || resolvedDevice?.device_id || deviceId
        return cloudServices.composerCatalogApi.readPluginImage(targetDeviceId, path)
      },
    },
    branchNameApi: localServices.branchNameApi,
    textGenerationApi: localServices.textGenerationApi,
    replyPredictionApi: {
      async predict(data) {
        const api = await runtimeApiForDevice(data.address.deviceId)
        if (api === localServices.runtimeWorkApi) {
          return localServices.replyPredictionApi!.predict(data)
        }
        return createReplyPredictionApi(
          (method, params) => cloudRuntimeIpc.request(method, params, data.address.deviceId),
          selection => materializeCodexTaskModelConfig(selection, { cloudModelGateway }, false)
        ).predict(data)
      },
    },
    aitableApi: localServices.aitableApi,
    dwsApi: localServices.dwsApi,
    localExecutionServices: localProjectServices,
    localProjectChatAgentApi: localProjectServices.localProjectChatAgentApi,
    localLoopItemExecutionApi: localServices.localLoopItemExecutionApi,
    localHarnessModelApi: localServices.localHarnessModelApi,
    localDecisionRouterApi: localServices.localDecisionRouterApi,
    localProjectChatClient: localServices.localProjectChatClient,
    projectSpaceApis: {
      local: localServices.deliveryApi,
      cloud: cloudProjectSpaceApi,
      defaultLocation: 'cloud',
    },
    projectSpaceDetailServices: {
      local: localProjectSpaceDetailServices,
      cloud: cloudServices.projectSpaceDetailServices?.cloud
        ? {
            ...cloudServices.projectSpaceDetailServices.cloud,
            deviceApi: projectSpaceDeviceApi,
            pluginApi: projectPluginApi,
          }
        : undefined,
    },
    pluginApi: projectPluginApi,
    agentResourceApi: cloudServices.agentResourceApi
      ? {
          ...cloudServices.agentResourceApi,
          listNativeModels: (environment, projectId) =>
            isLocalDeviceId(environment.device_key)
              ? localProjectServices.localProjectChatAgentApi!.listNativeModels(
                  environment,
                  projectId
                )
              : cloudServices.agentResourceApi!.listNativeModels(environment, projectId),
        }
      : undefined,
    teamApi: {
      // Wegent Teams are exposed only for explicitly selected Wegent execution.
      listTeams: cloudServices.teamApi.listTeams,
    },
    skillApi: localServices.skillApi,
    projectApi: {
      ...cloudServices.projectApi,
      listProjects: localServices.projectApi.listProjects,
    },
    modelApi: {
      subscribe(listener, subscribeOptions) {
        const remoteDeviceId = resolveRemoteCatalogDeviceId(subscribeOptions?.deviceId)
        const unsubscribeRemote = remoteDeviceId
          ? remoteDeviceCatalogs.getOrCreate(remoteDeviceId).subscribe(listener)
          : null
        let lastPortableLocal = remoteDeviceId
          ? getPortableLocalModels(localModels.getModels())
          : null
        const unsubscribeLocal = localModels.subscribe(() => {
          if (remoteDeviceId) {
            const nextPortableLocal = getPortableLocalModels(localModels.getModels())
            if (nextPortableLocal === lastPortableLocal) return
            lastPortableLocal = nextPortableLocal
          }
          listener()
        })
        const unsubscribeCloud = cloudModels.subscribe(listener)
        return () => {
          unsubscribeRemote?.()
          unsubscribeLocal()
          unsubscribeCloud()
        }
      },
      refresh(refreshOptions) {
        const scope = refreshOptions?.scope
        const remoteDeviceId = resolveRemoteCatalogDeviceId(refreshOptions?.deviceId)
        if (scope === 'device' || remoteDeviceId) {
          remoteDeviceCatalogs.refresh(remoteDeviceId, scope === 'device')
          if (scope !== 'device' && scope !== 'local') cloudModels.refresh()
          return
        }
        if (scope !== 'cloud') {
          localModels.refresh({ invalidate: scope === 'local' })
        }
        if (scope !== 'local') cloudModels.refresh()
      },
      getModel: cloudServices.modelApi.getModel,
      async listModels(listOptions): Promise<UnifiedModelListResponse> {
        if (listOptions?.cloudOnly) {
          return { data: await cloudModels.read(listOptions.forceRefresh) }
        }
        const remoteDeviceId = resolveRemoteCatalogDeviceId(listOptions?.deviceId)
        if (remoteDeviceId) {
          const remoteCatalog = remoteDeviceCatalogs.getOrCreate(remoteDeviceId)
          if (listOptions?.forceRefresh) {
            await Promise.allSettled([
              remoteCatalog.refresh(),
              localModels.loadIfNeeded(),
              cloudModels.loadIfNeeded(),
            ])
          } else {
            await Promise.race([
              remoteCatalog.loadIfNeeded(),
              localModels.loadIfNeeded(),
              cloudModels.loadIfNeeded(),
            ])
          }
          const remoteState = remoteCatalog.getState()
          return {
            data: remoteState.authBlocked
              ? EMPTY_MODELS
              : getRemoteMergedModels(
                  remoteCatalog,
                  remoteState.models,
                  localModels.getModels(),
                  cloudModels.getModels()
                ),
            providerInstances: remoteState.providerInstances,
            deviceCatalogLoading: remoteState.loading || !remoteState.settled,
            deviceCatalogError: remoteState.error,
          }
        }
        // Each source publishes independently; native startup cannot hold a
        // ready cloud catalog, and cloud connectivity cannot hold local models.
        await Promise.race([localModels.loadIfNeeded(), cloudModels.loadIfNeeded()])
        return {
          data: getLocalMergedModels(localModels.getModels(), cloudModels.getModels()),
        }
      },
    },
    deviceApi: hybridDeviceApi,
    runtimeWorkApi: hybridRuntimeWorkApi,
    temporaryConnectionApprovalApi: cloudServices.temporaryConnectionApprovalApi && {
      supportsDevice: deviceId => deviceId !== LOCAL_DEVICE_ID && !localDeviceIds.has(deviceId),
      async list(deviceId, taskId) {
        if (isLocalDeviceId(deviceId)) return []
        const device = await resolveExecutorDevice(deviceId)
        if (device?.device_type !== 'cloud' && device?.device_type !== 'remote') return []
        return cloudServices.temporaryConnectionApprovalApi!.list(deviceId, taskId)
      },
      resolve: cloudServices.temporaryConnectionApprovalApi.resolve,
    },
    personalAssistantAccountApi: cloudServices.personalAssistantAccountApi,
    tailRemoteDeviceLogs: (deviceId, requestOptions) =>
      cloudRuntimeIpc.request(
        'runtime.diagnostics.tail_logs',
        { maxBytes: requestOptions?.maxBytes ?? 512 * 1024 },
        deviceId,
        requestOptions?.timeoutMs ?? 6000
      ),
    standInApi: {
      subscribeProfileReads(listener) {
        const local = localServices.standInApi?.subscribeProfileReads?.(listener)
        const cloud = cloudServices.standInApi?.subscribeProfileReads?.(listener)
        return () => {
          local?.()
          cloud?.()
        }
      },
      async binding(deviceId, operation, version, target) {
        return (await standInApiForDevice(deviceId)).binding(deviceId, operation, version, target)
      },
      async assistantLifecycle(userId, deviceId, roleId, operation, accountRevision) {
        const api = await standInApiForDevice(deviceId, true)
        return api.assistantLifecycle(userId, deviceId, roleId, operation, accountRevision)
      },
      async lifecycle(userId, deviceId, operation, expectedVersion) {
        const api = await standInApiForDevice(deviceId, operation === 'stop')
        return api.lifecycle(userId, deviceId, operation, expectedVersion)
      },
      taskCommands: {
        async get(deviceId, target) {
          return (await standInApiForDevice(deviceId)).taskCommands.get(deviceId, target)
        },
        async resolve(deviceId, resolution) {
          return (await standInApiForDevice(deviceId)).taskCommands.resolve(deviceId, resolution)
        },
      },
      async setTaskPermissions(userId, deviceId, taskId, taskPermissions) {
        return (await standInApiForDevice(deviceId)).setTaskPermissions(
          userId,
          deviceId,
          taskId,
          taskPermissions
        )
      },
      async gitConnection(deviceId, input) {
        return (await standInApiForDevice(deviceId)).gitConnection(deviceId, input)
      },
      async onboarding(userId, deviceId, language) {
        return (await standInApiForDevice(deviceId)).onboarding(userId, deviceId, language)
      },
      async completeOnboarding(userId, deviceId, weeklyReview, time, language) {
        return (await standInApiForDevice(deviceId)).completeOnboarding(
          userId,
          deviceId,
          weeklyReview,
          time,
          language
        )
      },
      async projectProcessing(userId, deviceId, target, check) {
        return (await standInApiForDevice(deviceId)).projectProcessing(
          userId,
          deviceId,
          target,
          check
        )
      },
      async projectCoordination(userId, deviceId, target, update) {
        return (await standInApiForDevice(deviceId)).projectCoordination(
          userId,
          deviceId,
          target,
          update
        )
      },
      async projectConversation(
        userId,
        deviceId,
        projectId,
        projectStore,
        groupId,
        message,
        options
      ) {
        return (await standInApiForDevice(deviceId)).projectConversation(
          userId,
          deviceId,
          projectId,
          projectStore,
          groupId,
          message,
          options
        )
      },
      async processingStatus(userId, deviceId) {
        return (await standInApiForDevice(deviceId)).processingStatus(userId, deviceId)
      },
      async checkProcessing(userId, deviceId) {
        return (await standInApiForDevice(deviceId)).checkProcessing(userId, deviceId)
      },
      async configureTelemetry(userId, deviceId, enabled, enabledSince) {
        return (await standInApiForDevice(deviceId)).configureTelemetry(
          userId,
          deviceId,
          enabled,
          enabledSince
        )
      },
      async telemetryFacts(userId, deviceId) {
        return (await standInApiForDevice(deviceId)).telemetryFacts(userId, deviceId)
      },
      async acknowledgeTelemetry(userId, deviceId, ids) {
        return (await standInApiForDevice(deviceId)).acknowledgeTelemetry(userId, deviceId, ids)
      },
      async memories(userId, deviceId) {
        return (await standInApiForDevice(deviceId)).memories(userId, deviceId)
      },
      async reworkReport(userId, deviceId, roleId) {
        return (await standInApiForDevice(deviceId)).reworkReport(userId, deviceId, roleId)
      },
      async memoryRules(userId, deviceId) {
        return (await standInApiForDevice(deviceId)).memoryRules(userId, deviceId)
      },
      async deleteMemoryRule(userId, deviceId, id, version, ...revision) {
        return (await standInApiForDevice(deviceId)).deleteMemoryRule(
          userId,
          deviceId,
          id,
          version,
          ...revision
        )
      },
      async saveMemory(userId, deviceId, memory) {
        return (await standInApiForDevice(deviceId)).saveMemory(userId, deviceId, memory)
      },
      async deleteMemory(userId, deviceId, id, version) {
        return (await standInApiForDevice(deviceId)).deleteMemory(userId, deviceId, id, version)
      },
      async inbox(userId, deviceId) {
        return (await standInApiForDevice(deviceId)).inbox(userId, deviceId)
      },
      async reportRuns(userId, deviceId, roleId, reportTaskIds) {
        return (await standInApiForDevice(deviceId)).reportRuns(
          userId,
          deviceId,
          roleId,
          reportTaskIds
        )
      },
      async remoteRoleBranches(userId, deviceId, taskId) {
        return (await standInApiForDevice(deviceId)).remoteRoleBranches(userId, deviceId, taskId)
      },
      async cancelRoleWork(userId, deviceId, taskId, root, branchTaskId) {
        return (await standInApiForDevice(deviceId)).cancelRoleWork(
          userId,
          deviceId,
          taskId,
          root,
          branchTaskId
        )
      },
      async retryRoleWork(userId, deviceId, taskId, root, branchTaskId, attempt) {
        return (await standInApiForDevice(deviceId)).retryRoleWork(
          userId,
          deviceId,
          taskId,
          root,
          branchTaskId,
          attempt
        )
      },
      async workMessages(userId, deviceId, workId) {
        return (await standInApiForDevice(deviceId)).workMessages(userId, deviceId, workId)
      },
      async runWork(userId, deviceId, workId) {
        return (await standInApiForDevice(deviceId)).runWork(userId, deviceId, workId)
      },
      async organizeWork(userId, deviceId, workId, messageIds, targetWorkId, telemetryAction) {
        return (await standInApiForDevice(deviceId)).organizeWork(
          userId,
          deviceId,
          workId,
          messageIds,
          targetWorkId,
          ...(telemetryAction ? ([telemetryAction] as const) : ([] as const))
        )
      },
      async adjustMessage(userId, deviceId, workId, messageId, targetWorkId) {
        return (await standInApiForDevice(deviceId)).adjustMessage(
          userId,
          deviceId,
          workId,
          messageId,
          targetWorkId
        )
      },
      async retrySource(userId, deviceId, source) {
        return (await standInApiForDevice(deviceId)).retrySource(userId, deviceId, source)
      },
      async connectionProviders(deviceId, options) {
        return (await standInApiForDevice(deviceId, true)).connectionProviders(deviceId, options)
      },
      async connectionReadiness(deviceId, providerId, profile, sources) {
        return (await standInApiForDevice(deviceId)).connectionReadiness(
          deviceId,
          providerId,
          profile,
          sources
        )
      },
      async installConnectionDependencies(deviceId, providerId, aliases) {
        return (await standInApiForDevice(deviceId)).installConnectionDependencies(
          deviceId,
          providerId,
          aliases
        )
      },
      async enableConnectionDependencies(deviceId, providerId, aliases) {
        const api = await standInApiForDevice(deviceId)
        if (!api.enableConnectionDependencies) {
          throw Object.assign(new Error('dependency_conflict'), { code: 'dependency_conflict' })
        }
        return api.enableConnectionDependencies(deviceId, providerId, aliases)
      },
      async enableConnectionPlugin(deviceId, providerId, packageName) {
        const api = await standInApiForDevice(deviceId)
        if (!api.enableConnectionPlugin) {
          throw Object.assign(new Error('connection_unavailable'), {
            code: 'connection_unavailable',
          })
        }
        return api.enableConnectionPlugin(deviceId, providerId, packageName)
      },
      async emailAccounts(deviceId, options) {
        const api = await standInApiForDevice(deviceId, true)
        if (!api.emailAccounts) throw new Error('email_unavailable')
        return api.emailAccounts(deviceId, options)
      },
      async saveEmailAccount(deviceId, account) {
        const api = await standInApiForDevice(deviceId, true)
        if (!api.saveEmailAccount) throw new Error('email_unavailable')
        return api.saveEmailAccount(deviceId, account)
      },
      async removeEmailAccount(deviceId, id) {
        const api = await standInApiForDevice(deviceId, true)
        if (!api.removeEmailAccount) throw new Error('email_unavailable')
        return api.removeEmailAccount(deviceId, id)
      },
      async searchConnectionResources(deviceId, providerId, kind, query, cursor, scope, profile) {
        return (await standInApiForDevice(deviceId)).searchConnectionResources(
          deviceId,
          providerId,
          kind,
          query,
          cursor,
          scope,
          profile
        )
      },
      async conversation(userId, deviceId, message, roleId, options) {
        return (await standInApiForDevice(deviceId)).conversation(
          userId,
          deviceId,
          message,
          roleId,
          options
        )
      },
      async proposal(userId, deviceId, roleId) {
        return (await standInApiForDevice(deviceId)).proposal(userId, deviceId, roleId)
      },
      async learningReport(userId, deviceId, roleId) {
        return (await standInApiForDevice(deviceId)).learningReport(userId, deviceId, roleId)
      },
      async runLearning(userId, deviceId, roleId) {
        return (await standInApiForDevice(deviceId)).runLearning(userId, deviceId, roleId)
      },
      async resolveProposal(userId, deviceId, proposalId, accept, undoVersion, options) {
        return (await standInApiForDevice(deviceId)).resolveProposal(
          userId,
          deviceId,
          proposalId,
          accept,
          undoVersion,
          options
        )
      },
      async proposalTransfer(userId, deviceId, proposalId, action, leaseId, recovery) {
        return (await standInApiForDevice(deviceId)).proposalTransfer(
          userId,
          deviceId,
          proposalId,
          action,
          leaseId,
          recovery
        )
      },
      async notifyAssignment(projectId, issueId, assignmentId, userId, deviceId) {
        return (await standInApiForDevice(deviceId)).notifyAssignment(
          projectId,
          issueId,
          assignmentId,
          userId,
          deviceId
        )
      },
      sharing: {
        async list(userId, deviceId) {
          return (await standInApiForDevice(deviceId)).sharing.list(userId, deviceId)
        },
        async searchUsers(userId, deviceId, query) {
          return (await standInApiForDevice(deviceId)).sharing.searchUsers(userId, deviceId, query)
        },
        async definition(userId, deviceId, kind, id) {
          return (await standInApiForDevice(deviceId)).sharing.definition(
            userId,
            deviceId,
            kind,
            id
          )
        },
        async publish(userId, deviceId, share) {
          return (await standInApiForDevice(deviceId)).sharing.publish(userId, deviceId, share)
        },
        async direct(userId, deviceId, share) {
          return (await standInApiForDevice(deviceId)).sharing.direct(userId, deviceId, share)
        },
        async revoke(userId, deviceId, share) {
          return (await standInApiForDevice(deviceId)).sharing.revoke(userId, deviceId, share)
        },
        async copy(userId, deviceId, share, update) {
          return (await standInApiForDevice(deviceId)).sharing.copy(userId, deviceId, share, update)
        },
      },
      async deviceIdentity(deviceId) {
        const api = await standInApiForDevice(deviceId)
        if (api === localServices.standInApi) return api.deviceIdentity(deviceId)
        const registered = registeredCloudDeviceIdentity(
          deviceId,
          await resolveRegisteredCloudDevice(deviceId)
        )
        if (registered) return registered
        return api.deviceIdentity(deviceId)
      },
      async personalGet(userId, deviceId, options) {
        return (await standInApiForDevice(deviceId)).personalGet(userId, deviceId, options)
      },
      async personalSave(
        userId,
        settings,
        deviceId,
        transferRoleId,
        definitionChange,
        portableTeam
      ) {
        return (await standInApiForDevice(deviceId)).personalSave(
          userId,
          settings,
          deviceId,
          transferRoleId,
          definitionChange,
          portableTeam
        )
      },
      async saveDelegationRoute(userId, deviceId, version, roleId, route) {
        return (await standInApiForDevice(deviceId)).saveDelegationRoute(
          userId,
          deviceId,
          version,
          roleId,
          route
        )
      },
      async readTask(deviceId, taskId, options) {
        return (await standInApiForDevice(deviceId)).readTask(deviceId, taskId, options)
      },
      async assignmentTasks(userId, deviceId, assignments) {
        return (await standInApiForDevice(deviceId)).assignmentTasks(userId, deviceId, assignments)
      },
      async catalog(deviceId, options) {
        return (await standInApiForDevice(deviceId)).catalog(deviceId, options)
      },
      async run(projectId, issueId, userId, projectStore, deviceId, standInId) {
        return (await standInApiForDevice(deviceId)).run(
          projectId,
          issueId,
          userId,
          projectStore,
          deviceId,
          standInId
        )
      },
      async list(userId, deviceId, includeDisabled) {
        return (await standInApiForDevice(deviceId)).list(userId, deviceId, includeDisabled)
      },
      async get(projectId, userId, projectStore, deviceId, standInId) {
        return (await standInApiForDevice(deviceId)).get(
          projectId,
          userId,
          projectStore,
          deviceId,
          standInId
        )
      },
      async save(projectId, userId, projectStore, settings, deviceId) {
        return (await standInApiForDevice(deviceId)).save(
          projectId,
          userId,
          projectStore,
          settings,
          deviceId
        )
      },
    },
    projectDevicePluginApi,
    automationApi,
    attachmentApi: {
      uploadAttachment: localServices.attachmentApi!.uploadAttachment,
      deleteAttachment: localServices.attachmentApi!.deleteAttachment,
      fetchAttachmentBlob: cloudServices.attachmentApi!.fetchAttachmentBlob,
      uploadLocalAttachmentToCloud: attachment =>
        uploadLocalAttachmentToCloud(attachment, cloudServices.attachmentApi!.uploadAttachment),
    },
    userApi: cloudServices.userApi,
    readProjectRuntimeTaskSnapshot: cloudServices.readProjectRuntimeTaskSnapshot,
    cloudBackgroundApi: {
      listTeams: cloudServices.teamApi.listTeams,
      listDevices: async requestOptions => {
        const cloudDevices = await listCloudDevices(
          requestOptions?.signal,
          requestOptions?.deletedDeviceIds
        )
        const merged = mergeKnownDevices(rememberedLocalDevices, cloudDevices)
        attachRegisteredDeviceIds(
          merged,
          readRegisteredDeviceIds(cloudDevices),
          rememberedLocalDevices
        )
        return attachDeletedDeviceIds(merged, readDeletedDeviceIds(cloudDevices), [
          ...rememberedLocalDevices,
          ...runtimeDevices.localRegistrations,
        ])
      },
      listRuntimeWork: requestOptions => listCloudRuntimeWork(requestOptions?.signal),
    },
    getLocalRuntimeSidebarIdentity,
    executorClient: createExecutorClientFromApis({
      isLocalDevice: isLocalDeviceId,
      transportKind: 'backend-relay',
      deviceApi: hybridDeviceApi,
      runtimeWorkApi: hybridRuntimeWorkApi,
      reviewApi: {
        loadTurnFileChangesDiff: cloudServices.taskApi.getTurnFileChangesDiff,
      },
      resolveDevice: resolveExecutorDevice,
    }),
    chatStream: hybridChatStream,
    async recoverRuntimeConnections() {
      projectDevicePluginApis.forEach(api => api.invalidate?.())
      await Promise.all([
        localServices.recoverRuntimeConnections?.(),
        cloudServices.recoverRuntimeConnections?.(),
        cloudRuntimeIpc.reconnect(),
      ])
    },
  }
}

function filterRuntimeChatStreamHandlers(
  handlers: ChatStreamHandlers,
  acceptsDevice: (deviceId?: string | null) => boolean,
  localRuntime: boolean
): ChatStreamHandlers {
  const route = <Payload extends { deviceId?: string }>(handler?: (payload: Payload) => void) =>
    handler
      ? (payload: Payload) => {
          if (acceptsDevice(payload.deviceId)) handler(payload)
        }
      : undefined

  const onBlockUpdated = handlers.onBlockUpdated
  return {
    acceptsToolSnapshotUpdates: handlers.acceptsToolSnapshotUpdates,
    onChatStart: route(handlers.onChatStart),
    onChatChunk: route(handlers.onChatChunk),
    onChatDone: route(handlers.onChatDone),
    onChatError: route(handlers.onChatError),
    onChatRecovered: route(handlers.onChatRecovered),
    onBlockCreated: route(handlers.onBlockCreated),
    onBlockUpdated: onBlockUpdated
      ? (payload, snapshot) => {
          if (!acceptsDevice(payload.deviceId)) return
          if (snapshot) onBlockUpdated(payload, snapshot)
          else onBlockUpdated(payload)
        }
      : undefined,
    onSubagentActivity: route(handlers.onSubagentActivity),
    onRuntimeTaskTitleUpdated: route(handlers.onRuntimeTaskTitleUpdated),
    // The local executor can create work on a remote device through MCP.
    // Catalog invalidation carries that target address but no conversation data.
    onRuntimeWorkChanged: localRuntime
      ? handlers.onRuntimeWorkChanged
      : route(handlers.onRuntimeWorkChanged),
    onRuntimeGoalUpdated: route(handlers.onRuntimeGoalUpdated),
    onRuntimeGoalCleared: route(handlers.onRuntimeGoalCleared),
    onRuntimeMessageSequenceChanged: route(handlers.onRuntimeMessageSequenceChanged),
    onRuntimeSupervisorUpdated: route(handlers.onRuntimeSupervisorUpdated),
    onRuntimeTurnUpdated: route(handlers.onRuntimeTurnUpdated),
    onRuntimePlanUpdated: route(handlers.onRuntimePlanUpdated),
    onGuidanceApplied: route(handlers.onGuidanceApplied),
    onRuntimeEventLagged: handlers.onRuntimeEventLagged,
    onRuntimeTransportReplaced: localRuntime ? handlers.onRuntimeTransportReplaced : undefined,
    onIssueShared: localRuntime ? undefined : handlers.onIssueShared,
    onIssueAssignmentsChanged: localRuntime ? undefined : handlers.onIssueAssignmentsChanged,
    onWeworkNotification: acceptsDevice(undefined) ? handlers.onWeworkNotification : undefined,
    onProjectTaskAssigned: handlers.onProjectTaskAssigned
      ? payload => {
          if ((payload.projectStore === 'local') === localRuntime)
            handlers.onProjectTaskAssigned?.(payload)
        }
      : undefined,
  }
}

function rejectsRuntimeTaskCreateV3(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 422 || !Array.isArray(error.detail)) {
    return false
  }
  return error.detail.some(item => {
    if (!item || typeof item !== 'object' || !('loc' in item)) return false
    const location = (item as { loc?: unknown }).loc
    return Array.isArray(location) && location.includes('schemaVersion')
  })
}

function isUnsupportedRuntimeMaterialization(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    ((error.status === 404 && error.detail === 'Not Found') ||
      error.status === 405 ||
      rejectsRuntimeTaskCreateV3(error))
  )
}
