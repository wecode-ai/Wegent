import type {
  RuntimeMessageSequenceRequest,
  RuntimeMessageSequenceResult,
} from '@/api/runtimeMessageSequence'
import type { createDeviceApi } from '@/api/devices'
import type { createRuntimeWorkApi } from '@/api/runtimeWork'
import type {
  DeviceCommandResponse,
  DeviceInfo,
  LocalDeviceSkill,
  RuntimeRollbackRequest,
  RuntimeGoalClearRequest,
  RuntimeGoalClearResponse,
  RuntimeGoalGetRequest,
  RuntimeGoalGetResponse,
  RuntimeGoalSetRequest,
  RuntimeGoalSetResponse,
  RuntimeSupervisorClearRequest,
  RuntimeSupervisorGetRequest,
  RuntimeSupervisorResolveRequest,
  RuntimeSupervisorResponse,
  RuntimeSupervisorRunNowRequest,
  RuntimeSupervisorSetRequest,
  RuntimeHandoffRetryRequest,
  RuntimeFileChangesRevertRequest,
  RuntimeFileChangesRevertResponse,
  RuntimeCompactRequest,
  RuntimeGuidanceRequest,
  RuntimeGuidanceResponse,
  RuntimeInterruptAndSendRequest,
  RuntimeModelPrepareRequest,
  RuntimeSendRequest,
  RuntimeSendResponse,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  RuntimeTaskCancelRequest,
  RuntimeTaskCancelResponse,
  RuntimeTaskCreateRequest,
  RuntimeTaskCreateResponse,
  RuntimeTaskForkRequest,
  RuntimeTaskForkResponse,
  RuntimeTaskQueueReorderRequest,
  RuntimeTaskQueueReorderResponse,
  RuntimeTranscriptRequest,
  RuntimeTranscriptResponse,
  RuntimeTranscriptSearchRequest,
  RuntimeTranscriptSearchResponse,
  RuntimeWorktreeCapabilitiesRequest,
  RuntimeWorktreeCapabilitiesResponse,
  RuntimeWorktreePreflightRequest,
  RuntimeWorktreePreflightResponse,
  RuntimeWorkspaceOpenRequest,
  RuntimeWorkspaceOpenResponse,
  RuntimeWorkspaceRemoveRequest,
  RuntimeWorkspaceRenameRequest,
  RuntimeWorkListResponse,
  RuntimeWorkSearchRequest,
  RuntimeWorkSearchResponse,
  RuntimeWorkspaceSearchRequest,
  RuntimeWorkspaceSearchResponse,
} from '@/types/api'
import type { HttpRequestOptions } from './http'
import type { RuntimeWorkListRequestOptions } from './runtimeWork'
import type {
  WorkspaceFileApi,
  WorkspaceTextFileResponse,
  WorkspaceTreeResponse,
} from '@/types/workspace-files'

export type ExecutorTransportKind = 'local-ipc' | 'backend-relay'

export interface ExecutorRegistryEntry {
  deviceId: string
  name: string
  status: DeviceInfo['status']
  version?: string | null
  capabilities: string[]
  transportKind: ExecutorTransportKind
  device: DeviceInfo
}

export interface ExecutorRegistry {
  refresh: (signal?: AbortSignal) => Promise<ExecutorRegistryEntry[]>
  list: () => ExecutorRegistryEntry[]
  resolve: (deviceId: string) => Promise<ExecutorRegistryEntry>
}

export interface ExecutorCommandClient {
  listDevices: (
    requestOptions?: Pick<HttpRequestOptions, 'signal'> & { includeWorktreeCapabilities?: boolean }
  ) => Promise<DeviceInfo[]>
  getHomeDirectory: (deviceId: string) => Promise<string>
  getProjectWorkspaceRoot: (deviceId: string) => Promise<string>
  listDirectories: (deviceId: string, path: string) => Promise<string[]>
  createDirectory: (deviceId: string, path: string) => Promise<void>
  executeCommand: (
    deviceId: string,
    data: {
      command_key: string
      path?: string
      cwd?: string
      task_id?: string
      args?: string[]
      env?: Record<string, unknown>
      timeout_seconds?: number
      max_output_bytes?: number
    }
  ) => Promise<DeviceCommandResponse>
  upgradeDevice: ReturnType<typeof createDeviceApi>['upgradeDevice']
  listSkills: (deviceId: string) => Promise<LocalDeviceSkill[]>
}

export interface ExecutorRuntimeClient {
  /** Optional point lookup on the owning executor; it never reads transcript bodies. */
  getRuntimeTask?: (
    address: RuntimeTaskAddress,
    options?: Pick<HttpRequestOptions, 'signal'>
  ) => Promise<RuntimeTaskSummary | null>
  prepareRuntimeModel: (data: RuntimeModelPrepareRequest) => Promise<boolean>
  listRuntimeWork: (
    requestOptions?: RuntimeWorkListRequestOptions
  ) => Promise<RuntimeWorkListResponse>
  prepareDeviceWorkspace: ReturnType<typeof createRuntimeWorkApi>['prepareDeviceWorkspace']
  deleteDeviceWorkspace: ReturnType<typeof createRuntimeWorkApi>['deleteDeviceWorkspace']
  getRuntimeTranscript: (
    data: RuntimeTranscriptRequest,
    options?: Pick<HttpRequestOptions, 'signal'>
  ) => Promise<RuntimeTranscriptResponse>
  searchRuntimeTranscript: (
    data: RuntimeTranscriptSearchRequest
  ) => Promise<RuntimeTranscriptSearchResponse>
  searchRuntimeWork: (data: RuntimeWorkSearchRequest) => Promise<RuntimeWorkSearchResponse>
  searchRuntimeWorkspace: (
    data: RuntimeWorkspaceSearchRequest
  ) => Promise<RuntimeWorkspaceSearchResponse>
  revertRuntimeFileChanges: (
    data: RuntimeFileChangesRevertRequest
  ) => Promise<RuntimeFileChangesRevertResponse>
  sendRuntimeMessage: (data: RuntimeSendRequest) => Promise<RuntimeSendResponse>
  interruptAndSendRuntimeMessage: (
    data: RuntimeInterruptAndSendRequest
  ) => Promise<RuntimeSendResponse>
  rollbackRuntimeTask: (data: RuntimeRollbackRequest) => Promise<RuntimeSendResponse>
  compactRuntimeTask: (data: RuntimeCompactRequest) => Promise<RuntimeSendResponse>
  guideRuntimeTask: (data: RuntimeGuidanceRequest) => Promise<RuntimeGuidanceResponse>
  controlRuntimeMessageSequence?: (
    data: RuntimeMessageSequenceRequest
  ) => Promise<RuntimeMessageSequenceResult>
  getRuntimeGoal: (data: RuntimeGoalGetRequest) => Promise<RuntimeGoalGetResponse>
  setRuntimeGoal: (data: RuntimeGoalSetRequest) => Promise<RuntimeGoalSetResponse>
  clearRuntimeGoal: (data: RuntimeGoalClearRequest) => Promise<RuntimeGoalClearResponse>
  getRuntimeSupervisor: (data: RuntimeSupervisorGetRequest) => Promise<RuntimeSupervisorResponse>
  setRuntimeSupervisor: (data: RuntimeSupervisorSetRequest) => Promise<RuntimeSupervisorResponse>
  clearRuntimeSupervisor: (
    data: RuntimeSupervisorClearRequest
  ) => Promise<RuntimeSupervisorResponse>
  runRuntimeSupervisorNow: (
    data: RuntimeSupervisorRunNowRequest
  ) => Promise<RuntimeSupervisorResponse>
  resolveRuntimeSupervisor: (
    data: RuntimeSupervisorResolveRequest
  ) => Promise<RuntimeSupervisorResponse>
  listHandoffSegments?: ReturnType<typeof createRuntimeWorkApi>['listHandoffSegments']
  retryHandoffSegment?: (data: RuntimeHandoffRetryRequest) => Promise<RuntimeSendResponse>
  openRuntimeWorkspace: (data: RuntimeWorkspaceOpenRequest) => Promise<RuntimeWorkspaceOpenResponse>
  upsertLocalRuntimeProject: ReturnType<typeof createRuntimeWorkApi>['upsertLocalRuntimeProject']
  renameRuntimeWorkspace: (
    data: RuntimeWorkspaceRenameRequest
  ) => Promise<RuntimeWorkspaceOpenResponse>
  removeRuntimeWorkspace: (
    data: RuntimeWorkspaceRemoveRequest
  ) => Promise<RuntimeWorkspaceOpenResponse>
  reorderRuntimeProjects: ReturnType<typeof createRuntimeWorkApi>['reorderRuntimeProjects']
  setRuntimeProjectPinned: ReturnType<typeof createRuntimeWorkApi>['setRuntimeProjectPinned']
  setRuntimeProjectAppearance: ReturnType<
    typeof createRuntimeWorkApi
  >['setRuntimeProjectAppearance']
  syncRuntimeRemoteProjects: ReturnType<typeof createRuntimeWorkApi>['syncRuntimeRemoteProjects']
  activateRuntimeProject: ReturnType<typeof createRuntimeWorkApi>['activateRuntimeProject']
  reorderRuntimeProjectTasks: ReturnType<typeof createRuntimeWorkApi>['reorderRuntimeProjectTasks']
  setRuntimeTaskPinned: ReturnType<typeof createRuntimeWorkApi>['setRuntimeTaskPinned']
  getWorktreeCapabilities: (
    data: RuntimeWorktreeCapabilitiesRequest
  ) => Promise<RuntimeWorktreeCapabilitiesResponse>
  preflightWorktree: (
    data: RuntimeWorktreePreflightRequest
  ) => Promise<RuntimeWorktreePreflightResponse>
  archiveRuntimeTask: ReturnType<typeof createRuntimeWorkApi>['archiveRuntimeTask']
  renameRuntimeTask: ReturnType<typeof createRuntimeWorkApi>['renameRuntimeTask']
  listArchivedConversations: ReturnType<typeof createRuntimeWorkApi>['listArchivedConversations']
  archiveConversation: ReturnType<typeof createRuntimeWorkApi>['archiveConversation']
  archiveProjectConversations: ReturnType<
    typeof createRuntimeWorkApi
  >['archiveProjectConversations']
  archiveAllConversations: ReturnType<typeof createRuntimeWorkApi>['archiveAllConversations']
  unarchiveConversation: ReturnType<typeof createRuntimeWorkApi>['unarchiveConversation']
  deleteArchivedConversation: ReturnType<typeof createRuntimeWorkApi>['deleteArchivedConversation']
  deleteArchivedConversationsBulk: ReturnType<
    typeof createRuntimeWorkApi
  >['deleteArchivedConversationsBulk']
  cancelRuntimeTask: (request: RuntimeTaskCancelRequest) => Promise<RuntimeTaskCancelResponse>
  forceStartRuntimeTask: (address: RuntimeTaskAddress) => Promise<RuntimeTaskCancelResponse>
  reorderQueuedRuntimeTask: (
    data: RuntimeTaskQueueReorderRequest
  ) => Promise<RuntimeTaskQueueReorderResponse>
  createRuntimeTask: (
    data: RuntimeTaskCreateRequest,
    beforeDispatch?: () => Promise<void>
  ) => Promise<RuntimeTaskCreateResponse>
  forkRuntimeTask: (data: RuntimeTaskForkRequest) => Promise<RuntimeTaskForkResponse>
}

export interface ExecutorReviewClient {
  loadTurnFileChangesDiff?: (subtaskId: string) => Promise<{ diff: string }>
  revertTurnFileChanges?: ReturnType<typeof createRuntimeWorkApi>['revertRuntimeFileChanges']
}

export interface ExecutorClient {
  registry: ExecutorRegistry
  runtime: ExecutorRuntimeClient
  commands: ExecutorCommandClient
  files: WorkspaceFileApi
  review: ExecutorReviewClient
}

interface ExecutorAccessApis {
  isLocalDevice?: (deviceId: string) => boolean
  transportKind: ExecutorTransportKind
  deviceApi: Pick<
    ReturnType<typeof createDeviceApi>,
    | 'listDevices'
    | 'getHomeDirectory'
    | 'getProjectWorkspaceRoot'
    | 'listDirectories'
    | 'createDirectory'
    | 'executeCommand'
    | 'upgradeDevice'
    | 'listSkills'
  > &
    Pick<
      WorkspaceFileApi,
      'listWorkspaceEntries' | 'readWorkspaceTextFile' | 'writeWorkspaceTextFile'
    > & {
      readWorkspaceFileChunk: NonNullable<WorkspaceFileApi['readWorkspaceFileChunk']>
    }
  runtimeWorkApi: ExecutorRuntimeClient
  reviewApi?: ExecutorReviewClient
  resolveDevice?: (deviceId: string) => Promise<DeviceInfo | null>
}

export function createInMemoryExecutorRegistry(
  loadEntries: (signal?: AbortSignal) => Promise<ExecutorRegistryEntry[]>,
  loadEntry?: (deviceId: string) => Promise<ExecutorRegistryEntry | null>
): ExecutorRegistry {
  let entries: ExecutorRegistryEntry[] = []

  const refresh = async (signal?: AbortSignal) => {
    entries = await loadEntries(signal)
    return entries
  }

  const resolve = async (deviceId: string) => {
    if (entries.length === 0 && !loadEntry) {
      await refresh()
    }
    let entry = entries.find(item => item.deviceId === deviceId)
    if (loadEntry) {
      const loadedEntry = await loadEntry(deviceId)
      entries = entries.filter(item => item.deviceId !== deviceId)
      entry = loadedEntry ?? undefined
      if (loadedEntry) {
        entries = [...entries.filter(item => item.deviceId !== loadedEntry.deviceId), loadedEntry]
      }
    }
    if (!entry) {
      throw new Error(`executor-not-found:${deviceId}`)
    }
    if (entry.status === 'offline') {
      throw new Error(`executor-offline:${deviceId}`)
    }
    return entry
  }

  return {
    refresh,
    list: () => entries,
    resolve,
  }
}

export function createExecutorClientFromApis({
  transportKind,
  isLocalDevice,
  deviceApi,
  runtimeWorkApi,
  reviewApi,
  resolveDevice,
}: ExecutorAccessApis): ExecutorClient {
  const routeKinds =
    transportKind === 'local-ipc'
      ? new Set(['local-ipc', 'app-ipc'])
      : new Set(['cloud-relay', 'remote-relay'])
  const statusForTransport = (device: DeviceInfo): ExecutorRegistryEntry['status'] => {
    const routeStatuses =
      device.runtime_routes
        ?.filter(route => routeKinds.has(route.kind))
        .map(route => route.status) ?? []
    if (routeStatuses.length === 0) return device.status
    if (routeStatuses.includes('online')) return 'online'
    if (routeStatuses.includes('busy')) return 'busy'
    return 'offline'
  }
  const createRegistryEntry = (device: DeviceInfo): ExecutorRegistryEntry => ({
    deviceId: device.device_id,
    name: device.name,
    status: statusForTransport(device),
    version: device.executor_version,
    capabilities: device.capabilities ?? [],
    transportKind,
    device,
  })
  const registry = createInMemoryExecutorRegistry(
    async signal => {
      const devices = signal
        ? await deviceApi.listDevices({ signal })
        : await deviceApi.listDevices()
      return devices.map(createRegistryEntry)
    },
    resolveDevice
      ? async deviceId => {
          const device = await resolveDevice(deviceId)
          return device ? createRegistryEntry(device) : null
        }
      : undefined
  )

  const resolve = (deviceId: string) => registry.resolve(deviceId)
  const commands: ExecutorCommandClient = {
    listDevices: async requestOptions => {
      // A display-only snapshot must not replace the executor registry's full capabilities.
      if (requestOptions?.includeWorktreeCapabilities === false)
        return deviceApi.listDevices(requestOptions)
      const entries = await registry.refresh(requestOptions?.signal)
      return entries.map(entry => entry.device)
    },
    async getHomeDirectory(deviceId) {
      await resolve(deviceId)
      return deviceApi.getHomeDirectory(deviceId)
    },
    async getProjectWorkspaceRoot(deviceId) {
      await resolve(deviceId)
      return deviceApi.getProjectWorkspaceRoot(deviceId)
    },
    async listDirectories(deviceId, path) {
      await resolve(deviceId)
      return deviceApi.listDirectories(deviceId, path)
    },
    async createDirectory(deviceId, path) {
      await resolve(deviceId)
      return deviceApi.createDirectory(deviceId, path)
    },
    async executeCommand(deviceId, data) {
      await resolve(deviceId)
      return deviceApi.executeCommand(deviceId, data)
    },
    async upgradeDevice(deviceId, options) {
      await resolve(deviceId)
      return deviceApi.upgradeDevice(deviceId, options)
    },
    async listSkills(deviceId) {
      await resolve(deviceId)
      return deviceApi.listSkills(deviceId)
    },
  }

  const writeWorkspaceTextFile = deviceApi.writeWorkspaceTextFile
  const files: WorkspaceFileApi = {
    async resolvePreview(deviceId, path, root) {
      await resolve(deviceId)
      return {
        local: isLocalDevice?.(deviceId) ?? transportKind === 'local-ipc',
        readChunk: offset => deviceApi.readWorkspaceFileChunk(deviceId, path, offset, root),
        readText: () => deviceApi.readWorkspaceTextFile(deviceId, path, root),
      }
    },
    async listWorkspaceEntries(
      deviceId: string,
      path: string,
      workspaceRoot?: string
    ): Promise<WorkspaceTreeResponse> {
      await resolve(deviceId)
      return workspaceRoot === undefined
        ? deviceApi.listWorkspaceEntries(deviceId, path)
        : deviceApi.listWorkspaceEntries(deviceId, path, workspaceRoot)
    },
    async searchWorkspaceEntries(deviceId, root, query, cancellationToken) {
      await resolve(deviceId)
      return runtimeWorkApi.searchRuntimeWorkspace({
        deviceId,
        root,
        query,
        cancellationToken,
      })
    },
    async readWorkspaceTextFile(
      deviceId: string,
      filePath: string,
      workspaceRoot: string
    ): Promise<WorkspaceTextFileResponse> {
      await resolve(deviceId)
      return deviceApi.readWorkspaceTextFile(deviceId, filePath, workspaceRoot)
    },
    async readWorkspaceFileChunk(deviceId, filePath, offset, workspaceRoot) {
      await resolve(deviceId)
      return deviceApi.readWorkspaceFileChunk(deviceId, filePath, offset, workspaceRoot)
    },
    ...(writeWorkspaceTextFile
      ? {
          async writeWorkspaceTextFile(
            deviceId: string,
            filePath: string,
            content: string,
            expectedRevision: string
          ) {
            await resolve(deviceId)
            return writeWorkspaceTextFile(deviceId, filePath, content, expectedRevision)
          },
        }
      : {}),
  }
  const runtime: ExecutorRuntimeClient = {
    ...runtimeWorkApi,
    async getWorktreeCapabilities(data) {
      await resolve(data.deviceId)
      return runtimeWorkApi.getWorktreeCapabilities(data)
    },
    async preflightWorktree(data) {
      await resolve(data.deviceId)
      return runtimeWorkApi.preflightWorktree(data)
    },
  }

  return {
    registry,
    runtime,
    commands,
    files,
    review: reviewApi ?? {},
  }
}
