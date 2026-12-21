import type { TemporaryConnectionApproval } from './temporaryConnectionApproval'
import { createStandInExecutorApi } from '@/api/standIn'
import { createIssueHumanRequestsApi } from '@/api/issueHumanRequests'
import { resolveRuntimeProviderExtension, type ProjectDevicePluginApi } from '@/providers'
import {
  requestRunnerSelection,
  type RunnerSelectionRequest,
} from '@wegent/collaboration/runner-selection'
import { getToken } from '@/api/auth'
import { createAgentResourceApi } from '@/api/agentResources'
import { createAttachmentApi } from '@/api/attachments'
import { createDeviceApi } from '@/api/devices'
import { createDeliveryApi } from '@/api/deliveries'
import { createExecutorClientFromApis, type ExecutorTransportKind } from '@/api/executorAccess'
import { createGitApi } from '@/api/git'
import { createHttpClient } from '@/api/http'
import { createImSessionApi } from '@/api/imSessions'
import { createModelApi } from '@/api/models'
import { createPersonalAssistantAccountApi } from '@/api/personalAssistantAccount'
import { createProjectApi } from '@/api/projects'
import { createRuntimeWorkApi, createProjectRuntimeTaskSnapshotReader } from '@/api/runtimeWork'
import { createRuntimeWorkApiFromIpc } from '@/api/local/localServices'
import { createRuntimeProfileApi } from '@/api/runtimeProfiles'
import { createSkillApi } from '@/api/skills'
import { createTaskApi } from '@/api/tasks'
import { createTeamApi } from '@/api/teams'
import { createUserApi } from '@/api/users'
import { getRuntimeConfig } from '@/config/runtime'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { createRemoteTerminalClient } from '@/lib/remote-terminal-socket'
import { createChatStream } from '@/stream/chatStream'
import { createWorkbenchDeviceResolver } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import {
  createCloudRuntimeIpcClient,
  createSocketClient,
  type CloudRuntimeIpcClient,
  type SocketAccount,
} from '@wegent/chat-core'
import { createRuntimeComposerApi } from '@wegent/chat-core/runtime-composer-api'
import { buildInstalledPluginProjectCatalog } from '@wegent/collaboration'
import { createProjectChatClient } from '@/api/backend/projectChatSocket'
import { createProjectChatAgentApi } from '@/api/projectChatAgents'
import { createProjectAutomationApi } from '@/api/projectAutomations'
import { createProjectIncomingHookApi } from '@/api/projectIncomingHooks'
import { createPluginApi } from '@/api/plugins'
import {
  createWeworkSharedWorkspaceApi,
  createWeworkWorkspaceRuntimePort,
} from '@/features/collaboration'

export const WEWORK_CLIENT_ORIGIN = 'wework'

export interface BackendWorkbenchServicesOptions {
  apiBaseUrl: string
  socketBaseUrl: string
  socketPath: string
  getToken: () => string | null
  account?: SocketAccount
  redirectOnUnauthorized?: boolean
  transportKind?: ExecutorTransportKind
  runtimeIpc?: CloudRuntimeIpcClient
}

export function createBackendWorkbenchServices(
  options: Partial<BackendWorkbenchServicesOptions> = {}
): WorkbenchServices {
  const runtimeConfig = getRuntimeConfig()
  const apiBaseUrl = options.apiBaseUrl ?? runtimeConfig.apiBaseUrl
  const socketBaseUrl = options.socketBaseUrl ?? runtimeConfig.socketBaseUrl
  const socketPath = options.socketPath ?? runtimeConfig.socketPath
  const resolveToken = options.getToken ?? getToken
  const transportKind = options.transportKind ?? 'backend-relay'
  const client = createHttpClient({
    baseUrl: apiBaseUrl,
    getToken: resolveToken,
    signal: options.account?.signal,
    redirectOnUnauthorized: options.redirectOnUnauthorized,
  })
  const deviceApi = createDeviceApi(client)
  const projectApi = createProjectApi(client)
  const runtimeWorkApi: NonNullable<WorkbenchServices['runtimeWorkApi']> =
    createRuntimeWorkApi(client)
  const taskApi = createTaskApi(client)
  const deliveryApi = createDeliveryApi(client)
  const socketClient = createSocketClient({
    socketBaseUrl: () => socketBaseUrl,
    path: socketPath,
    namespace: '/chat',
    account: options.account,
    getToken: resolveToken,
    auth: { client_origin: WEWORK_CLIENT_ORIGIN },
    logger: console,
  })
  const projectChatClient = createProjectChatClient({
    account: options.account,
    requestRunnerSelection: request => requestRunnerSelection(request as RunnerSelectionRequest),
    socketBaseUrl,
    socketPath,
    getToken: resolveToken,
  })

  projectChatClient.deleteComment = async (projectId, taskId, messageId) => {
    return client.delete<{ badges_changed: boolean }>(
      `/v1/cloud-projects/${encodeURIComponent(projectId)}/loop-items/${encodeURIComponent(taskId)}/activity-comments/${encodeURIComponent(messageId)}`
    )
  }

  const teamApi = createTeamApi(client)
  const modelApi = createModelApi(client)
  const projectChatAgentApi = createProjectChatAgentApi(client)
  const projectAutomationApi = createProjectAutomationApi(client)
  const runtimeProfileApi = createRuntimeProfileApi(client)
  const projectIncomingHookApi = createProjectIncomingHookApi(client)
  const sharedWorkspaceApi = createWeworkSharedWorkspaceApi({
    client,
    deliveryApi,
    projectAutomationApi,
    projectIncomingHookApi,
    runtimeProfileApi,
    projectChatAgentApi,
  })
  const workspaceRuntimePort = createWeworkWorkspaceRuntimePort(deliveryApi, projectAutomationApi)
  const cloudPluginApi = createPluginApi(client, apiBaseUrl)
  const composerRuntimeIpc =
    options.runtimeIpc ??
    createCloudRuntimeIpcClient({
      account: options.account,
      socketBaseUrl,
      socketPath,
      getToken: resolveToken,
      clientOrigin: 'wework',
    })
  const projectDevicePluginApis = new Map<string, ProjectDevicePluginApi>()
  const agentResourceApi = createAgentResourceApi(
    client,
    deviceId => composerRuntimeIpc.request('runtime.runner.catalog', {}, deviceId),
    socketBaseUrl
  )
  let knownDevices: DeviceInfo[] | null = null
  let discoveryRevision = 0
  let lastDiscoveryRevision = 0
  const discoverDevices = deviceApi.listDevices
  const observeDevices: typeof discoverDevices = async options => {
    const revision = ++discoveryRevision
    const devices = await discoverDevices(options)
    if (revision >= lastDiscoveryRevision) {
      lastDiscoveryRevision = revision
      knownDevices = devices
      const resolver = createWorkbenchDeviceResolver(devices)
      projectDevicePluginApis.forEach((api, id) => api.observeDevice?.(resolver.resolve(id)))
    }
    return devices
  }
  deviceApi.listDevices = observeDevices
  deviceApi.getAllDevices = observeDevices
  const ownerRuntimeApis = new Map<string, ReturnType<typeof createRuntimeWorkApiFromIpc>>()
  const ownerRuntimeApi = (deviceId: string) => {
    let api = ownerRuntimeApis.get(deviceId)
    if (!api) {
      api = createRuntimeWorkApiFromIpc(
        (method, params) => composerRuntimeIpc.request(method, params, deviceId),
        async () => deviceId
      )
      ownerRuntimeApis.set(deviceId, api)
    }
    return api
  }
  const listAllRuntimeWork = runtimeWorkApi.listRuntimeWork
  runtimeWorkApi.openPlatformTask = (
    deviceId,
    platformTaskId,
    expectedApiBaseUrl,
    expectedUserId
  ) =>
    ownerRuntimeApi(deviceId).openPlatformTask(
      deviceId,
      platformTaskId,
      expectedApiBaseUrl,
      expectedUserId
    )
  runtimeWorkApi.getRuntimeTask = (address, requestOptions) =>
    ownerRuntimeApi(address.deviceId).getRuntimeTask(address, requestOptions)
  runtimeWorkApi.listRuntimeWork = options =>
    options?.deviceId
      ? ownerRuntimeApi(options.deviceId).listRuntimeWork(options)
      : listAllRuntimeWork(options)
  runtimeWorkApi.upsertLocalRuntimeProject = data =>
    ownerRuntimeApi(data.deviceId).upsertLocalRuntimeProject(data)
  const projectDevicePluginApi = (deviceId: string) => {
    let api = projectDevicePluginApis.get(deviceId)
    if (!api) {
      api = resolveRuntimeProviderExtension('plugins').createRemoteProjectDevicePluginApi(
        deviceId,
        (rpcMethod, rpcParams) => composerRuntimeIpc.request(rpcMethod, rpcParams, deviceId)
      )
      projectDevicePluginApis.set(deviceId, api)
      if (knownDevices)
        api.observeDevice?.(createWorkbenchDeviceResolver(knownDevices).resolve(deviceId))
    }
    return api
  }
  const pluginApi = {
    async listPlugins(deviceId: string) {
      const response = await cloudPluginApi.listInstalledPlugins(deviceId)
      return buildInstalledPluginProjectCatalog(response.items)
    },
  }

  return {
    agentResourceApi,
    issueHumanRequestsApi: createIssueHumanRequestsApi(client),
    teamApi,
    modelApi,
    skillApi: createSkillApi(client),
    projectApi,
    gitApi: createGitApi(client),
    taskApi,
    deviceApi,
    deliveryApi,
    subscribeProgramChanges: (deviceId, subscription, wake) =>
      composerRuntimeIpc.subscribe(({ event, payload }) => {
        if (
          event === 'executor.event_lagged' ||
          (event === 'runtime.project_programs.changed' &&
            payload.deviceId === deviceId &&
            payload.subscription === subscription)
        )
          wake()
      }),
    projectProgramRequest: (deviceId, payload) =>
      composerRuntimeIpc.request('runtime.project_programs.manage', payload, deviceId),
    projectWorkbenchRequest: (path, init) => {
      if (!path.startsWith('/api/v1/')) throw new Error('Unexpected project workbench endpoint')
      return client.requestJson(path.slice('/api'.length), init)
    },
    sharedWorkspaceApi,
    workspaceRuntimePort,
    projectSpaceApis: {
      cloud: deliveryApi,
      defaultLocation: 'cloud',
    },
    projectSpaceDetailServices: {
      cloud: {
        deliveryApi,
        projectChatClient,
        projectChatAgentApi,
        projectAutomationApi,
        runtimeProfileApi,
        projectIncomingHookApi,
        deviceApi,
        modelApi,
        teamApi,
        pluginApi,
      },
    },
    imSessionApi: createImSessionApi(client),
    runtimeWorkApi,
    temporaryConnectionApprovalApi: {
      async list(deviceId, taskId) {
        const { items } = await composerRuntimeIpc.request<{
          items: TemporaryConnectionApproval[]
        }>('runtime.connections.temporary.approval.list', { taskId }, deviceId)
        return items
      },
      resolve: (deviceId, taskId, { approvalId, version, sha256, scope }, approved) =>
        composerRuntimeIpc.request(
          'runtime.connections.temporary.approval.resolve',
          { taskId, approvalId, version, sha256, scope, approved },
          deviceId
        ),
    },
    readProjectRuntimeTaskSnapshot: createProjectRuntimeTaskSnapshotReader(client),
    personalAssistantAccountApi: createPersonalAssistantAccountApi(client),
    standInApi: createStandInExecutorApi(
      (method, payload, deviceId) => composerRuntimeIpc.request(method, payload, deviceId),
      cloudPluginApi
    ),
    tailRemoteDeviceLogs: (deviceId, requestOptions) =>
      composerRuntimeIpc.request(
        'runtime.diagnostics.tail_logs',
        { maxBytes: requestOptions?.maxBytes ?? 512 * 1024 },
        deviceId,
        requestOptions?.timeoutMs ?? 6000
      ),
    composerCatalogApi: createRuntimeComposerApi(composerRuntimeIpc, deviceId =>
      cloudPluginApi.listInstalledPlugins(deviceId).then(response => response.items)
    ),
    pluginApi,
    projectDevicePluginApi,
    attachmentApi: createAttachmentApi({
      apiBaseUrl,
      getToken: resolveToken,
    }),
    executorClient: createExecutorClientFromApis({
      transportKind,
      deviceApi,
      runtimeWorkApi,
      reviewApi: {
        loadTurnFileChangesDiff: taskApi.getTurnFileChangesDiff,
      },
    }),
    userApi: createUserApi(client),
    socketClient: {
      ensureConnected: (...args) => socketClient.ensureConnected(...args),
      dispose: () => {
        socketClient.dispose()
        composerRuntimeIpc.dispose()
      },
    },
    async recoverRuntimeConnections() {
      projectDevicePluginApis.forEach(api => api.invalidate?.())
      socketClient.disconnect()
      await socketClient.connect(undefined, true)
    },
    projectChatClient,
    projectChatAgentApi,
    projectAutomationApi,
    runtimeProfileApi,
    projectIncomingHookApi,
    workspaceSessionApi: {
      startProjectTerminal: projectApi.startTerminalSession,
      startProjectCodeServer: projectApi.startCodeServerSession,
      startDeviceTerminal: deviceApi.startTerminal,
      startDeviceCodeServer: deviceApi.startCodeServer,
      startDeviceExtensionSession: deviceApi.startExtensionSession,
      revokeDeviceExtensionSession: deviceApi.revokeExtensionSession,
      createRemoteTerminalClient: sessionId =>
        createRemoteTerminalClient(sessionId, {
          socketBaseUrl,
          socketPath,
          getToken: resolveToken,
        }),
    },
    chatStream: createChatStream(socketClient.socket),
  }
}
