import type { HandoffSegmentReadOptions } from '@/api/runtimeWork'
import {
  confirmsRuntimeHandoff,
  runtimeRequestParams,
  supervisorRequestParams,
} from '@/api/runtimeRequest'
import type {
  RuntimeMessageSequenceRequest,
  RuntimeMessageSequenceResult,
} from '@/api/runtimeMessageSequence'
import { getDesktopE2ERuntimeConfig } from '@/e2e/runtime-config'
import { runtimeProjectRefFromWorkspace } from '../../../../packages/chat-core/src/runtime-project-metadata'
import type { RuntimeTaskArchiveRequest } from '../../../../packages/chat-core/src/runtime-management-types'
import type { ConnectionDependencyPluginApi } from '@/api/standInConnectionDependencies'
import { createStandInExecutorApi } from '@/api/standIn'
import { setCoreDshPluginEnabled } from '@/features/dsh-plugins/coreDshPlugins'
import { getDshExtensionHost } from '@/features/dsh-runtime/dshExtensions'
import { raceWithTimeout } from '@/lib/promise-timeout'
import {
  modelInterfaceRuntimeConfig,
  modelHarnessUpstream,
} from '../../../electron/src/host/model-interface-runtime'
import type { McpAppRequest } from '@/api/mcpApps'
import { createAssignmentRouting } from './assignmentRouting'
import {
  groupAgentModels,
  requiresCloudModelCatalog,
  resolveRunnerSelection,
  runnerModelKey,
  type RunnerModelIdentity,
  type RunnerSelection,
} from '@wegent/collaboration'
import type { RunnerEnvironment, RunnerModel } from '@wegent/collaboration'
import { createReplyPredictionApi } from '@/api/runtime/replyPredictionApi'
import { createLocalProjectAutomationApi } from './localProjectAutomations'
import {
  cancellableTextGeneration,
  textGenerationRequest,
} from '@/api/runtime/textGenerationCancellation'
import {
  createRuntimeComposerApi,
  decodeRuntimeSkills,
} from '@wegent/chat-core/runtime-composer-api'
import type { InstalledPlugin } from '@wegent/chat-core/installed-plugin-types'
import { codexRuntimeModels } from '@wegent/chat-core/runtime-model-catalog'
import { providerExecutionToolId } from '@wegent/chat-core/runtime-model-selection'
import { conversationRunnerModels } from '@wegent/collaboration'
import { observeLocalQuotaCapability } from './localQuotaAvailability'
import {
  buildLocalRuntimeExecutionRequest as buildRuntimeExecutionRequest,
  createRuntimeExecutionIdsFromSeed,
  createRuntimeTurnSeed,
  type LocalRuntimeExecutionInput,
} from '@wegent/chat-core/local-runtime-execution'
import type {
  LocalDecisionRouterLaunch,
  LocalProjectSpaceApi,
  WorkbenchServices,
} from '@/features/workbench/workbenchServices'
import {
  harnessLaunchThroughMessagesProxy,
  type HarnessProxyRegistration,
  type LocalHarnessModelOption,
} from '@/features/local-harness/localHarnessModels'
import {
  buildHarnessModelContext,
  buildHarnessUserContext,
  type HarnessContextRegistration,
} from '@/features/harness-apps/harnessContext'
import { DshExecutorTransportError, reconnectDshExecutorEvents } from '@/api/dsh/executorTransport'
import { createExecutorClientFromApis } from '@/api/executorAccess'
import { getAppPreferences } from '@/desktop/appPreferences'
import type { RuntimeWorkListRequestOptions } from '@/api/runtimeWork'
import { buildProjectPluginCatalog } from '@/features/plugins/projectPluginCatalog'
import { normalizeRuntimeWorkspacePath } from '@/lib/runtime-project'
import { parseRuntimeRemoteProjectStateId } from '@/lib/runtime-project-identity'
import i18n from '@/i18n'
import type {
  ArchivedConversationsListRequest,
  ArchivedConversationsListResponse,
  DeleteDeviceWorkspaceRequest,
  DeleteDeviceWorkspaceResponse,
  DeviceCommandResponse,
  DeviceWorkspacePrepareRequest,
  DeviceWorkspacePrepareResponse,
  RuntimeTaskSummary,
  ModelSelectionConfig,
  ModelType,
  RuntimeArchiveProjectConversationsRequest,
  RuntimeArchivedConversationBulkRequest,
  RuntimeArchivedConversationBulkResponse,
  RuntimeDeviceWorkspace,
  RuntimeRollbackRequest,
  RuntimeCompactRequest,
  RuntimeFileChangesRevertRequest,
  RuntimeFileChangesRevertResponse,
  RuntimeGuidanceRequest,
  RuntimeGuidanceResponse,
  RuntimeInterruptAndSendRequest,
  RuntimeModelPrepareRequest,
  RuntimeLocalProjectUpsertRequest,
  RuntimeLocalProjectUpsertResponse,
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
  RuntimeHandoffSegmentsResponse,
  RuntimeGoalStatus,
  RuntimeTaskAddress,
  RuntimeTaskArchiveResponse,
  RuntimeTaskCancelResponse,
  RuntimeTaskCancelRequest,
  RuntimeTaskCreateRequest,
  RuntimeTaskCreateResponse,
  RuntimeTaskForkRequest,
  RuntimeTaskForkResponse,
  RuntimeTaskQueueReorderRequest,
  RuntimeTaskQueueReorderResponse,
  RuntimeTaskRenameRequest,
  RuntimeSettings,
  RuntimeSendRequest,
  RuntimeSendResponse,
  RuntimeTranscriptRequest,
  RuntimeTranscriptResponse,
  RuntimeTranscriptSearchRequest,
  RuntimeTranscriptSearchResponse,
  RuntimeWorkspaceOpenRequest,
  RuntimeWorkspaceOpenResponse,
  RuntimeWorkspaceRemoveRequest,
  RuntimeWorkspaceRenameRequest,
  RuntimeWorkListResponse,
  RuntimeProjectAppearanceRequest,
  RuntimeProjectActivateRequest,
  RuntimeProjectPinRequest,
  RuntimeProjectReorderRequest,
  RuntimeRemoteProjectsSyncRequest,
  RuntimeProjectTaskReorderRequest,
  RuntimeSidebarMutationResponse,
  RuntimeTaskPinRequest,
  RuntimeWorkSearchRequest,
  RuntimeWorkSearchResponse,
  RuntimeWorkspaceSearchRequest,
  RuntimeWorkspaceSearchResponse,
  RuntimeWorktreeDeleteRequest,
  RuntimeWorktreeCapabilitiesRequest,
  RuntimeWorktreeCapabilitiesResponse,
  RuntimeWorktreeListResponse,
  RuntimeWorktreeMutationResponse,
  RuntimeWorktreePreflightRequest,
  RuntimeWorktreePreflightResponse,
  RuntimeWorktreePrepareRequest,
  RuntimeWorktreeSettings,
  RuntimeWorktreeSettingsPatch,
  UnifiedModel,
  User,
} from '@/types/api'
import type { DeviceInfo } from '@/types/devices'
import {
  DEFAULT_WORK_ITEM_PROJECT_ID,
  type CloudLoopItem,
  type CloudProject,
} from '@/api/deliveries'
import type {
  Automation,
  AutomationListResponse,
  AutomationMutation,
  AutomationRun,
  AutomationRunListResponse,
  AutomationSource,
} from '@/types/automation'
import type { WorkspaceTextFileResponse, WorkspaceTreeResponse } from '@/types/workspace-files'
import type { DshExecutorRequestOptions } from '@/api/dsh/executorTransport'
import {
  getLocalExecutorStatus,
  ensureLocalExecutorAvailable,
  ensureLocalExecutorStarted,
  requestLocalExecutor,
  subscribeLocalExecutorEvents,
  type LocalExecutorEvent,
  type LocalExecutorStatus,
} from '@/desktop/localExecutor'
import {
  assertLocalRuntimeSidebarIdentity,
  localRuntimeSidebarIdentity,
  isInvalidLocalRuntimeIdentityError,
  qualifyLocalRuntimeSource,
  qualifyLocalRuntimeWork,
  type LocalRuntimeSidebarOptions,
  type LocalRuntimeSidebarIdentity,
} from '@/lib/local-runtime-sidebar-identity'
import {
  listLocalWorkspaceEntries,
  readLocalWorkspaceFileChunk,
  readLocalWorkspaceTextFile,
} from '@/desktop/localWorkspaceFiles'
import { WEWORK_MIN_EXECUTOR_VERSION } from '@/lib/device-capabilities'
import { LOCAL_EXECUTOR_PLACEHOLDER } from '@/lib/workbench-device'
import { normalizeModelOptionAliases } from '@/lib/model-ui'
import {
  isClaudeCodeSupervisorSelection,
  isNativeSupervisorSelection,
  supervisorModelNeedsCodex,
  supportsSupervisorModelApi,
} from '@/lib/supervisor-model-selection'
import {
  logRuntimeTaskCreateStage,
  runtimeOriginDiagnostic,
} from '@/lib/runtime-create-diagnostics'
import {
  createModelLoadingTrace,
  logModelLoading,
  traceModelLoading,
} from '@/lib/model-loading-diagnostics'
import { buildConversationWorkspacePath } from '@/lib/runtime-conversation-workspace'
import {
  normalizeWorkspaceTextFile,
  splitAbsoluteWorkspaceFilePath,
} from '@/lib/workspace-file-contract'
import {
  findHarnessLaunchPolicy,
  findRuntimeProvider,
  getDefaultRuntimeProvider,
  getRuntimeProviderForToolId,
  getRuntimeProviderShellType,
  listRuntimeProviders,
  normalizeRuntimeProviderId,
  resolveRuntimeProviderExtension,
  resolveRuntimeProvider,
  supportsRuntimeCapability,
  type ManagedProviderInstance,
  type ProjectDevicePluginApi,
  type RuntimeOfficialModel as CodexOfficialModel,
  type RuntimeOfficialModelList as CodexOfficialModelList,
  type RuntimeProviderId,
} from '@/providers'
import {
  localModelConfigRequestUrl,
  findLocalModelConfigByModelName,
  localModelIdFromModelName,
  listLocalModelConfigs,
  LOCAL_MODEL_NAME_PREFIX,
  localModelName,
  markLocalModelCatalogReady,
  reconcileLocalModelCatalogRuntime,
  type LocalModelConfig,
} from '@/features/model-settings/localModelSettings'
import { localModelSupportsImageInput } from '@/features/model-settings/localModelProviders'
import { resolveLocalCodexProxyUrl } from '@/desktop/systemProxy'
import {
  resolveRuntimeModelProxy,
  resolveExecutionRequestProxy,
  type RuntimeProxyResolver,
} from './runtimeModelProxy'
import {
  executionDeviceFor,
  materializeTeamRuntimeTask,
  type RuntimeTaskRouting,
  usesBackendTeamWorkspace,
} from './runtimeTaskRouting'
import { createRuntimeChatStream } from '../runtime/runtimeChatStream'
import { createLocalAttachmentApi } from './localAttachments'
import {
  createExternalIssueApi,
  createLocalDeliveryApi,
  createLocalLoopItemExecutionApi,
  localCommentContext,
  createLocalProjectChatAgentApi,
  type LocalProjectChatAgent,
} from './localDelivery'
import { createLocalProjectChatClient } from './localProjectChatClient'
import { createLocalAITableApi } from '@/api/aitable'
import { createDwsApi } from '@/api/dws'
import { isDefaultLocalAgent } from '@/features/collaboration/defaultLocalAgent'
import { getLocalUser, LOCAL_USER, saveLocalUserPreferences } from './localSession'
import type { KeybindingOverride } from '@/lib/keybindings'
import type { LocalHarnessId } from '@/lib/local-harness'
import { selectedModelExecutionFields } from '@/features/workbench/runtimeModelSelection'
import {
  applyRuntimeModelOptionValues,
  CLOUD_MODEL_NAMESPACE_OPTION,
  CLOUD_MODEL_RESOURCE_USER_ID_OPTION,
  DEFAULT_CODEX_CATALOG_MODEL_ID,
  isCloudModelType,
  resolveLocalRuntimeModelConfig,
  runtimeReasoningConfig as runtimeReasoning,
  type CloudModelGateway,
} from '@wegent/chat-core/local-runtime-model'

const LOCAL_DEVICE_ID = 'local-device'

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

function isRuntimeDebugEnabled(): boolean {
  return globalThis.localStorage?.getItem('wework:debug-runtime') === '1'
}

const OPENAI_RESPONSES_PROTOCOL = 'openai-responses'
const WORKSPACE_TEXT_FILE_MAX_OUTPUT_BYTES = 1024 * 1024 * 2

function localModelConfigToUnifiedModel(config: LocalModelConfig): UnifiedModel {
  const group = config.group?.trim()
  const family = group
    ? `model-interface:${encodeURIComponent(group.toLowerCase())}`
    : 'model-interface'
  const reasoningEfforts = localModelReasoningEfforts(config)
  const defaultReasoningEffort = localModelDefaultReasoningEffort(config)
  const contextWindow = config.contextWindow ?? config.catalogEntry?.context_window
  return {
    name: localModelName(config),
    type: 'runtime',
    displayName: config.displayName,
    provider: 'local',
    modelId: config.modelId,
    config: {
      protocol: OPENAI_RESPONSES_PROTOCOL,
      apiFormat: config.apiFormat,
      upstreamApiFormat: config.apiFormat,
      interfaceProtocols: config.interfaceProtocols,
      codex_catalog_model_id: config.codexCatalogModelId || DEFAULT_CODEX_CATALOG_MODEL_ID,
      ...(contextWindow ? { model_context_window: contextWindow } : {}),
      ...(config.maxOutputTokens ? { max_output_tokens: config.maxOutputTokens } : {}),
      ui: {
        family,
        ...(group ? { familyLabel: group } : {}),
        modelLabel: config.displayName,
        reasoningEfforts,
        ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
        controls: ['speed'],
        sortOrder: 20,
      },
      weworkModelKind: 'model-interface',
    },
    runtime: {
      family: 'openai.openai-responses',
      provider: 'local',
    },
    isActive: config.enabled,
  }
}

function localModelReasoningEfforts(config: LocalModelConfig): string[] {
  const catalog =
    config.catalogEntry ??
    resolveRuntimeProviderExtension('officialModels').resolveBuiltinCatalogModel(
      config.codexCatalogModelId
    )
  const values = catalog?.supported_reasoning_levels
  if (!Array.isArray(values)) return []
  return values.flatMap(value => {
    if (typeof value === 'string') return [value]
    if (!value || typeof value !== 'object') return []
    const effort = (value as Record<string, unknown>).effort
    return typeof effort === 'string' ? [effort] : []
  })
}

function localModelDefaultReasoningEffort(config: LocalModelConfig): string | null {
  const catalog =
    config.catalogEntry ??
    resolveRuntimeProviderExtension('officialModels').resolveBuiltinCatalogModel(
      config.codexCatalogModelId
    )
  const value = catalog?.default_reasoning_level
  return typeof value === 'string' ? value : null
}

function localRuntimeModels(
  codexOfficialModels: CodexOfficialModel[] = [],
  codexOfficialError: string | null = null,
  codexAuthConfigured = false
): UnifiedModel[] {
  return [
    ...codexRuntimeModels(codexOfficialModels, codexOfficialError, codexAuthConfigured),
    ...listLocalModelConfigs()
      .filter(config => config.enabled)
      .map(localModelConfigToUnifiedModel),
  ]
}

type LocalExecutorRequest = <T>(
  method: string,
  params?: Record<string, unknown>,
  deviceId?: string,
  options?: DshExecutorRequestOptions
) => Promise<T>
type LocalExecutorSubscribe = (handler: (event: LocalExecutorEvent) => void) => Promise<() => void>

interface LocalAppServicesDeps extends RuntimeTaskRouting {
  connectionDependencyPlugins?: ConnectionDependencyPluginApi
  listCloudModels?: () => Promise<UnifiedModel[]>
  /** Resolve one saved cloud model even when it is hidden from the catalog. */
  resolveCloudModel?: (modelName: string, modelType?: string) => Promise<UnifiedModel>
  listCloudInstalledPlugins?: (deviceId: string) => Promise<InstalledPlugin[]>
  available?: () => Promise<LocalExecutorStatus>
  ensure?: () => Promise<LocalExecutorStatus>
  request?: LocalExecutorRequest
  subscribe?: LocalExecutorSubscribe
  cloudModelGateway?: CloudModelGateway
  user?: User
  readWorkspaceTextFile?: typeof readLocalWorkspaceTextFile
  readWorkspaceFileChunk?: typeof readLocalWorkspaceFileChunk
  listWorkspaceEntries?: typeof listLocalWorkspaceEntries
}

interface CatalogReconciliationTracker {
  attemptedAt: number
  inFlight: Promise<void> | null
  key: string
}

let catalogReconciliationTracker: CatalogReconciliationTracker = {
  attemptedAt: 0,
  inFlight: null,
  key: '',
}
let runtimeChatStreams = new WeakMap<
  LocalExecutorSubscribe,
  WeakMap<LocalExecutorRequest, ReturnType<typeof createRuntimeChatStream>>
>()

export function resetLocalRuntimeChatStreamsForTests(): void {
  runtimeChatStreams = new WeakMap()
  catalogReconciliationTracker = {
    attemptedAt: 0,
    inFlight: null,
    key: '',
  }
}

function getRuntimeChatStream(
  subscribe: LocalExecutorSubscribe,
  request: LocalExecutorRequest
): ReturnType<typeof createRuntimeChatStream> {
  let streamsByRequest = runtimeChatStreams.get(subscribe)
  if (!streamsByRequest) {
    streamsByRequest = new WeakMap()
    runtimeChatStreams.set(subscribe, streamsByRequest)
  }
  const existing = streamsByRequest.get(request)
  if (existing) return existing

  const stream = createRuntimeChatStream({ subscribe, request })
  streamsByRequest.set(request, stream)
  return stream
}
const CATALOG_IDLE_RESTART_RETRY_DELAY_MS = 100
const CATALOG_IDLE_RESTART_MAX_ATTEMPTS = 20

async function reconcilePendingLocalModelCatalog(
  request: LocalExecutorRequest,
  runtimeInstanceId?: string
): Promise<void> {
  const tracker = catalogReconciliationTracker
  if (tracker.inFlight) {
    try {
      await tracker.inFlight
    } catch {
      return
    }
    return reconcilePendingLocalModelCatalog(request, runtimeInstanceId)
  }

  const catalogModels = listLocalModelConfigs().filter(model => model.catalogEntry)
  const pendingCatalogModels = catalogModels.filter(
    model => !model.catalogReady && model.catalogEntry
  )
  const reconciliationKey = pendingCatalogModels
    .map(model => `${runtimeInstanceId ?? ''}:${model.id}:${model.updatedAt}`)
    .sort()
    .join('|')
  const now = Date.now()
  const shouldReconcile =
    reconciliationKey && (reconciliationKey !== tracker.key || now - tracker.attemptedAt >= 30_000)
  if (!shouldReconcile) return

  tracker.key = reconciliationKey
  tracker.attemptedAt = now
  const reconciliation = (async () => {
    const lifecycle = resolveRuntimeProviderExtension('lifecycle')
    const result = await lifecycle.writeCustomModelCatalog(request, {
      checkLoaded: true,
      models: catalogModels.flatMap(model => (model.catalogEntry ? [model.catalogEntry] : [])),
    })
    if (result?.alreadyLoaded) {
      markLocalModelCatalogReady(pendingCatalogModels)
      return
    }
    let restart = await lifecycle.restartRuntime(request, { ifIdle: true })
    if (restart.restarted) {
      markLocalModelCatalogReady(pendingCatalogModels)
      return
    }

    for (let attempt = 0; attempt < CATALOG_IDLE_RESTART_MAX_ATTEMPTS; attempt += 1) {
      const models = await lifecycle.listLoadedModels(request, { includeHidden: true })
      const loadedModelIds = new Set(
        (models.data ?? []).flatMap(model => (typeof model.id === 'string' ? [model.id] : []))
      )
      const loadedPendingModels = pendingCatalogModels.filter(model => {
        const catalogModelId =
          model.codexCatalogModelId ??
          (typeof model.catalogEntry?.slug === 'string' ? model.catalogEntry.slug : null)
        return Boolean(catalogModelId && loadedModelIds.has(catalogModelId))
      })
      if (loadedPendingModels.length > 0) {
        markLocalModelCatalogReady(loadedPendingModels)
      }
      if (
        loadedPendingModels.length === pendingCatalogModels.length ||
        (restart.activeTaskCount ?? 0) > 0 ||
        (restart.pendingRequestCount ?? 0) <= 0
      ) {
        return
      }

      await new Promise(resolve => setTimeout(resolve, CATALOG_IDLE_RESTART_RETRY_DELAY_MS))
      restart = await lifecycle.restartRuntime(request, { ifIdle: true })
      if (restart.restarted) {
        markLocalModelCatalogReady(pendingCatalogModels)
        return
      }
    }
  })()
  tracker.inFlight = reconciliation
  try {
    await reconciliation
    // Busy native work defers activation; only failures need the retry backoff.
    // Recheck on the next owner request, including catalogs loaded by another restart.
    tracker.key = ''
  } catch (error) {
    // A transport interruption must not suppress synchronization after recovery.
    if (error instanceof DshExecutorTransportError && error.retryable) tracker.key = ''
    console.error('Local model catalog reconciliation failed', error)
  } finally {
    if (tracker.inFlight === reconciliation) tracker.inFlight = null
  }
}

interface RuntimeWorkIpcOptions extends RuntimeTaskRouting {
  localIssueUserIds?: readonly number[]
  getLocalRuntimeSidebarIdentity?: WorkbenchServices['getLocalRuntimeSidebarIdentity']
  resolveDeviceId?: (data?: Record<string, unknown>) => Promise<string>
  normalizeDeviceRecord?: <T extends Record<string, unknown>>(data: T, deviceId: string) => T
  adaptListResponse?: (
    response: unknown,
    deviceId: string,
    options?: RuntimeWorkListRequestOptions,
    localSidebarIdentity?: LocalRuntimeSidebarIdentity
  ) => RuntimeWorkListResponse
  cloudModelGateway?: CloudModelGateway
  resolveProxy?: RuntimeProxyResolver
  user?: User
  transportLabel?: 'Local' | 'Cloud'
  syncConfiguredModelCatalog?: boolean
  prepareLocalModelCatalog?: () => Promise<void>
  requestModelCatalogSync?: (request: {
    deviceId: string
    deviceName: string
    modelName: string
    sync: () => Promise<void>
  }) => Promise<boolean>
  resolveDeviceName?: (deviceId: string) => string | undefined
}

interface AutomationIpcOptions extends RuntimeWorkIpcOptions {
  prepareRuntimeModel: (data: RuntimeModelPrepareRequest) => Promise<boolean>
  resolveRunDeviceId?: () => Promise<string>
  currentDeviceId?: () => string
}

function runtimeExecutionUser(
  options: RuntimeWorkIpcOptions,
  transportLabel: 'Local' | 'Cloud'
): User {
  if (options.user) return options.user
  if (transportLabel === 'Cloud') {
    throw new Error('Cloud runtime user identity is required')
  }
  return LOCAL_USER
}

function cloudConnectionRequired(name: string): never {
  throw new Error(`${name} requires cloud connection`)
}

/** Executor reply for `runtime.decision_proxy.register`. */
interface DecisionProxyRegistration {
  token?: unknown
  baseUrl?: unknown
  protocolVersion?: unknown
}

const DECISION_ROUTER_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const DECISION_ROUTER_PROTOCOL_VERSION = 1

/**
 * Validates the Executor's decision route reply.
 *
 * The base URL is the only address the Smart App ever learns about it, so it
 * must stay on loopback and carry no credentials, query, or fragment.
 */
function normalizeDecisionRouterLaunch(
  registration: DecisionProxyRegistration
): LocalDecisionRouterLaunch {
  const token = typeof registration?.token === 'string' ? registration.token.trim() : ''
  if (!token) {
    throw new Error('Wework decision router did not return a route token')
  }
  if (registration?.protocolVersion !== DECISION_ROUTER_PROTOCOL_VERSION) {
    throw new Error('Wework decision router protocol version is not supported')
  }
  const rawBaseUrl = typeof registration?.baseUrl === 'string' ? registration.baseUrl.trim() : ''
  let baseUrl: URL
  try {
    baseUrl = new URL(rawBaseUrl)
  } catch {
    throw new Error('Wework decision router base URL is not a valid URL')
  }
  if (
    baseUrl.protocol !== 'http:' ||
    !DECISION_ROUTER_LOOPBACK_HOSTS.has(baseUrl.hostname) ||
    Boolean(baseUrl.username) ||
    Boolean(baseUrl.password) ||
    Boolean(baseUrl.search) ||
    Boolean(baseUrl.hash)
  ) {
    throw new Error('Wework decision router base URL must be a loopback address')
  }
  return {
    token,
    baseUrl: rawBaseUrl,
    protocolVersion: DECISION_ROUTER_PROTOCOL_VERSION,
  }
}

function modelCatalogSyncCancelled(): Error {
  return new Error(i18n.t('workbench.cloud_model_catalog_sync_cancelled'))
}

function localDeviceFromStatus(status: LocalExecutorStatus): DeviceInfo {
  const online = status.running && status.ready !== false && !status.error
  const deviceId = localDeviceIdFromStatus(status)
  const identityUnresolved =
    !status.deviceId?.trim() || (deviceId === LOCAL_DEVICE_ID && !status.runtimeInstanceId?.trim())
  const device = {
    id: 0,
    device_id: deviceId,
    ...(identityUnresolved ? { local_identity_unresolved: true } : {}),
    name: status.deviceName || LOCAL_EXECUTOR_PLACEHOLDER,
    status: online ? ('online' as const) : ('offline' as const),
    is_default: true,
    device_type: 'local' as const,
    runtime_instance_id: status.runtimeInstanceId ?? null,
    capabilities: ['runtime-work', 'device-commands'],
    ...(status.runtimeFeatures ? { runtime_features: status.runtimeFeatures } : {}),
    slot_used: 0,
    slot_max: 5,
    executor_version:
      (status as LocalExecutorStatus & { version?: string }).version ?? WEWORK_MIN_EXECUTOR_VERSION,
    latest_version: null,
    update_available: false,
    error: status.error ?? null,
    bind_shell: 'claudecode' as const,
    runtime_transfer_host: null,
  }
  return online && status.deviceId?.trim() && status.runtimeInstanceId?.trim()
    ? qualifyLocalRuntimeSource(device, localRuntimeSidebarIdentity(status))
    : device
}

function localDeviceIdFromStatus(status: LocalExecutorStatus | null | undefined): string {
  return status?.deviceId?.trim() || LOCAL_DEVICE_ID
}

function localExecutorErrorStatus(error: unknown): LocalExecutorStatus {
  return {
    running: false,
    ready: false,
    deviceId: LOCAL_DEVICE_ID,
    error:
      error instanceof Error ? error.message : String(error || 'Local executor is unavailable'),
  }
}

function commandText(response: DeviceCommandResponse): string {
  const output = Array.isArray(response.stdout)
    ? response.stdout.join('\n')
    : typeof response.stdout === 'string'
      ? response.stdout
      : JSON.stringify(response.stdout ?? '')
  return output.trim()
}

function commandStringList(response: DeviceCommandResponse): string[] {
  return Array.isArray(response.stdout)
    ? response.stdout.filter((item): item is string => typeof item === 'string')
    : []
}

function assertCommandSuccess(response: DeviceCommandResponse, fallback: string): void {
  if (!response.success) {
    throw new Error(response.error || response.stderr || fallback)
  }
}

function stableLocalId(value: string): number {
  let hash = 0
  for (const char of value) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  }
  return (hash % 1_000_000_000) + 1
}

function recordValue(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function idValue(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function timestampValue(value: unknown): string | number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  return stringValue(value)
}

function modelTypeValue(value: unknown): ModelType | null {
  const modelType = stringValue(value)
  return modelType === 'public' ||
    modelType === 'user' ||
    modelType === 'group' ||
    modelType === 'runtime'
    ? modelType
    : null
}

function modelSelectionValue(value: unknown): ModelSelectionConfig | null {
  if (value == null) return null
  const selection = recordValue(value)
  const modelName = stringValue(selection.modelName) ?? stringValue(selection.model_name)
  if (!modelName) return null
  const modelType = modelTypeValue(selection.modelType) ?? modelTypeValue(selection.model_type)
  const options = recordValue(selection.options)
  return {
    modelName,
    modelType: modelType || null,
    options: Object.fromEntries(
      Object.entries(options)
        .map(([key, optionValue]) => [key, stringValue(optionValue)])
        .filter((entry): entry is [string, string] => Boolean(entry[1]))
    ),
  }
}

function runtimeAddressDebug(value: Record<string, unknown>): Record<string, unknown> {
  const address = recordValue(value.address)
  return {
    deviceId: stringValue(value.deviceId) ?? stringValue(address.deviceId),
    taskId: idValue(value.taskId) ?? idValue(address.taskId),
    workspacePath: stringValue(value.workspacePath) ?? stringValue(address.workspacePath),
  }
}

function runtimeHandleDebug(value: Record<string, unknown>): Record<string, unknown> {
  const handle = recordValue(value.runtimeHandle ?? value.runtime_handle)
  return {
    present: Object.keys(handle).length > 0,
    keys: Object.keys(handle).sort(),
    hasSessionId: Boolean(
      stringValue(handle.sessionId) ??
      stringValue(handle.session_id) ??
      stringValue(handle.threadId) ??
      stringValue(handle.thread_id) ??
      stringValue(handle.conversationId) ??
      stringValue(handle.conversation_id)
    ),
  }
}

function runtimeTranscriptSummary(response: unknown): Record<string, unknown> {
  const responseRecord = recordValue(response)
  const messages = responseRecord.messages
  return {
    messageCount: Array.isArray(messages) ? messages.length : null,
    threadId: stringValue(responseRecord.threadId),
    running: typeof responseRecord.running === 'boolean' ? responseRecord.running : null,
    turns: Array.isArray(responseRecord.turns)
      ? responseRecord.turns.map(value => {
          const turn = recordValue(value)
          return {
            id: stringValue(turn.id),
            status: stringValue(turn.status),
            clientUserMessageId: stringValue(turn.clientUserMessageId),
            items: Array.isArray(turn.items)
              ? turn.items.map(value => {
                  const item = recordValue(value)
                  return {
                    id: stringValue(item.id),
                    type: stringValue(item.type),
                    blockType: stringValue(recordValue(item.block).type),
                  }
                })
              : null,
          }
        })
      : null,
  }
}

function workspaceLabel(workspacePath: string, label: unknown): string {
  const explicitLabel = stringValue(label)
  if (explicitLabel) return explicitLabel
  return workspacePath.split('/').filter(Boolean).at(-1) || workspacePath
}

function archiveWorkspacePathFromKey(runtimeProjectKey?: string | null): string | null {
  const key = runtimeProjectKey?.trim()
  if (!key) return null
  if (key.startsWith('local:')) return key.slice('local:'.length).trim() || null
  if (key.startsWith('/') || key.startsWith('~') || /^[A-Za-z]:[\\/]/.test(key)) return key
  return null
}

function normalizeLocalArchiveProjectRequest(
  data: RuntimeArchiveProjectConversationsRequest
): RuntimeArchiveProjectConversationsRequest & { workspacePath?: string } {
  const workspacePath = archiveWorkspacePathFromKey(data.runtimeProjectKey)
  return workspacePath ? { ...data, workspacePath } : data
}

function normalizeRuntimeTaskSummary(
  task: unknown,
  fallbackWorkspacePath: string
): RuntimeTaskSummary | null {
  const taskRecord = recordValue(task)
  const taskId = idValue(taskRecord.taskId) ?? idValue(taskRecord.task_id)
  if (!taskId) return null

  const workspacePath =
    stringValue(taskRecord.workspacePath) ??
    stringValue(taskRecord.workspace_path) ??
    stringValue(taskRecord.projectWorkspacePath) ??
    stringValue(taskRecord.project_workspace_path) ??
    stringValue(taskRecord.cwd) ??
    stringValue(taskRecord.path) ??
    fallbackWorkspacePath
  const workspaceKind =
    stringValue(taskRecord.workspaceKind) ?? stringValue(taskRecord.workspace_kind)
  const worktreeId = stringValue(taskRecord.worktreeId) ?? stringValue(taskRecord.worktree_id)
  const createdAt = timestampValue(taskRecord.createdAt) ?? timestampValue(taskRecord.created_at)
  const updatedAt = timestampValue(taskRecord.updatedAt) ?? timestampValue(taskRecord.updated_at)
  const recencyAt = timestampValue(taskRecord.recencyAt) ?? timestampValue(taskRecord.recency_at)
  const gitInfo = taskRecord.gitInfo ?? taskRecord.git_info
  const handle = taskRecord.runtimeHandle ?? taskRecord.runtime_handle
  const runtimeHandle = handle == null ? null : recordValue(handle)
  const modelSelection =
    modelSelectionValue(taskRecord.modelSelection ?? taskRecord.model_selection) ??
    modelSelectionValue(runtimeHandle?.modelSelection ?? runtimeHandle?.model_selection)
  const rawGoalStatus = Object.hasOwn(taskRecord, 'goalStatus')
    ? taskRecord.goalStatus
    : taskRecord.goal_status
  const goalStatus = rawGoalStatus === null ? null : runtimeGoalStatusValue(rawGoalStatus)
  const goalExecutionStatus = runtimeGoalExecutionStatusValue(
    taskRecord.goalExecutionStatus ?? taskRecord.goal_execution_status
  )
  const rawInteractionStatus = Object.hasOwn(taskRecord, 'interactionStatus')
    ? taskRecord.interactionStatus
    : taskRecord.interaction_status
  const interactionStatus =
    rawInteractionStatus === null
      ? null
      : rawInteractionStatus === 'waitingForUserInput' ||
          rawInteractionStatus === 'awaitingUserReply'
        ? rawInteractionStatus
        : undefined
  const threadStatus = stringValue(taskRecord.threadStatus ?? taskRecord.thread_status)
  const turnStatus = stringValue(taskRecord.turnStatus ?? taskRecord.turn_status)
  const rawProjectPluginIds = taskRecord.projectPluginIds ?? taskRecord.project_plugin_ids
  const projectPluginIds = Array.isArray(rawProjectPluginIds)
    ? rawProjectPluginIds
        .filter((value: unknown): value is string => typeof value === 'string')
        .map((value: string) => value.trim())
        .filter(Boolean)
    : []

  // Keep wire fields on one copy. A missing status and an explicit clear are distinct.
  const normalized = {
    ...taskRecord,
    taskId,
    threadId: stringValue(taskRecord.threadId) ?? stringValue(taskRecord.thread_id) ?? undefined,
    workspacePath,
    title: stringValue(taskRecord.title) ?? taskId,
    runtime: stringValue(taskRecord.runtime) ?? getDefaultRuntimeProvider().id,
  } as RuntimeTaskSummary
  if (workspaceKind) normalized.workspaceKind = workspaceKind
  if (worktreeId) normalized.worktreeId = worktreeId
  if (createdAt) normalized.createdAt = createdAt
  if (updatedAt) normalized.updatedAt = updatedAt
  if (recencyAt) normalized.recencyAt = recencyAt
  if (gitInfo !== undefined) normalized.gitInfo = gitInfo as RuntimeTaskSummary['gitInfo']
  if (
    runtimeHandle &&
    normalized.runtimeHandle !== runtimeHandle &&
    Object.keys(runtimeHandle).length > 0
  ) {
    normalized.runtimeHandle = runtimeHandle
  }
  if (modelSelection) normalized.modelSelection = modelSelection
  if (goalStatus !== undefined) normalized.goalStatus = goalStatus
  if (goalExecutionStatus) normalized.goalExecutionStatus = goalExecutionStatus
  if (interactionStatus !== undefined) normalized.interactionStatus = interactionStatus
  if (threadStatus) normalized.threadStatus = threadStatus
  if (turnStatus) normalized.turnStatus = turnStatus as RuntimeTaskSummary['turnStatus']
  if (projectPluginIds.length > 0) normalized.projectPluginIds = projectPluginIds
  return normalized
}

function runtimeGoalStatusValue(value: unknown): RuntimeGoalStatus | undefined {
  return value === 'active' ||
    value === 'paused' ||
    value === 'blocked' ||
    value === 'complete' ||
    value === 'usageLimited' ||
    value === 'budgetLimited'
    ? value
    : undefined
}

function runtimeGoalExecutionStatusValue(
  value: unknown
): RuntimeTaskSummary['goalExecutionStatus'] | undefined {
  return value === 'running' || value === 'recovering' || value === 'needsAttention'
    ? value
    : undefined
}

function normalizeRuntimeTaskSummaries(
  tasks: unknown,
  fallbackWorkspacePath: string
): RuntimeTaskSummary[] {
  if (!Array.isArray(tasks)) return []
  const normalizedTasks: RuntimeTaskSummary[] = []
  for (const task of tasks) {
    const normalized = normalizeRuntimeTaskSummary(task, fallbackWorkspacePath)
    if (normalized) normalizedTasks.push(normalized)
  }
  if (tasks.length > 0 && normalizedTasks.length === 0) {
    console.warn('[Wework] Dropped runtime tasks without taskId', {
      workspacePath: fallbackWorkspacePath,
      count: tasks.length,
      firstTaskKeys: Object.keys(recordValue(tasks[0])).sort(),
    })
  }
  return normalizedTasks
}

function createRuntimeExecutionIds(data: RuntimeTaskCreateRequest): [string, string] {
  const seed = data.taskId || `${data.runtime}:${data.workspacePath ?? ''}:${data.message}`
  return createRuntimeExecutionIdsFromSeed(seed)
}

function runtimeTaskTitle(data: RuntimeTaskCreateRequest): string {
  const title = data.title?.trim()
  if (title) return title
  const firstLine = data.message.trim().split(/\r?\n/)[0] ?? ''
  return firstLine.slice(0, 80) || 'Untitled runtime task'
}

function runtimeWorkspacePath(data: RuntimeTaskCreateRequest): string | null {
  const explicitPath = stringValue(data.workspacePath)
  if (explicitPath) return explicitPath
  const execution = recordValue(data.execution)
  const workspace = recordValue(execution.workspace)
  const executionPath = stringValue(workspace.path)
  if (executionPath || data.workspaceSourceTask) return executionPath
  // A device project can retain its original path as its key after a root change.
  return data.runtimeProjectKey ? stringValue(data.runtimeWorkspaceRoots?.[0]) : null
}

type LocalRuntimeWorkspaceSource = 'local_path' | 'git_worktree'

function runtimeWorkspaceSource(data: RuntimeTaskCreateRequest): LocalRuntimeWorkspaceSource {
  const execution = recordValue(data.execution)
  const workspace = recordValue(execution.workspace)
  return stringValue(workspace.source) === 'git_worktree' ? 'git_worktree' : 'local_path'
}

function runtimeWorkspaceBranch(data: RuntimeTaskCreateRequest): string | null {
  const execution = recordValue(data.execution)
  const workspace = recordValue(execution.workspace)
  return stringValue(workspace.branch)
}

function requiredRuntimeWorkspacePath(data: RuntimeTaskCreateRequest): string {
  const workspacePath = runtimeWorkspacePath(data)
  if (!workspacePath) {
    throw new Error('workspacePath is required')
  }
  return workspacePath
}

function runtimeCollaborationMode(modelOptions?: Record<string, string>): string | null {
  return modelOptions?.collaborationMode || modelOptions?.collaboration_mode || null
}

function localVisionSidecarConfig(
  config: LocalModelConfig,
  modelsById?: ReadonlyMap<string, LocalModelConfig>
): Record<string, unknown> | null {
  if (!config.visionModelConfigId) return null
  const visionModel = modelsById
    ? modelsById.get(config.visionModelConfigId)
    : listLocalModelConfigs().find(candidate => candidate.id === config.visionModelConfigId)
  if (!visionModel?.enabled) {
    throw new Error('Vision proxy model is missing or disabled')
  }
  if (!localModelSupportsImageInput(visionModel)) {
    throw new Error('Vision proxy model does not declare image input support')
  }
  return {
    enabled: true,
    request_url: localModelConfigRequestUrl(visionModel),
    api_format: visionModel.apiFormat,
    api_key: visionModel.apiKey || 'dummy',
    model_id: visionModel.modelId,
    max_descriptions_per_turn: 8,
    timeout_ms: 45_000,
  }
}

/**
 * Execution fields for the assigned model.
 *
 * A saved cloud reference can be absent from the discovery catalog after an
 * admin hides it, but the persisted identity still carries the namespace and
 * owner the local cloud gateway needs. Fall back to that saved identity so the
 * runtime task keeps the model instead of failing identity validation.
 */
export function assignmentCloudExecutionFields(
  cloudModel: UnifiedModel | null | undefined,
  model: RunnerModelIdentity | null | undefined
): Pick<RuntimeSendRequest, 'modelId' | 'modelType' | 'modelOptions'> | null {
  if (cloudModel) return selectedModelExecutionFields(cloudModel, {})
  const reference = model?.source === 'cloud' ? model.cloud_model : null
  if (!reference) return null
  return {
    modelId: reference.name,
    modelType: reference.type,
    modelOptions: {
      [CLOUD_MODEL_NAMESPACE_OPTION]: reference.namespace,
      [CLOUD_MODEL_RESOURCE_USER_ID_OPTION]: String(reference.resource_user_id),
    },
  }
}

/** Whether a resolved model still carries the saved cloud reference identity. */
function matchesCloudReference(
  model: UnifiedModel,
  reference: NonNullable<RunnerModelIdentity['cloud_model']>
): boolean {
  return (
    model.name === reference.name &&
    model.type === reference.type &&
    (model.namespace ?? 'default') === reference.namespace &&
    model.resourceUserId === reference.resource_user_id
  )
}

/**
 * Resolve a saved cloud model that the discovery catalog no longer lists.
 *
 * The lookup is by name and type only, so the returned row can be a same-named
 * model from another group. Only a row matching the saved identity provides
 * trustworthy execution fields; an unresolved or mismatched lookup must not
 * fall back to default protocol values.
 */
export async function resolveAssignmentCloudModel(
  cloudModel: UnifiedModel | null | undefined,
  reference: RunnerModelIdentity['cloud_model'] | null | undefined,
  resolve?: (modelName: string, modelType?: string) => Promise<UnifiedModel>
): Promise<UnifiedModel | null> {
  if (cloudModel) return cloudModel
  if (!reference) return null
  const resolved = resolve ? await resolve(reference.name, reference.type).catch(() => null) : null
  if (!resolved || !matchesCloudReference(resolved, reference)) {
    throw Object.assign(
      new Error('RUNNER_MODEL_UNAVAILABLE: the saved cloud model could not be resolved'),
      {
        code: 'RUNNER_MODEL_UNAVAILABLE',
      }
    )
  }
  return resolved
}

function localRuntimeModelConfig(
  runtime: string,
  requireCodexCatalog: boolean,
  modelName?: string,
  modelType?: string | null,
  modelOptions?: Record<string, string>,
  cloudModelGateway?: CloudModelGateway
): Record<string, unknown> {
  const provider = findRuntimeProvider(runtime)
  const modelConfigInput = {
    modelName,
    modelType,
    modelOptions,
    resolveLocalModelId: localModelIdFromModelName,
  }
  if (provider?.capabilities.isInstanceBound) {
    const boundConfig = provider.modelPolicy.resolveModelConfig(modelConfigInput)
    if (boundConfig) return boundConfig
    const delegatedModelName = provider.modelPolicy.resolveDelegatedModelName?.(modelConfigInput)
    if (delegatedModelName) {
      modelName = delegatedModelName
      modelConfigInput.modelName = delegatedModelName
    }
  }
  if (!modelName) {
    const emptyConfig = provider?.modelPolicy.resolveModelConfig(modelConfigInput)
    if (emptyConfig) return emptyConfig
  }
  if (modelName && modelOptions?.runnerModelProvider)
    return { model_id: modelName, model_provider: modelOptions.runnerModelProvider }
  const localModel = isCloudModelType(modelType) ? null : findLocalModelConfigByModelName(modelName)
  if (localModel) {
    if (!localModel.enabled) {
      throw new Error('Local model is disabled')
    }
    if (requireCodexCatalog && !localModel.catalogReady) {
      throw new Error('Local model requires a Codex restart')
    }
    const visionSidecar = runtime === 'text' ? null : localVisionSidecarConfig(localModel)
    return modelInterfaceRuntimeConfig(
      { ...localModel, requestUrl: localModelConfigRequestUrl(localModel) },
      visionSidecar,
      localModelDefaultReasoningEffort(localModel)
    )
  }

  if (!isCloudModelType(modelType) && modelName?.startsWith(LOCAL_MODEL_NAME_PREFIX)) {
    throw new Error('Local model is no longer configured')
  }

  for (const candidate of listRuntimeProviders()) {
    candidate.modelPolicy.validateModelSelection?.(modelConfigInput)
  }

  const providerConfig = provider?.modelPolicy.resolveModelConfig(modelConfigInput)
  if (providerConfig) return providerConfig

  return resolveLocalRuntimeModelConfig({
    runtime,
    modelName,
    modelType,
    modelOptions,
    cloudModelGateway,
  })
}

function recordString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

async function harnessProxyUpstream(
  runtime: string,
  option: LocalHarnessModelOption,
  cloudModelGateway?: CloudModelGateway
): Promise<Record<string, unknown>> {
  const execution = selectedModelExecutionFields(option.model, option.options)
  const config = localRuntimeModelConfig(
    runtime,
    false,
    execution.modelId,
    execution.modelType,
    execution.modelOptions,
    cloudModelGateway
  )
  const baseUrl = recordString(config.base_url)
  const apiFormat = recordString(config.upstream_api_format)
  const apiKey = recordString(config.api_key)
  if (!baseUrl || !apiFormat || !apiKey) {
    throw new Error('Harness model proxy configuration is incomplete')
  }
  const requestUrl =
    recordString(config.responses_url) ?? `${baseUrl.replace(/\/+$/, '')}/responses`
  const proxyUrl = await resolveLocalCodexProxyUrl(requestUrl)
  return modelHarnessUpstream({ ...config, ...(proxyUrl ? { proxy: { url: proxyUrl } } : {}) })
}

async function applyRuntimeModelOptions(
  modelConfig: Record<string, unknown>,
  modelOptions?: Record<string, string>,
  resolveProxy?: RuntimeProxyResolver
): Promise<Record<string, unknown>> {
  return applyRuntimeModelOptionValues(
    await resolveRuntimeModelProxy(modelConfig, resolveProxy),
    modelOptions
  )
}

function buildSupervisorRuntimeModelConfig(
  selection: ModelSelectionConfig,
  resolveProxy?: RuntimeProxyResolver
): Promise<Record<string, unknown>> {
  if (isNativeSupervisorSelection(selection)) {
    throw new Error(i18n.t('workbench.supervisor_model_unavailable'))
  }
  const isClaudeCode = isClaudeCodeSupervisorSelection(selection)
  const config = localRuntimeModelConfig(
    isClaudeCode ? 'claude_code' : 'text',
    false,
    selection.modelName,
    selection.modelType,
    selection.options
  )
  if (isClaudeCode) {
    // Never overwrite `wework_model_kind: 'model-interface'` so Electron host secret
    // materialization (`hasNativeModelReference`) still populates the real API key.
    if (config.wework_model_kind !== 'model-interface') {
      config.wework_model_kind = 'claude-code'
    }
    config.runtime = 'claude_code'
    config.runnerModelRuntime = 'claude_code'
    const rawModelId =
      typeof config.model_id === 'string' && config.model_id.trim()
        ? config.model_id.trim()
        : selection.modelName
    config.model_id = rawModelId.replace(/^claude_code:/, '')
  }
  if (
    config.wework_model_kind === 'model-interface' &&
    !supportsSupervisorModelApi(config.upstream_api_format)
  ) {
    throw new Error(i18n.t('workbench.supervisor_model_unavailable'))
  }
  return applyRuntimeModelOptions(config, selection.options, resolveProxy)
}

export async function materializeCodexTaskModelConfig(
  selection: ModelSelectionConfig | null | undefined,
  options: Pick<RuntimeWorkIpcOptions, 'cloudModelGateway' | 'resolveProxy'> = {},
  requireCodexCatalog = true
): Promise<Record<string, unknown> | undefined> {
  if (!selection?.modelName) return undefined
  return applyRuntimeModelOptions(
    localRuntimeModelConfig(
      getDefaultRuntimeProvider().id,
      requireCodexCatalog,
      selection.modelName,
      selection.modelType,
      selection.options,
      options.cloudModelGateway
    ),
    selection.options,
    options.resolveProxy
  )
}

interface LocalRuntimeWorkspace {
  workspacePath: string
  workspaceSource: LocalRuntimeWorkspaceSource
  branch: string | null
}

function executionWithWorkspace(
  data: RuntimeTaskCreateRequest,
  workspace: LocalRuntimeWorkspace
): RuntimeTaskCreateRequest['execution'] {
  if (workspace.workspaceSource !== 'git_worktree') {
    return data.execution
  }

  const execution = recordValue(data.execution)
  const executionWorkspace = recordValue(execution.workspace)
  const workspaceRequest = { ...executionWorkspace }
  if (!workspace.branch) {
    delete workspaceRequest.branch
  }
  return {
    ...execution,
    workspace: {
      ...workspaceRequest,
      source: workspace.workspaceSource,
      path: workspace.workspacePath,
      ...(workspace.branch ? { branch: workspace.branch } : {}),
    },
  } as RuntimeTaskCreateRequest['execution']
}

interface BuildLocalRuntimeExecutionRequestInput extends Omit<
  LocalRuntimeExecutionInput,
  'modelConfig' | 'reasoningConfig'
> {
  modelId?: string
  modelType?: string | null
  modelConfig?: Record<string, unknown>
  cloudModelGateway?: CloudModelGateway
  resolveProxy?: RuntimeProxyResolver
  requireLocalCodexCatalog: boolean
}

async function buildLocalRuntimeExecutionRequest(
  input: BuildLocalRuntimeExecutionRequestInput
): Promise<Record<string, unknown>> {
  // The backend resolves gateway routing for cloud/public models in the claim
  // payload; when present that config is authoritative and must not be
  // rebuilt from the catalog entry (which would fall back to the local Codex
  // account and route to chatgpt.com).
  const provider = resolveRuntimeProvider(input.runtime)
  const baseModelConfig =
    input.modelConfig ??
    localRuntimeModelConfig(
      input.runtime,
      provider.capabilities.requiresModelCatalogReady && input.requireLocalCodexCatalog,
      input.modelId,
      input.modelType,
      input.modelOptions,
      input.cloudModelGateway
    )
  const modelConfig = await applyRuntimeModelOptions(
    { ...baseModelConfig },
    input.modelOptions,
    provider.capabilities.usesProxyResolution ? input.resolveProxy : undefined
  )
  return buildRuntimeExecutionRequest({
    ...input,
    modelConfig,
    reasoningConfig: runtimeReasoning(input.modelOptions),
  })
}

type RequestWithLocalDevice = <TResponse, TRequest extends object>(
  method: string,
  data: TRequest,
  options?: DshExecutorRequestOptions
) => Promise<TResponse>

async function executeLocalDeviceCommand(
  requestWithLocalDevice: RequestWithLocalDevice,
  data: {
    deviceId?: string
    command_key: string
    path?: string
    args?: string[]
    timeout_seconds?: number
    max_output_bytes?: number
  },
  fallback: string,
  requestOptions?: DshExecutorRequestOptions
): Promise<DeviceCommandResponse> {
  const response = await requestWithLocalDevice<DeviceCommandResponse, typeof data>(
    'device.execute_command',
    { deviceId: LOCAL_DEVICE_ID, ...data },
    requestOptions
  )
  assertCommandSuccess(response, fallback)
  return response
}

function codexModelCatalogError(models: CodexOfficialModelList): string | null {
  const provider = models.providers.find(item => !item.available)
  if (!provider) return null
  return provider.error || 'Codex model list is unavailable'
}

async function prepareLocalRuntimeWorkspace(
  data: RuntimeTaskCreateRequest,
  requestWithLocalDevice: RequestWithLocalDevice
): Promise<LocalRuntimeWorkspace | null> {
  const sourceWorkspacePath = runtimeWorkspacePath(data)
  if (!sourceWorkspacePath) {
    if (data.standaloneChatWorkspace || data.runtimeProjectKey || data.workspaceSourceTask) {
      return null
    }
    throw new Error('workspacePath is required')
  }
  const requestedSource = runtimeWorkspaceSource(data)
  const branch = runtimeWorkspaceBranch(data)
  if (requestedSource !== 'git_worktree') {
    return {
      workspacePath: sourceWorkspacePath,
      workspaceSource: 'local_path',
      branch: null,
    }
  }

  const gitCheck = await executeLocalDeviceCommand(
    requestWithLocalDevice,
    {
      command_key: 'git_is_worktree',
      args: [sourceWorkspacePath],
      timeout_seconds: 15,
    },
    'Project directory is not a Git repository',
    { priority: 'foreground' }
  )
  if (commandText(gitCheck) !== 'true') {
    throw new Error('Project directory is not a Git repository')
  }

  return {
    workspacePath: sourceWorkspacePath,
    workspaceSource: 'git_worktree',
    branch,
  }
}

function normalizeRuntimeProjectKeyForDevice(
  data: RuntimeTaskCreateRequest,
  localDeviceId: string
): RuntimeTaskCreateRequest {
  const requestedProjectKey = data.runtimeProjectKey?.trim()
  if (!requestedProjectKey) return data
  const remoteProjectIdentity = parseRuntimeRemoteProjectStateId(requestedProjectKey)
  const executorProjectKey =
    remoteProjectIdentity?.hostId === localDeviceId
      ? remoteProjectIdentity.projectKey
      : requestedProjectKey
  return executorProjectKey === data.runtimeProjectKey
    ? data
    : { ...data, runtimeProjectKey: executorProjectKey }
}

async function readRuntimeTask(
  requestWithLocalDevice: RequestWithLocalDevice,
  address: RuntimeTaskAddress,
  options?: DshExecutorRequestOptions
): Promise<RuntimeTaskSummary | null> {
  // Bound project conversations must keep their project-authorized read path.
  if (address.projectSession) return null
  const response = await requestWithLocalDevice<
    {
      success: boolean
      task?: unknown
      code?: string
      error?: string
    },
    RuntimeTaskAddress
  >('runtime.tasks.get', address, options)
  if (!response.success && ['task_not_found', 'task_archived'].includes(response.code ?? ''))
    return null
  if (!response.success) throw new Error(response.error || 'Runtime task lookup failed')
  const task = normalizeRuntimeTaskSummary(response.task, address.workspacePath ?? '')
  if (!task) throw new Error('Runtime task lookup returned an invalid task')
  return task
}

async function resolveLocalRuntimeTaskWorkspace(
  data: RuntimeTaskCreateRequest,
  localDeviceId: string,
  requestWithLocalDevice: RequestWithLocalDevice,
  adaptListResponse: (response: unknown, deviceId: string) => RuntimeWorkListResponse,
  createStandaloneWorkspace = true
): Promise<RuntimeTaskCreateRequest> {
  const resolvedData = normalizeRuntimeProjectKeyForDevice(data, localDeviceId)
  if (usesBackendTeamWorkspace(resolvedData) || runtimeWorkspacePath(resolvedData))
    return resolvedData

  const source = resolvedData.workspaceSourceTask
  if (source) {
    if (source.deviceId !== localDeviceId) {
      throw new Error('Inherited workflow workspace belongs to another device')
    }
    const task = await readRuntimeTask(requestWithLocalDevice, source, { priority: 'foreground' })
    if (!task?.workspacePath || task.taskId !== source.taskId) {
      throw new Error('Inherited workflow workspace is unavailable')
    }
    return { ...resolvedData, workspacePath: task.workspacePath }
  }

  const hasWorkspaceIds = resolvedData.projectId != null || resolvedData.deviceWorkspaceId != null
  // The owner resolves a key-only project before Git worktree planning.
  if (!hasWorkspaceIds && resolvedData.runtimeProjectKey) return resolvedData
  let runtimeWork: RuntimeWorkListResponse | null = null
  if (hasWorkspaceIds) {
    const response = await requestWithLocalDevice<unknown, Record<string, never>>(
      'runtime.tasks.list',
      {},
      { priority: 'foreground' }
    )
    runtimeWork = adaptListResponse(response, localDeviceId)
  }

  const projects = runtimeWork?.projects ?? []
  const executorProjectKey = resolvedData.runtimeProjectKey
  const selectedProject = projects.find(project => {
    if (resolvedData.projectId != null && project.project.id === resolvedData.projectId) return true
    return Boolean(executorProjectKey && project.project.key === executorProjectKey)
  })
  const selectedWorkspace =
    selectedProject?.deviceWorkspaces.find(
      workspace =>
        workspace.deviceId === localDeviceId &&
        workspace.available &&
        (resolvedData.deviceWorkspaceId == null || workspace.id === resolvedData.deviceWorkspaceId)
    ) ??
    projects
      .flatMap(project => project.deviceWorkspaces)
      .find(
        workspace =>
          resolvedData.deviceWorkspaceId != null &&
          workspace.id === resolvedData.deviceWorkspaceId &&
          workspace.deviceId === localDeviceId &&
          workspace.available
      )
  if (selectedWorkspace) {
    return { ...resolvedData, workspacePath: selectedWorkspace.workspacePath }
  }
  const rootPath = selectedProject?.project.roots?.[0]?.path
  if (rootPath) return { ...resolvedData, workspacePath: rootPath }
  if (
    resolvedData.projectId != null ||
    resolvedData.deviceWorkspaceId != null ||
    resolvedData.runtimeProjectKey
  ) {
    const binding =
      resolvedData.projectId != null
        ? `project ${resolvedData.projectId}`
        : resolvedData.deviceWorkspaceId != null
          ? `workspace ${resolvedData.deviceWorkspaceId}`
          : `project '${resolvedData.runtimeProjectKey}'`
    throw new Error(`Bound local ${binding} is unavailable on device ${localDeviceId}`)
  }

  if (!resolvedData.standaloneChatWorkspace || !createStandaloneWorkspace) return resolvedData
  const taskId = resolvedData.taskId ?? createRuntimeExecutionIds(resolvedData)[0]
  const home = await executeLocalDeviceCommand(
    requestWithLocalDevice,
    {
      deviceId: localDeviceId,
      command_key: 'home_dir',
      timeout_seconds: 10,
      max_output_bytes: 4096,
    },
    'Failed to resolve home directory'
  )
  const workspacePath = buildConversationWorkspacePath(
    commandText(home),
    resolvedData.message,
    taskId
  )
  await executeLocalDeviceCommand(
    requestWithLocalDevice,
    {
      deviceId: localDeviceId,
      command_key: 'mkdir_p',
      args: [workspacePath],
      timeout_seconds: 15,
      max_output_bytes: 4096,
    },
    'Failed to create conversation workspace'
  )
  return { ...resolvedData, workspacePath }
}

function textGenerationRuntime(
  modelId: string,
  modelType: BuildLocalRuntimeExecutionRequestInput['modelType'],
  modelOptions: Record<string, string>,
  providerModelSelected = false
): 'text' | RuntimeProviderId | undefined {
  if (isCloudModelType(modelType)) return 'text'
  const input = { modelId, modelType, modelOptions, providerModelSelected }
  for (const provider of listRuntimeProviders()) {
    if (provider.modelPolicy.resolveTextGenerationDecision(input) === 'unsupported') {
      return undefined
    }
  }
  if (findLocalModelConfigByModelName(modelId)) return 'text'
  for (const provider of listRuntimeProviders()) {
    if (provider.modelPolicy.resolveTextGenerationDecision(input) === 'runtime_native') {
      return provider.id
    }
  }
  return undefined
}

async function createLocalRuntimeTaskPayload(
  data: RuntimeTaskCreateRequest,
  localDeviceId: string,
  requestWithLocalDevice: RequestWithLocalDevice,
  cloudModelGateway: CloudModelGateway | undefined,
  resolveProxy: RuntimeProxyResolver | undefined,
  user: User,
  requireLocalCodexCatalog: boolean,
  materializeRuntimeTask?: RuntimeWorkIpcOptions['materializeRuntimeTask']
): Promise<Record<string, unknown>> {
  const runtimeWorkspace = usesBackendTeamWorkspace(data)
    ? null
    : await prepareLocalRuntimeWorkspace(data, requestWithLocalDevice)
  const execution = runtimeWorkspace ? executionWithWorkspace(data, runtimeWorkspace) : null
  const normalizedData: RuntimeTaskCreateRequest = {
    ...data,
    deviceId: localDeviceId,
    ...(runtimeWorkspace ? { workspacePath: runtimeWorkspace.workspacePath } : {}),
    ...(data.modelOptions ? { modelOptions: normalizeModelOptionAliases(data.modelOptions) } : {}),
  }
  if (execution) normalizedData.execution = execution
  const materialized =
    normalizedData.origin?.projectStore !== 'local' && normalizedData.wegentTeamId
      ? await materializeTeamRuntimeTask(
          normalizedData.executionDeviceId
            ? { ...normalizedData, deviceId: normalizedData.executionDeviceId }
            : normalizedData,
          materializeRuntimeTask
        )
      : null
  const collaborationMode =
    runtimeCollaborationMode(normalizedData.modelOptions) ||
    stringValue(normalizedData.origin?.collaborationMode)
  const turnSeed = createRuntimeTurnSeed()
  const payload = {
    ...(materialized?.payload ?? normalizedData),
  } as Record<string, unknown>
  delete payload.wegentTeamId
  delete payload.newSession
  const initialSupervisor = normalizedData.initialSupervisor
  if (initialSupervisor) {
    const settings = supervisorRequestParams(initialSupervisor)
    const selection = initialSupervisor.modelSelection
    payload.initialSupervisor =
      selection?.modelType === 'runtime'
        ? {
            ...settings,
            modelConfig: await buildSupervisorRuntimeModelConfig(selection, resolveProxy),
          }
        : settings
  }
  const friendlyTitle = normalizedData.friendlyTitle
  const titleModelOptions = normalizeModelOptionAliases(friendlyTitle?.modelOptions)
  const titleRuntime = friendlyTitle
    ? textGenerationRuntime(
        friendlyTitle.modelId,
        friendlyTitle.modelType,
        titleModelOptions,
        supportsRuntimeCapability(normalizedData.runtime, 'requiresModelCatalogReady') &&
          friendlyTitle.modelType === 'runtime'
      )
    : undefined
  let friendlyTitleExecutionRequest: Record<string, unknown> | null = null
  if (friendlyTitle && titleRuntime) {
    try {
      friendlyTitleExecutionRequest = await buildLocalRuntimeExecutionRequest({
        taskId: `friendly-title-${normalizedData.taskId ?? turnSeed}-${createRuntimeTurnSeed()}`,
        runtime: titleRuntime,
        bot: titleRuntime === 'text' ? [] : undefined,
        title: 'Generate friendly task title',
        message: [
          '为下面的用户请求生成一个简洁、具体、适合作为任务标题的中文标题。',
          '只输出标题本身，不要引号、标点、解释或换行；最多 24 个汉字。',
          '',
          `用户请求：${normalizedData.message}`,
        ].join('\n'),
        turnSeed: createRuntimeTurnSeed(),
        modelId: friendlyTitle.modelId,
        modelType: friendlyTitle.modelType,
        modelOptions: titleModelOptions,
        cloudModelGateway,
        resolveProxy,
        localDeviceId,
        workspacePath: runtimeWorkspace?.workspacePath ?? stringValue(payload.workspacePath),
        standaloneChatWorkspace: normalizedData.standaloneChatWorkspace,
        workspaceSource: runtimeWorkspace?.workspaceSource ?? 'local_path',
        branch: runtimeWorkspace?.branch,
        newSession: true,
        ephemeral: true,
        requireLocalCodexCatalog:
          supportsRuntimeCapability(titleRuntime, 'requiresModelCatalogReady') &&
          requireLocalCodexCatalog,
        user,
      })
    } catch {
      console.warn('[Wework] Unable to prepare the optional title model')
    }
  }

  return {
    ...payload,
    ...(materialized?.runtimeHandle || normalizedData.executionDeviceId
      ? {
          runtimeHandle: {
            ...(materialized?.runtimeHandle ?? {}),
            ...(normalizedData.executionDeviceId
              ? { executionDeviceId: normalizedData.executionDeviceId }
              : {}),
          },
        }
      : {}),
    ...(collaborationMode ? { collaborationMode } : {}),
    ...(friendlyTitleExecutionRequest ? { friendlyTitleExecutionRequest } : {}),
    title: runtimeTaskTitle(normalizedData),
    executionRequest:
      (materialized?.payload.executionRequest
        ? await resolveExecutionRequestProxy(
            materialized.payload.executionRequest as Record<string, unknown>,
            resolveRuntimeProvider(normalizedData.runtime).capabilities.usesProxyResolution
              ? resolveProxy
              : undefined
          )
        : null) ??
      (await buildLocalRuntimeExecutionRequest({
        taskId: normalizedData.taskId,
        runtime: normalizedData.runtime,
        runtimeExecutablePath: normalizedData.runtimeExecutablePath,
        runtimePermissionMode: normalizedData.runtimePermissionMode,
        title: runtimeTaskTitle(normalizedData),
        message: normalizedData.message,
        bot: normalizedData.bot,
        turnSeed,
        modelId: normalizedData.modelId,
        modelType: normalizedData.modelType,
        modelOptions: normalizedData.modelOptions,
        modelConfig: normalizedData.modelConfig,
        cloudModelGateway,
        resolveProxy,
        additionalSkills: normalizedData.additionalSkills,
        additionalContext: normalizedData.additionalContext,
        attachments: normalizedData.attachments,
        localDeviceId,
        executionDeviceId: normalizedData.executionDeviceId,
        workspacePath: runtimeWorkspace?.workspacePath,
        standaloneChatWorkspace: normalizedData.standaloneChatWorkspace,
        runtimeProjectKey: normalizedData.runtimeProjectKey,
        runtimeProjectName: normalizedData.runtimeProjectName,
        runtimeWorkspaceRoots: normalizedData.runtimeWorkspaceRoots,
        projectInstructions: normalizedData.projectInstructions,
        projectPlugins: normalizedData.projectPlugins,
        cloudProjectId: normalizedData.cloudProjectId,
        origin: normalizedData.origin,
        workspaceSource:
          runtimeWorkspace?.workspaceSource ?? runtimeWorkspaceSource(normalizedData),
        branch: runtimeWorkspace?.branch,
        newSession: true,
        clientUserMessageId: normalizedData.clientUserMessageId,
        ephemeral: normalizedData.ephemeral,
        requireLocalCodexCatalog,
        user,
      })),
  } as unknown as Record<string, unknown>
}

async function createLocalRuntimeSendPayload(
  data: RuntimeSendRequest,
  localDeviceId: string,
  cloudModelGateway: CloudModelGateway | undefined,
  resolveProxy: RuntimeProxyResolver | undefined,
  user: User,
  requireLocalCodexCatalog: boolean,
  routing: RuntimeTaskRouting
): Promise<Record<string, unknown>> {
  const turnSeed = createRuntimeTurnSeed()
  const handle = recordValue(data.address.runtimeHandle)
  const origin = data.origin ?? (handle.origin as RuntimeSendRequest['origin'])
  const savedProjectId =
    !origin && !data.cloudProjectId
      ? idValue(handle.cloudProjectId ?? handle.cloud_project_id)
      : null
  const normalizedData: RuntimeSendRequest = {
    ...data,
    origin,
    ...(savedProjectId ? { cloudProjectId: savedProjectId } : {}),
    ...(data.modelOptions ? { modelOptions: normalizeModelOptionAliases(data.modelOptions) } : {}),
  }
  const workspacePath = stringValue(data.address.workspacePath)
  const addressRecord = recordValue(normalizedData.address)
  const taskId = stringValue(addressRecord.taskId)
  if (!taskId) {
    console.warn('[Wework] Local runtime send missing taskId', {
      deviceId: localDeviceId,
      workspacePath,
      addressKeys: Object.keys(addressRecord).sort(),
    })
    throw new Error('Runtime task address missing taskId')
  }
  const normalizedAddress: RuntimeTaskAddress = {
    ...normalizedData.address,
    deviceId: localDeviceId,
    taskId,
    ...(workspacePath ? { workspacePath } : {}),
  }
  const handoffTarget = normalizedData.handoffTarget
  const runtime = handoffTarget
    ? normalizeRuntimeProviderId(handoffTarget.runtime)
    : (runtimeForLocalAddress(normalizedAddress, normalizedData) ?? getDefaultRuntimeProvider().id)
  const effectiveModelId = handoffTarget
    ? (handoffTarget.modelSelection?.modelName ?? undefined)
    : normalizedData.modelId
  const effectiveModelType = handoffTarget
    ? (handoffTarget.modelSelection?.modelType ?? undefined)
    : (normalizedData.modelType ?? undefined)
  // On cross-runtime handoff, never leak source-tool options (such as providerInstanceId
  // from ACP or reasoning effort from Codex) into the target runtime's modelOptions.
  // Preserve target options even on native-fallback tools where `modelSelection` is null,
  // and map `handoffTarget.permissionProfile` back into `permissionMode` for client builders.
  const handoffPermissionMode =
    handoffTarget?.permissionProfile === ':read-only'
      ? 'read-only'
      : handoffTarget?.permissionProfile === ':workspace'
        ? 'workspace-write'
        : handoffTarget?.permissionProfile === ':danger-full-access'
          ? 'full-access'
          : undefined
  const effectiveModelOptions = handoffTarget
    ? normalizeModelOptionAliases({
        ...(handoffPermissionMode ? { permissionMode: handoffPermissionMode } : {}),
        ...(handoffTarget.modelOptions ?? {}),
        ...(handoffTarget.modelSelection?.options ?? {}),
        ...(runtime === 'acp' && handoffTarget.providerInstanceId
          ? { providerInstanceId: handoffTarget.providerInstanceId }
          : {}),
      })
    : normalizedData.modelOptions
  if (effectiveModelOptions && runtime !== 'acp') {
    delete effectiveModelOptions.providerInstanceId
  }
  const collaborationMode = runtimeCollaborationMode(effectiveModelOptions)
  const isNewSegmentSession = Boolean(handoffTarget)
  const teamId = recordValue(handle.wegentTeam).id
  const wegentTeamId = typeof teamId === 'number' && teamId > 0 ? teamId : undefined
  const executionDeviceId = await executionDeviceFor(
    {
      cloudProjectId: normalizedData.cloudProjectId,
      origin: normalizedData.origin,
      wegentTeamId,
      executionDeviceId: stringValue(handle.executionDeviceId) ?? undefined,
    },
    routing
  )
  const materializedExecutionRequest =
    normalizedData.origin?.projectStore !== 'local' &&
    wegentTeamId &&
    !normalizedData.requestUserInputResponse &&
    !normalizedData.request_user_input_response
      ? (
          await materializeTeamRuntimeTask(
            {
              schemaVersion: 3,
              wegentTeamId,
              newSession: isNewSegmentSession,
              deviceId: executionDeviceId ?? localDeviceId,
              workspacePath: workspacePath ?? undefined,
              taskId,
              runtime: normalizeRuntimeProviderId(runtime),
              message: normalizedData.message,
              modelId: effectiveModelId,
              modelType: effectiveModelType,
              modelOptions: effectiveModelOptions,
              attachments: normalizedData.attachments,
              additionalContext: normalizedData.additionalContext,
              cloudProjectId: normalizedData.cloudProjectId,
              origin: normalizedData.origin,
              clientUserMessageId: normalizedData.clientUserMessageId,
              ephemeral: normalizedData.ephemeral,
            },
            routing.materializeRuntimeTask
          )
        ).payload.executionRequest
      : null
  const payload = { ...normalizedData } as Record<string, unknown>
  delete payload.modelId
  delete payload.modelType
  if (handoffTarget) {
    if (effectiveModelOptions && Object.keys(effectiveModelOptions).length > 0) {
      payload.modelOptions = effectiveModelOptions
    } else {
      delete payload.modelOptions
    }
    delete payload.collaborationMode
  }
  return {
    ...payload,
    taskId,
    address: normalizedAddress,
    ...(effectiveModelId
      ? {
          modelSelection: {
            modelName: effectiveModelId,
            modelType: effectiveModelType ?? null,
            options: effectiveModelOptions ?? {},
          },
        }
      : {}),
    ...(collaborationMode ? { collaborationMode } : {}),
    executionRequest:
      (materializedExecutionRequest
        ? await resolveExecutionRequestProxy(
            materializedExecutionRequest as Record<string, unknown>,
            resolveRuntimeProvider(runtime).capabilities.usesProxyResolution
              ? resolveProxy
              : undefined
          )
        : null) ??
      (await buildLocalRuntimeExecutionRequest({
        taskId,
        runtime,
        ...(runtime === 'claude_code' && handoffTarget
          ? {
              runtimeExecutablePath: handoffTarget.runtimeExecutablePath,
              runtimePermissionMode: handoffTarget.runtimePermissionMode,
            }
          : {}),
        title: taskId,
        message: normalizedData.message,
        turnSeed,
        modelId: effectiveModelId,
        modelType: effectiveModelType,
        modelOptions: effectiveModelOptions,
        cloudModelGateway,
        resolveProxy,
        attachments: normalizedData.attachments,
        additionalContext: normalizedData.additionalContext,
        cloudProjectId: normalizedData.cloudProjectId,
        origin: normalizedData.origin,
        localDeviceId,
        executionDeviceId,
        workspacePath,
        workspaceSource: 'local_path',
        newSession: isNewSegmentSession,
        clientUserMessageId: normalizedData.clientUserMessageId,
        ephemeral: data.ephemeral,
        requireLocalCodexCatalog,
        user,
      })),
  } as unknown as Record<string, unknown>
}

function runtimeForLocalAddress(
  address: RuntimeTaskAddress,
  selection?: {
    modelId?: string | null
    modelOptions?: Record<string, string> | null
    modelSelection?: ModelSelectionConfig | null
  }
): string | null {
  const explicit =
    stringValue(address.runtime) ?? stringValue(recordValue(address.runtimeHandle).runtime)
  if (explicit) return explicit
  const handle = recordValue(address.runtimeHandle)
  const boundInstance = stringValue(handle.providerInstanceId)
  if (boundInstance) {
    const provider = getRuntimeProviderForToolId(providerExecutionToolId(boundInstance))
    if (provider) return provider.id
  }
  const savedSelection =
    selection?.modelSelection ??
    modelSelectionValue(handle.modelSelection ?? handle.model_selection)
  const modelName = stringValue(selection?.modelId) ?? stringValue(savedSelection?.modelName)
  const byModelKey = modelName ? getRuntimeProviderForToolId(modelName) : undefined
  if (byModelKey) return byModelKey.id
  const modelOptions = selection?.modelOptions ?? savedSelection?.options
  const instanceId = stringValue(modelOptions?.providerInstanceId)
  if (instanceId) {
    const provider = getRuntimeProviderForToolId(providerExecutionToolId(instanceId))
    if (provider) return provider.id
  }
  return null
}

function usesCodexHistory(address: RuntimeTaskAddress): boolean {
  return resolveRuntimeProvider(runtimeForLocalAddress(address)).conversationPolicy
    .usesLegacyHistory
}

function workspaceDeviceName(workspace: Record<string, unknown>, remote: boolean) {
  return (
    stringValue(workspace.deviceName) ??
    stringValue(workspace.device_name) ??
    (remote ? null : LOCAL_EXECUTOR_PLACEHOLDER)
  )
}

function normalizeRuntimeWorkDeviceId(
  runtimeWork: RuntimeWorkListResponse,
  localDeviceId: string,
  localSidebarIdentity?: LocalRuntimeSidebarIdentity
): RuntimeWorkListResponse {
  const normalizeWorkspace = (workspace: RuntimeDeviceWorkspace): RuntimeDeviceWorkspace => {
    const workspaceRecord = recordValue(workspace)
    const workspacePath =
      stringValue(workspaceRecord.workspacePath) ??
      stringValue(workspaceRecord.workspace_path) ??
      workspace.workspacePath
    const workspaceKind =
      stringValue(workspaceRecord.workspaceKind) ?? stringValue(workspaceRecord.workspace_kind)
    const worktreeId =
      stringValue(workspaceRecord.worktreeId) ?? stringValue(workspaceRecord.worktree_id)
    if (!Array.isArray(workspaceRecord.tasks)) {
      console.warn('[Wework] Runtime workspace missing tasks', {
        deviceId: localDeviceId,
        workspacePath,
        keys: Object.keys(workspaceRecord).sort(),
      })
    }
    const rawTasks = Array.isArray(workspaceRecord.tasks) ? workspaceRecord.tasks : []
    const tasks = normalizeRuntimeTaskSummaries(rawTasks, workspacePath)

    return {
      ...workspace,
      deviceId:
        workspace.workspaceSource === 'remote' && workspace.remoteHostId
          ? workspace.remoteHostId
          : localDeviceId,
      deviceName: workspaceDeviceName(workspaceRecord, workspace.workspaceSource === 'remote'),
      deviceStatus:
        stringValue(workspaceRecord.deviceStatus) ??
        stringValue(workspaceRecord.device_status) ??
        workspace.deviceStatus ??
        'online',
      available: workspace.available !== false,
      workspacePath,
      ...(workspaceKind ? { workspaceKind } : {}),
      ...(worktreeId ? { worktreeId } : {}),
      tasks,
    }
  }

  return {
    ...runtimeWork,
    projects: runtimeWork.projects.map(project => ({
      ...project,
      project: {
        ...project.project,
        stateDeviceId: localSidebarIdentity
          ? localDeviceId
          : (project.project.stateDeviceId ?? localDeviceId),
        ...(localSidebarIdentity &&
        project.project.source !== 'remote_project' &&
        project.project.kind !== 'remote' &&
        project.deviceWorkspaces.every(
          workspace => !workspace.remoteHostId && workspace.workspaceSource !== 'remote'
        )
          ? { ownerDeviceId: localDeviceId }
          : {}),
      },
      deviceWorkspaces: project.deviceWorkspaces.map(normalizeWorkspace),
    })),
    chats: runtimeWork.chats.map(normalizeWorkspace),
  }
}

function normalizeLocalDeviceRecord<T extends Record<string, unknown>>(
  data: T,
  localDeviceId: string
): T {
  const next: Record<string, unknown> = { ...data }

  if ('deviceId' in next) next.deviceId = localDeviceId
  if ('device_id' in next) next.device_id = localDeviceId

  const address = recordValue(next.address)
  if (Object.keys(address).length > 0) {
    next.address = {
      ...address,
      deviceId: localDeviceId,
      ...('device_id' in address ? { device_id: localDeviceId } : {}),
    }
  }

  if (Array.isArray(next.addresses)) {
    next.addresses = next.addresses.map(addressItem => {
      const addressRecord = recordValue(addressItem)
      if (Object.keys(addressRecord).length === 0) return addressItem
      return {
        ...addressRecord,
        deviceId: localDeviceId,
        ...('device_id' in addressRecord ? { device_id: localDeviceId } : {}),
      }
    })
  }

  return next as T
}

function adaptRuntimeWorkListResponse(
  response: unknown,
  localDeviceId: string,
  options?: RuntimeWorkListRequestOptions,
  localSidebarIdentity?: LocalRuntimeSidebarIdentity
): RuntimeWorkListResponse {
  const record = recordValue(response)
  if (Array.isArray(record.projects) && Array.isArray(record.chats)) {
    return normalizeRuntimeWorkDeviceId(
      response as RuntimeWorkListResponse,
      localDeviceId,
      localSidebarIdentity
    )
  }

  const workspaces = Array.isArray(record.workspaces)
    ? record.workspaces
    : recordValue(record.workspaces)
      ? Object.entries(recordValue(record.workspaces)).map(([workspacePath, workspace]) => ({
          ...recordValue(workspace),
          workspacePath,
        }))
      : []
  const projects: RuntimeWorkListResponse['projects'] = []
  const projectsByKey = new Map<string, RuntimeWorkListResponse['projects'][number]>()
  const chats: RuntimeWorkListResponse['chats'] = []
  let totalTasks = 0

  for (const rawWorkspace of workspaces) {
    const workspace = recordValue(rawWorkspace)
    const workspacePath =
      stringValue(workspace.workspacePath) ??
      stringValue(workspace.workspace_path) ??
      stringValue(workspace.projectWorkspacePath) ??
      stringValue(workspace.project_workspace_path) ??
      stringValue(workspace.cwd) ??
      stringValue(workspace.path)
    if (!workspacePath) continue

    if (!Array.isArray(workspace.tasks)) {
      console.warn('[Wework] Local runtime workspace missing tasks', {
        deviceId: localDeviceId,
        workspacePath,
        keys: Object.keys(workspace).sort(),
      })
    }
    const rawTasks = Array.isArray(workspace.tasks) ? workspace.tasks : []
    const tasks = normalizeRuntimeTaskSummaries(rawTasks, workspacePath)
    totalTasks += tasks.length

    const workspaceKindFromWorkspace =
      stringValue(workspace.workspaceKind) ?? stringValue(workspace.workspace_kind)
    const workspaceKind =
      workspaceKindFromWorkspace ??
      (tasks.some(task => task.workspaceKind === 'chat') ? 'chat' : 'workspace')
    const worktreeId = stringValue(workspace.worktreeId) ?? stringValue(workspace.worktree_id)
    const label = workspaceLabel(workspacePath, workspace.label)
    const workspaceSource =
      stringValue(workspace.workspaceSource) ?? stringValue(workspace.workspace_source)
    const remoteHostId =
      stringValue(workspace.remoteHostId) ?? stringValue(workspace.remote_host_id)
    const remoteAccountScope =
      stringValue(workspace.remoteAccountScope) ?? stringValue(workspace.remote_account_scope)
    const workspaceDeviceId =
      workspaceSource === 'remote' && remoteHostId ? remoteHostId : localDeviceId
    const workspaceId = stableLocalId(`${workspaceDeviceId}\0${workspacePath}`)
    const deviceWorkspace: RuntimeDeviceWorkspace = {
      id: workspaceId,
      projectId: null,
      deviceId: workspaceDeviceId,
      deviceName: workspaceDeviceName(workspace, workspaceSource === 'remote'),
      deviceStatus: workspaceDeviceId === localDeviceId ? 'online' : 'offline',
      available: workspaceDeviceId === localDeviceId,
      workspacePath,
      workspaceKind,
      worktreeId,
      label,
      workspaceSource,
      remoteHostId,
      ...(remoteAccountScope ? { remoteAccountScope } : {}),
      mapped: true,
      tasks,
    }

    if (workspaceKind === 'chat') {
      chats.push(deviceWorkspace)
      continue
    }

    const projectKey =
      stringValue(workspace.projectKey) ??
      stringValue(workspace.project_key) ??
      `local:${workspacePath}`
    const existingProject = projectsByKey.get(projectKey)
    if (existingProject) {
      existingProject.deviceWorkspaces.push(deviceWorkspace)
      existingProject.totalTasks = (existingProject.totalTasks ?? 0) + tasks.length
      continue
    }
    const projectWork: RuntimeWorkListResponse['projects'][number] = {
      project: runtimeProjectRefFromWorkspace(workspace, {
        projectKey,
        workspacePath,
        label,
        stateDeviceId: localDeviceId,
        workspaceDeviceId,
        requireExplicitProjectRoots: options?.requireExplicitProjectRoots,
      }),
      deviceWorkspaces: [deviceWorkspace],
      totalTasks: tasks.length,
    }
    projectsByKey.set(projectKey, projectWork)
    projects.push(projectWork)
  }

  return {
    projects,
    chats,
    totalTasks,
    ...(typeof record.localIssueQuestionsPending === 'boolean'
      ? { localIssueQuestionsPending: record.localIssueQuestionsPending }
      : {}),
  }
}

export function createRuntimeWorkApiFromIpc(
  requestExecutor: LocalExecutorRequest,
  getDefaultDeviceId: () => Promise<string>,
  options: RuntimeWorkIpcOptions = {}
) {
  const request: LocalExecutorRequest = (method, ...args) => {
    if (args[0]) args[0] = runtimeRequestParams(args[0])
    return requestExecutor(method, ...args)
  }
  const transportLabel = options.transportLabel ?? 'Local'
  const user = runtimeExecutionUser(options, transportLabel)
  const requireLocalCodexCatalog = options.syncConfiguredModelCatalog !== true
  const resolveDeviceId = options.resolveDeviceId ?? (() => getDefaultDeviceId())
  const normalizeDeviceRecord = options.normalizeDeviceRecord ?? normalizeLocalDeviceRecord
  const adaptListResponse = options.adaptListResponse ?? adaptRuntimeWorkListResponse
  const syncedModelCatalogKeys = new Set<string>()
  const modelCatalogSyncInFlight = new Map<string, Promise<boolean>>()
  const modelCatalogSyncQueues = new Map<string, Promise<void>>()
  const creationProfileSyncs = new Map<string, Promise<void>>()
  const archivesInFlight = new Map<string, Promise<RuntimeTaskArchiveResponse>>()
  const normalizeRequest = async <T extends object>(
    data: T
  ): Promise<T & Record<string, unknown>> =>
    normalizeDeviceRecord(
      data as Record<string, unknown>,
      await resolveDeviceId(data as Record<string, unknown>)
    ) as T & Record<string, unknown>

  async function dispatchSupervisor(
    method: string,
    data:
      | ReturnType<typeof supervisorRequestParams<RuntimeSupervisorSetRequest>>
      | RuntimeSupervisorRunNowRequest,
    verifyTarget: (deviceId: string) => Promise<void>,
    preparedDevice?: string
  ): Promise<RuntimeSupervisorResponse> {
    const deviceId = await resolveDeviceId({ address: data.address })
    if (preparedDevice !== undefined && preparedDevice !== deviceId)
      throw new Error('Supervisor device changed')
    const payload = normalizeDeviceRecord({ ...data }, deviceId)
    await verifyTarget(deviceId)
    return request(method, payload, deviceId)
  }

  const requestWithLocalDevice = async <TResponse, TRequest extends object>(
    method: string,
    data: TRequest,
    requestOptions?: DshExecutorRequestOptions
  ): Promise<TResponse> => {
    const normalizedData = await normalizeRequest(data)
    const deviceId = await resolveDeviceId(normalizedData)
    const startedAt = nowMs()
    const debugTranscript = method === 'runtime.tasks.transcript' && isRuntimeDebugEnabled()
    try {
      if (debugTranscript) {
        console.debug(`[Wework] ${transportLabel} runtime IPC transcript request`, {
          address: runtimeAddressDebug(normalizedData),
          runtimeHandle: runtimeHandleDebug(normalizedData),
        })
      }
      const response = await (requestOptions
        ? request<TResponse>(method, normalizedData, deviceId, requestOptions)
        : request<TResponse>(method, normalizedData, deviceId))
      if (debugTranscript) {
        console.debug(`[Wework] ${transportLabel} runtime IPC transcript response`, {
          address: runtimeAddressDebug(normalizedData),
          elapsedMs: Math.round(nowMs() - startedAt),
          ...runtimeTranscriptSummary(response),
          ...runtimeOriginDiagnostic(recordValue(response).origin),
        })
      }
      return response
    } catch (error) {
      if (method === 'runtime.tasks.transcript') {
        console.error(`[Wework] ${transportLabel} runtime IPC transcript failed`, {
          address: runtimeAddressDebug(normalizedData),
          elapsedMs: Math.round(nowMs() - startedAt),
          error,
        })
      }
      throw error
    }
  }
  const resolveProxy = options.resolveProxy

  const requestLocalSidebarMutation = async (
    method: string,
    data:
      | RuntimeRemoteProjectsSyncRequest
      | RuntimeProjectActivateRequest
      | RuntimeProjectPinRequest,
    sidebarOptions?: LocalRuntimeSidebarOptions
  ): Promise<RuntimeSidebarMutationResponse> => {
    const identity = sidebarOptions?.localSidebarIdentity
    if (!identity) return requestWithLocalDevice(method, data)
    assertLocalRuntimeSidebarIdentity(
      identity,
      (await options.getLocalRuntimeSidebarIdentity?.()) ?? null
    )
    if (data.deviceId !== identity.deviceId) throw new Error('local-sidebar-runtime-changed')
    return request(method, { ...data })
  }

  const prepareConfiguredRuntimeModel = async (
    data: RuntimeModelPrepareRequest
  ): Promise<boolean> => {
    const selectedModel = findLocalModelConfigByModelName(data.modelId)
    if (!options.syncConfiguredModelCatalog) return true
    if (!selectedModel?.catalogEntry) return true

    const catalogModels = listLocalModelConfigs().filter(model => model.catalogEntry)
    const catalogKey = catalogModels
      .map(model => `${model.id}:${model.updatedAt}`)
      .sort()
      .join('|')
    const deviceId = await resolveDeviceId(data as unknown as Record<string, unknown>)
    const deviceCatalogKey = `${deviceId}\0${catalogKey}`
    console.info('[Wework] Cloud model catalog preparation started', {
      deviceId,
      modelId: data.modelId,
      catalogModelCount: catalogModels.length,
      alreadySynced: syncedModelCatalogKeys.has(deviceCatalogKey),
      syncInFlight: modelCatalogSyncInFlight.has(deviceCatalogKey),
    })
    if (syncedModelCatalogKeys.has(deviceCatalogKey)) {
      console.info('[Wework] Cloud model catalog preparation reused synced catalog', {
        deviceId,
        modelId: data.modelId,
      })
      return true
    }
    const pendingSync = modelCatalogSyncInFlight.get(deviceCatalogKey)
    if (pendingSync) {
      console.info('[Wework] Cloud model catalog preparation joined pending sync', {
        deviceId,
        modelId: data.modelId,
      })
      return pendingSync
    }
    let appliedCatalogKey = ''
    const sync = async () => {
      const previousSync = modelCatalogSyncQueues.get(deviceId) ?? Promise.resolve()
      const queuedSync = previousSync
        .catch(() => undefined)
        .then(async () => {
          console.info('[Wework] Cloud model catalog sync started', {
            deviceId,
            modelId: data.modelId,
          })
          const currentCatalogModels = listLocalModelConfigs().filter(model => model.catalogEntry)
          const currentCatalogKey = currentCatalogModels
            .map(model => `${model.id}:${model.updatedAt}`)
            .sort()
            .join('|')
          const currentDeviceCatalogKey = `${deviceId}\0${currentCatalogKey}`
          if (syncedModelCatalogKeys.has(currentDeviceCatalogKey)) {
            appliedCatalogKey = currentCatalogKey
            console.info('[Wework] Cloud model catalog sync reused queued result', {
              deviceId,
              modelId: data.modelId,
            })
            return
          }
          const currentSelectedModel = findLocalModelConfigByModelName(data.modelId)
          const expectedModelId =
            currentSelectedModel?.codexCatalogModelId ??
            (typeof currentSelectedModel?.catalogEntry?.slug === 'string'
              ? currentSelectedModel.catalogEntry.slug
              : undefined)
          const lifecycle = resolveRuntimeProviderExtension('lifecycle')
          const deviceRequest = <T>(method: string, params?: Record<string, unknown>) =>
            request<T>(method, params, deviceId)
          await lifecycle.writeCustomModelCatalog(deviceRequest, {
            models: currentCatalogModels.flatMap(model =>
              model.catalogEntry ? [model.catalogEntry] : []
            ),
          })
          console.info('[Wework] Cloud model catalog write completed', {
            deviceId,
            modelId: data.modelId,
            catalogModelCount: currentCatalogModels.length,
          })
          let restart: {
            restarted?: boolean
            requiresConfirmation?: boolean
          }
          try {
            restart = await lifecycle.restartRuntime(deviceRequest, { ifIdle: true })
          } catch (error) {
            if (
              error instanceof Error &&
              error.message.includes(lifecycle.catalogNotLoadedErrorCode)
            ) {
              throw new Error(i18n.t('workbench.cloud_model_catalog_sync_verify_failed'), {
                cause: error,
              })
            }
            throw error
          }
          console.info('[Wework] Cloud Codex app server restart completed', {
            deviceId,
            modelId: data.modelId,
            restarted: restart.restarted === true,
            requiresConfirmation: restart.requiresConfirmation === true,
          })
          if (!restart.restarted) {
            throw new Error(
              restart.requiresConfirmation
                ? i18n.t('workbench.cloud_model_catalog_sync_busy')
                : i18n.t('workbench.cloud_model_catalog_sync_failed')
            )
          }
          const models = await lifecycle.listLoadedModels(deviceRequest, { includeHidden: true })
          const expectedModelAvailable = Boolean(
            expectedModelId && models.data?.some(model => model.id === expectedModelId)
          )
          console.info('[Wework] Cloud model catalog verification completed', {
            deviceId,
            modelId: data.modelId,
            expectedModelId: expectedModelId ?? null,
            expectedModelAvailable,
            availableModelCount: models.data?.length ?? 0,
          })
          if (!expectedModelAvailable) {
            throw new Error(i18n.t('workbench.cloud_model_catalog_sync_verify_failed'))
          }
          appliedCatalogKey = currentCatalogKey
          syncedModelCatalogKeys.add(currentDeviceCatalogKey)
        })
      const queueTail = queuedSync.then(
        () => undefined,
        () => undefined
      )
      modelCatalogSyncQueues.set(deviceId, queueTail)
      try {
        await queuedSync
      } finally {
        if (modelCatalogSyncQueues.get(deviceId) === queueTail) {
          modelCatalogSyncQueues.delete(deviceId)
        }
      }
    }

    const confirmation = options.requestModelCatalogSync
    if (!confirmation) {
      throw new Error(i18n.t('workbench.cloud_model_catalog_sync_failed'))
    }
    console.info('[Wework] Cloud model catalog confirmation requested', {
      deviceId,
      modelId: data.modelId,
      modelName: selectedModel.displayName,
    })
    const syncPromise = confirmation({
      deviceId,
      deviceName: options.resolveDeviceName?.(deviceId) ?? deviceId,
      modelName: selectedModel.displayName,
      sync,
    }).then(confirmed => {
      console.info('[Wework] Cloud model catalog confirmation settled', {
        deviceId,
        modelId: data.modelId,
        confirmed,
        catalogApplied: Boolean(appliedCatalogKey),
      })
      const currentCatalogKey = listLocalModelConfigs()
        .filter(model => model.catalogEntry)
        .map(model => `${model.id}:${model.updatedAt}`)
        .sort()
        .join('|')
      if (confirmed && appliedCatalogKey && currentCatalogKey === appliedCatalogKey) {
        syncedModelCatalogKeys.add(`${deviceId}\0${appliedCatalogKey}`)
      }
      return confirmed
    })
    modelCatalogSyncInFlight.set(deviceCatalogKey, syncPromise)
    try {
      const confirmed = await syncPromise
      console.info('[Wework] Cloud model catalog preparation completed', {
        deviceId,
        modelId: data.modelId,
        confirmed,
      })
      return confirmed
    } finally {
      if (modelCatalogSyncInFlight.get(deviceCatalogKey) === syncPromise) {
        modelCatalogSyncInFlight.delete(deviceCatalogKey)
      }
    }
  }

  const archiveConversation = async ({
    deviceId,
    taskId,
    workspacePath,
    cleanupWorktree = false,
    confirmedArchive,
  }: RuntimeTaskArchiveRequest): Promise<RuntimeTaskArchiveResponse> => {
    // The executor uses its stored task link. A runtime handle may contain transcript history.
    const owner = await resolveDeviceId({ deviceId })
    const key = JSON.stringify([owner, taskId, cleanupWorktree, confirmedArchive])
    const pending = archivesInFlight.get(key)
    if (pending) return pending
    const archive = requestWithLocalDevice<RuntimeTaskArchiveResponse, RuntimeTaskArchiveRequest>(
      'runtime.tasks.archive',
      {
        deviceId: owner,
        taskId,
        workspacePath,
        cleanupWorktree,
        ...(confirmedArchive && { confirmedArchive }),
      }
    ).finally(() => archivesInFlight.delete(key))
    archivesInFlight.set(key, archive)
    return archive
  }
  const prepareRuntimeModel = async (data: RuntimeModelPrepareRequest): Promise<boolean> => {
    const provider = resolveRuntimeProvider(data.runtime)
    // Instance-bound providers use their authenticated instance's catalog on session start.
    if (provider.capabilities.isInstanceBound) return true
    if (provider.capabilities.requiresModelCatalogReady) {
      await options.prepareLocalModelCatalog?.()
      if (!(await prepareConfiguredRuntimeModel(data))) return false
    }
    // Creation profiles belong to the desktop's trusted local IPC. Cloud adapters
    // prepare their selected model through the existing catalog/send contract.
    if (transportLabel === 'Cloud') return true
    const deviceId = await resolveDeviceId(data as unknown as Record<string, unknown>)
    const previous = creationProfileSyncs.get(deviceId) ?? Promise.resolve()
    const sync = previous
      .catch(() => undefined)
      .then(async () => {
        const configuredModels = listLocalModelConfigs()
        const modelsById = new Map<string, LocalModelConfig>()
        for (const model of configuredModels) {
          if (!modelsById.has(model.id)) modelsById.set(model.id, model)
        }
        // Share PAC decisions within this snapshot and resolve them again on the next operation.
        const proxyByUrl = new Map<string, Promise<string | null>>()
        const resolveProfileProxy: RuntimeProxyResolver | undefined = resolveProxy
          ? (targetUrl, providerId) => {
              if (providerId) return resolveProxy(targetUrl, providerId)
              const pending = proxyByUrl.get(targetUrl)
              if (pending) return pending
              const resolution = resolveProxy(targetUrl)
              proxyByUrl.set(targetUrl, resolution)
              return resolution
            }
          : undefined
        // Publish trusted profiles through device IPC; managed MCP accepts only model identities.
        // Refresh on preparation so edits, removals and Executor restarts cannot reuse stale credentials.
        const profiles = await Promise.all(
          configuredModels.flatMap(model => {
            if (!model.enabled) return []
            const runtimes: string[] = model.catalogReady
              ? listRuntimeProviders()
                  .filter(provider => provider.capabilities.supportsCreationProfiles)
                  .map(provider => provider.id)
              : []
            if (supportsSupervisorModelApi(model.apiFormat)) runtimes.push('text')
            return runtimes.map(async runtime => ({
              runtime,
              modelName: localModelName(model),
              label: model.displayName,
              modelConfig: await applyRuntimeModelOptions(
                modelInterfaceRuntimeConfig(
                  { ...model, requestUrl: localModelConfigRequestUrl(model) },
                  runtime === 'text' ? null : localVisionSidecarConfig(model, modelsById),
                  localModelDefaultReasoningEffort(model)
                ),
                undefined,
                resolveProfileProxy
              ),
            }))
          })
        )
        await requestWithLocalDevice('runtime.models.sync_creation_profiles', {
          deviceId,
          profiles,
        })
      })
    creationProfileSyncs.set(deviceId, sync)
    try {
      await sync
    } finally {
      if (creationProfileSyncs.get(deviceId) === sync) creationProfileSyncs.delete(deviceId)
    }
    return true
  }
  const prepareAddressModel = (deviceId: string, data: RuntimeSendRequest) =>
    prepareRuntimeModel({
      deviceId,
      runtime: data.handoffTarget
        ? normalizeRuntimeProviderId(data.handoffTarget.runtime)
        : (runtimeForLocalAddress(data.address, data) ?? undefined),
      modelId: data.handoffTarget
        ? (data.handoffTarget.modelSelection?.modelName ?? undefined)
        : data.modelId,
    })

  const prepareRuntimeMessagePayload = async (data: RuntimeSendRequest, deviceId: string) => {
    if (!(await prepareAddressModel(deviceId, data))) {
      throw modelCatalogSyncCancelled()
    }
    return createLocalRuntimeSendPayload(
      data,
      deviceId,
      options.cloudModelGateway,
      resolveProxy,
      user,
      requireLocalCodexCatalog,
      options
    )
  }

  const validateRuntimeMessagePayload = (
    payload: Record<string, unknown>,
    operation: 'send' | 'rollback' | 'interrupt'
  ) => {
    const fields = {
      taskId: payload.taskId,
      address: runtimeAddressDebug(payload),
      payloadKeys: Object.keys(payload).sort(),
    }
    if (!payload.executionRequest) {
      console.warn(`[Wework] Local runtime ${operation} payload missing executionRequest`, fields)
      throw new Error(`Runtime ${operation} payload missing executionRequest`)
    }
    console.debug(`[Wework] Local runtime ${operation} payload`, fields)
  }

  return {
    prepareRuntimeModel,
    getRuntimeTask(address: RuntimeTaskAddress, options?: { signal?: AbortSignal }) {
      return readRuntimeTask(requestWithLocalDevice, address, options)
    },
    async listRuntimeWork(
      requestOptions?: RuntimeWorkListRequestOptions
    ): Promise<RuntimeWorkListResponse> {
      const loadStartedAt = nowMs()
      const identity = await options.getLocalRuntimeSidebarIdentity?.()
      const identityReadyAt = nowMs()
      if (options.getLocalRuntimeSidebarIdentity && !identity) {
        throw new Error('local-sidebar-identity-unavailable')
      }
      const localDeviceId =
        requestOptions?.deviceId ?? identity?.deviceId ?? (await getDefaultDeviceId())
      const { signal, priority } = requestOptions ?? {}
      const startedAt = nowMs()
      try {
        const response = await request(
          'runtime.tasks.list',
          {
            ...(requestOptions?.preferCached ? { preferCached: true } : {}),
            ...(requestOptions?.pendingOnly ? { pendingOnly: true } : {}),
            ...(requestOptions?.pendingOnly && options.localIssueUserIds
              ? { localIssueUserIds: options.localIssueUserIds }
              : {}),
          },
          localDeviceId,
          ...(signal || priority ? [{ signal, priority }] : [])
        )
        const responseReceivedAt = nowMs()
        if (identity) {
          assertLocalRuntimeSidebarIdentity(
            identity,
            (await options.getLocalRuntimeSidebarIdentity?.()) ?? null
          )
        }
        const ownerVerifiedAt = nowMs()
        const runtimeWork = adaptListResponse(
          response,
          identity?.deviceId ?? localDeviceId,
          requestOptions,
          identity ?? undefined
        )
        const elapsedMs = Math.round(nowMs() - loadStartedAt)
        if (elapsedMs > 5000) {
          logModelLoading(createModelLoadingTrace(), 'runtime.inventory.slow', {
            elapsedMs,
            identityMs: Math.round(identityReadyAt - loadStartedAt),
            listMs: Math.round(responseReceivedAt - startedAt),
            ownerRecheckMs: Math.round(ownerVerifiedAt - responseReceivedAt),
            preferCached: requestOptions?.preferCached === true,
            pendingOnly: requestOptions?.pendingOnly === true,
          })
        }
        const e2eConfig = getDesktopE2ERuntimeConfig()
        if (e2eConfig.controlUrl && !e2eConfig.disabled) {
          logRuntimeTaskCreateStage('local-runtime-work-list', {
            priority: priority ?? 'background',
            pendingOnly: requestOptions?.pendingOnly === true,
            identityElapsedMs: Math.round(identityReadyAt - loadStartedAt),
            defaultDeviceElapsedMs: Math.round(startedAt - identityReadyAt),
            ipcElapsedMs: Math.round(responseReceivedAt - startedAt),
            ownerRecheckElapsedMs: Math.round(ownerVerifiedAt - responseReceivedAt),
            adaptElapsedMs: Math.round(nowMs() - ownerVerifiedAt),
            totalElapsedMs: Math.round(nowMs() - loadStartedAt),
          })
        }
        return identity ? qualifyLocalRuntimeWork(runtimeWork, identity) : runtimeWork
      } catch (error) {
        if (requestOptions?.signal?.aborted && error === requestOptions.signal.reason) throw error
        console.error(`[Wework] ${transportLabel} runtime IPC list failed`, {
          elapsedMs: Math.round(nowMs() - startedAt),
          error,
        })
        throw error
      }
    },
    getKeybindings(): Promise<{ keybindings: KeybindingOverride[] }> {
      return request('runtime.keybindings.get', {})
    },
    getRuntimeSettings(): Promise<RuntimeSettings> {
      return request('runtime.settings.get', {})
    },
    updateRuntimeSettings(data: Partial<RuntimeSettings>): Promise<RuntimeSettings> {
      return request('runtime.settings.update', data)
    },
    updateKeybindings(data: {
      keybindings: KeybindingOverride[]
    }): Promise<{ keybindings: KeybindingOverride[] }> {
      return request('runtime.keybindings.update', data)
    },
    upsertDeviceWorkspace() {
      return cloudConnectionRequired('upsertDeviceWorkspace')
    },
    prepareDeviceWorkspace(
      data: DeviceWorkspacePrepareRequest
    ): Promise<DeviceWorkspacePrepareResponse> {
      return requestWithLocalDevice('runtime.workspaces.prepare', data)
    },
    deleteDeviceWorkspace(
      data: DeleteDeviceWorkspaceRequest
    ): Promise<DeleteDeviceWorkspaceResponse> {
      return requestWithLocalDevice('runtime.workspaces.delete', data)
    },
    getRuntimeTranscript(
      data: RuntimeTranscriptRequest,
      options?: { signal?: AbortSignal }
    ): Promise<RuntimeTranscriptResponse> {
      return requestWithLocalDevice('runtime.tasks.transcript', data, options)
    },
    searchRuntimeTranscript(
      data: RuntimeTranscriptSearchRequest
    ): Promise<RuntimeTranscriptSearchResponse> {
      return requestWithLocalDevice('runtime.tasks.transcript.search', data)
    },
    async searchRuntimeWork(data: RuntimeWorkSearchRequest): Promise<RuntimeWorkSearchResponse> {
      const response: RuntimeWorkSearchResponse = await requestWithLocalDevice(
        'runtime.tasks.search',
        data
      )
      if (transportLabel === 'Cloud') return response
      return {
        items: response.items.map(item => ({
          ...item,
          deviceSource: 'local',
          deviceName: options.resolveDeviceName?.(item.address.deviceId)?.trim() || item.deviceName,
        })),
      }
    },
    searchRuntimeWorkspace(
      data: RuntimeWorkspaceSearchRequest
    ): Promise<RuntimeWorkspaceSearchResponse> {
      return requestWithLocalDevice('runtime.workspace.search', data)
    },
    async revertRuntimeFileChanges(
      data: RuntimeFileChangesRevertRequest
    ): Promise<RuntimeFileChangesRevertResponse> {
      const summary = data.fileChanges
      if (summary.status === 'reverted') {
        return { fileChanges: summary }
      }
      const response = await executeLocalDeviceCommand(
        requestWithLocalDevice,
        {
          deviceId: data.address.deviceId,
          command_key: 'turn_file_changes_revert',
          path: summary.workspace_path,
          args: [summary.artifact_id],
          timeout_seconds: 30,
          max_output_bytes: 5 * 1024 * 1024,
        },
        'Failed to revert runtime file changes'
      )
      const payload = recordValue(response.stdout)
      const status = stringValue(payload.status)
      if (status === 'conflicted' || status === 'artifact_missing') {
        return {
          fileChanges: {
            ...summary,
            status,
          },
        }
      }
      if (payload.success !== true || status !== 'reverted') {
        throw new Error(
          stringValue(payload.error) ?? 'Local executor returned an invalid file changes result'
        )
      }
      return {
        fileChanges: {
          ...summary,
          status: 'reverted',
          reverted_at: new Date().toISOString(),
        },
      }
    },
    async sendRuntimeMessage(data: RuntimeSendRequest): Promise<RuntimeSendResponse> {
      const inputResponse = data.requestUserInputResponse ?? data.request_user_input_response
      const { handoffTarget } = data
      if (handoffTarget && (transportLabel === 'Cloud' || data.action || inputResponse)) {
        return { accepted: false, taskId: data.address.taskId, code: 'handoff_not_allowed' }
      }
      const localDeviceId = await resolveDeviceId(data as unknown as Record<string, unknown>)
      if (data.action === 'pipeline:confirm') {
        return request(
          'runtime.tasks.send',
          { taskId: data.address.taskId, action: data.action, expectedStage: data.expectedStage },
          localDeviceId
        )
      }
      if (inputResponse) {
        // Async answers can resume in a new turn. Keep the caller's visibility and queue policy.
        const { taskId } = data.address
        if (!taskId?.trim()) throw new Error('Runtime task address missing taskId')
        return request(
          'runtime.tasks.send',
          {
            taskId,
            address: { ...data.address, deviceId: localDeviceId, taskId },
            message: data.message,
            requestUserInputResponse: inputResponse,
            ...(data.conversationContext ? { conversationContext: data.conversationContext } : {}),
            ...(data.queueIfBusy !== undefined ? { queueIfBusy: data.queueIfBusy } : {}),
            ...(data.clientUserMessageId ? { clientUserMessageId: data.clientUserMessageId } : {}),
            ...(data.attachmentIds?.length ? { attachmentIds: data.attachmentIds } : {}),
            ...(data.attachments?.length ? { attachments: data.attachments } : {}),
          },
          localDeviceId
        )
      }
      const payload = await prepareRuntimeMessagePayload(data, localDeviceId)
      logLocalIssueRuntimeContext('send-payload-built', data, payload)
      validateRuntimeMessagePayload(payload, 'send')
      if (!handoffTarget) return request('runtime.tasks.send', payload, localDeviceId)

      // Keep desktop model materialization and personal account binding on the send route.
      // Legacy executors require an ordinary task ID before they can admit either kind of send.
      payload.handoffTaskId = payload.taskId
      for (const source of [payload, recordValue(payload.address)]) {
        delete source.taskId
        delete source.task_id
      }
      const response = await request<RuntimeSendResponse>(
        'runtime.tasks.send',
        payload,
        localDeviceId
      )
      if (
        response?.accepted === false ||
        (response && confirmsRuntimeHandoff(response, data.address.taskId, handoffTarget))
      ) {
        return response
      }
      return { accepted: false, taskId: data.address.taskId, code: 'command_recovery_required' }
    },
    async rollbackRuntimeTask(data: RuntimeRollbackRequest): Promise<RuntimeSendResponse> {
      if (data.handoffTarget) {
        return { accepted: false, taskId: data.address.taskId, code: 'handoff_not_allowed' }
      }
      if (
        !resolveRuntimeProvider(runtimeForLocalAddress(data.address, data)).conversationPolicy
          .preparesRollbackPayload
      ) {
        return requestWithLocalDevice('runtime.tasks.rollback', {
          ...data,
          taskId: data.address.taskId,
        })
      }
      const localDeviceId = await resolveDeviceId(data as unknown as Record<string, unknown>)
      const payload = await prepareRuntimeMessagePayload(data, localDeviceId)
      validateRuntimeMessagePayload(payload, 'rollback')
      return request('runtime.tasks.rollback', payload, localDeviceId)
    },
    async compactRuntimeTask(data: RuntimeCompactRequest): Promise<RuntimeSendResponse> {
      if (!usesCodexHistory(data.address)) {
        return requestWithLocalDevice('runtime.tasks.compact', {
          ...data,
          taskId: data.address.taskId,
        })
      }
      const localDeviceId = await resolveDeviceId({ address: data.address })
      const normalizedAddress = normalizeLocalDeviceRecord({ address: data.address }, localDeviceId)
        .address as RuntimeTaskAddress
      // Persisted execution profiles are redacted. Rebuild the selected model
      // with current credentials, just as a continuation or fork does.
      const handle = recordValue(normalizedAddress.runtimeHandle)
      const selection =
        data.modelSelection ?? modelSelectionValue(handle.modelSelection ?? handle.model_selection)
      let modelConfig: Record<string, unknown> | undefined
      if (selection?.modelName) {
        if (
          !(await prepareRuntimeModel({
            deviceId: localDeviceId,
            modelId: selection.modelName,
          }))
        ) {
          throw modelCatalogSyncCancelled()
        }
        modelConfig = await materializeCodexTaskModelConfig(
          selection,
          { ...options, resolveProxy },
          requireLocalCodexCatalog
        )
      }
      return request(
        'runtime.tasks.compact',
        {
          taskId: normalizedAddress.taskId,
          address: normalizedAddress,
          ...(modelConfig ? { modelConfig } : {}),
        },
        localDeviceId
      )
    },
    async requestMcpApp<T = unknown>(data: McpAppRequest): Promise<T> {
      return requestWithLocalDevice<T, McpAppRequest>('runtime.mcp_apps.request', data)
    },
    async cleanRuntimeBackgroundTerminals(
      address: RuntimeTaskAddress
    ): Promise<{ success: boolean; error?: string }> {
      const deviceId = await resolveDeviceId({ address })
      const normalizedAddress = normalizeLocalDeviceRecord({ address }, deviceId)
        .address as RuntimeTaskAddress
      return request(
        'runtime.tasks.background_terminals.clean',
        {
          taskId: normalizedAddress.taskId,
          address: normalizedAddress,
        },
        deviceId
      )
    },
    async guideRuntimeTask(data: RuntimeGuidanceRequest): Promise<RuntimeGuidanceResponse> {
      const localDeviceId = await resolveDeviceId({ address: data.address })
      const normalizedAddress = normalizeLocalDeviceRecord({ address: data.address }, localDeviceId)
        .address as RuntimeTaskAddress
      return request(
        'runtime.tasks.guidance',
        {
          taskId: normalizedAddress.taskId,
          address: normalizedAddress,
          message: data.message,
          ...(data.attachmentIds ? { attachmentIds: data.attachmentIds } : {}),
          ...(data.attachments ? { attachments: data.attachments } : {}),
          ...(data.clientGuidanceId ? { clientGuidanceId: data.clientGuidanceId } : {}),
          ...(data.client_guidance_id ? { client_guidance_id: data.client_guidance_id } : {}),
          ...(data.conversationContext ? { conversationContext: data.conversationContext } : {}),
          ...(data.additionalContext ? { additionalContext: data.additionalContext } : {}),
          ...(data.additional_context ? { additional_context: data.additional_context } : {}),
        },
        localDeviceId
      )
    },
    async interruptAndSendRuntimeMessage(
      data: RuntimeInterruptAndSendRequest
    ): Promise<RuntimeSendResponse> {
      if (data.handoffTarget) {
        return { accepted: false, taskId: data.address.taskId, code: 'handoff_not_allowed' }
      }
      const localDeviceId = await resolveDeviceId(data as unknown as Record<string, unknown>)
      const payload = await prepareRuntimeMessagePayload(data, localDeviceId)
      validateRuntimeMessagePayload(payload, 'interrupt')
      return request('runtime.tasks.interrupt_and_send', payload, localDeviceId)
    },
    controlRuntimeMessageSequence(
      data: RuntimeMessageSequenceRequest
    ): Promise<RuntimeMessageSequenceResult> {
      return requestWithLocalDevice(`runtime.tasks.sequence.${data.action}`, data)
    },
    getRuntimeGoal(data: RuntimeGoalGetRequest): Promise<RuntimeGoalGetResponse> {
      return requestWithLocalDevice('runtime.tasks.goal.get', data)
    },
    setRuntimeGoal(data: RuntimeGoalSetRequest): Promise<RuntimeGoalSetResponse> {
      return requestWithLocalDevice('runtime.tasks.goal.set', data)
    },
    clearRuntimeGoal(data: RuntimeGoalClearRequest): Promise<RuntimeGoalClearResponse> {
      return requestWithLocalDevice('runtime.tasks.goal.clear', data)
    },
    getRuntimeSupervisor(data: RuntimeSupervisorGetRequest): Promise<RuntimeSupervisorResponse> {
      return requestWithLocalDevice('runtime.tasks.supervisor.get', data)
    },
    async setRuntimeSupervisor(
      data: RuntimeSupervisorSetRequest,
      verifyTarget?: (deviceId: string) => Promise<void>
    ): Promise<RuntimeSupervisorResponse> {
      const settings = supervisorRequestParams(data)
      const selection = data.modelSelection
      if (selection?.modelType !== 'runtime') {
        if (verifyTarget)
          return dispatchSupervisor('runtime.tasks.supervisor.set', settings, verifyTarget)
        return requestWithLocalDevice('runtime.tasks.supervisor.set', settings)
      }
      const localDeviceId = await resolveDeviceId({ address: data.address })
      if (
        supervisorModelNeedsCodex(selection) &&
        !(await prepareRuntimeModel({
          deviceId: localDeviceId,
          modelId: selection.modelName,
        }))
      ) {
        throw modelCatalogSyncCancelled()
      }
      const modelConfig = await buildSupervisorRuntimeModelConfig(selection, resolveProxy)
      if (verifyTarget)
        return dispatchSupervisor(
          'runtime.tasks.supervisor.set',
          { ...settings, modelConfig },
          verifyTarget,
          localDeviceId
        )
      const normalizedAddress = normalizeLocalDeviceRecord({ address: data.address }, localDeviceId)
        .address as RuntimeTaskAddress
      return request(
        'runtime.tasks.supervisor.set',
        {
          ...settings,
          address: normalizedAddress,
          modelConfig,
        },
        localDeviceId
      )
    },
    clearRuntimeSupervisor(
      data: RuntimeSupervisorClearRequest
    ): Promise<RuntimeSupervisorResponse> {
      return requestWithLocalDevice('runtime.tasks.supervisor.clear', data)
    },
    runRuntimeSupervisorNow(
      data: RuntimeSupervisorRunNowRequest,
      verifyTarget?: (deviceId: string) => Promise<void>
    ): Promise<RuntimeSupervisorResponse> {
      if (verifyTarget)
        return dispatchSupervisor('runtime.tasks.supervisor.run_now', data, verifyTarget)
      return requestWithLocalDevice('runtime.tasks.supervisor.run_now', data)
    },
    resolveRuntimeSupervisor(
      data: RuntimeSupervisorResolveRequest
    ): Promise<RuntimeSupervisorResponse> {
      return requestWithLocalDevice('runtime.tasks.supervisor.resolve', data)
    },
    listHandoffSegments(
      address: RuntimeTaskAddress,
      options?: HandoffSegmentReadOptions
    ): Promise<RuntimeHandoffSegmentsResponse> {
      return requestWithLocalDevice('runtime.tasks.handoff.segments', {
        ...(options?.activeOnly ? { activeOnly: true } : {}),
        ...(options?.segmentSeqs ? { segmentSeqs: options.segmentSeqs } : {}),
        taskId: address.taskId,
        address,
      })
    },
    async retryHandoffSegment(data: RuntimeHandoffRetryRequest): Promise<RuntimeSendResponse> {
      const deviceId = await resolveDeviceId({ address: data.address })
      const runtime = runtimeForLocalAddress(data.address) ?? getDefaultRuntimeProvider().id
      const handle = data.address.runtimeHandle as
        | {
            modelSelection?: {
              modelName?: string
              modelType?: ModelType | null
              options?: Record<string, string>
            }
            modelOptions?: Record<string, string>
            providerInstanceId?: string
            runtimePermissionProfile?: string
            wegentTeam?: { id?: number }
            executionDeviceId?: string
          }
        | null
        | undefined
      const modelSelection = handle?.modelSelection
      if (
        !(await prepareRuntimeModel({
          deviceId,
          runtime,
          modelId: modelSelection?.modelName ?? undefined,
        }))
      ) {
        throw modelCatalogSyncCancelled()
      }
      const persistedPermissionMode =
        handle?.runtimePermissionProfile === ':read-only'
          ? 'read-only'
          : handle?.runtimePermissionProfile === ':workspace'
            ? 'workspace-write'
            : handle?.runtimePermissionProfile === ':danger-full-access'
              ? 'full-access'
              : undefined
      const modelOptions: Record<string, string> | undefined =
        modelSelection?.options ||
        handle?.modelOptions ||
        handle?.providerInstanceId ||
        persistedPermissionMode
          ? normalizeModelOptionAliases({
              ...(persistedPermissionMode ? { permissionMode: persistedPermissionMode } : {}),
              ...(handle?.modelOptions ?? {}),
              ...(modelSelection?.options ?? {}),
              ...(handle?.providerInstanceId && runtime === 'acp'
                ? { providerInstanceId: handle.providerInstanceId }
                : {}),
            })
          : undefined
      if (modelOptions && runtime !== 'acp') {
        delete modelOptions.providerInstanceId
      }
      const teamId = recordValue(handle?.wegentTeam).id
      const wegentTeamId = typeof teamId === 'number' && teamId > 0 ? teamId : undefined
      const executionDeviceId = await executionDeviceFor(
        {
          wegentTeamId,
          executionDeviceId: stringValue(handle?.executionDeviceId) ?? undefined,
        },
        options
      )
      const materializedExecutionRequest = wegentTeamId
        ? (
            await materializeTeamRuntimeTask(
              {
                schemaVersion: 3,
                wegentTeamId,
                newSession: true,
                deviceId: executionDeviceId ?? deviceId,
                workspacePath: stringValue(data.address.workspacePath) ?? undefined,
                taskId: data.address.taskId,
                runtime: normalizeRuntimeProviderId(runtime),
                message: data.message,
                modelId: modelSelection?.modelName ?? undefined,
                modelType: modelSelection?.modelType ?? undefined,
                modelOptions,
              },
              options.materializeRuntimeTask
            )
          ).payload.executionRequest
        : null
      const executionRequest =
        materializedExecutionRequest ??
        (await buildLocalRuntimeExecutionRequest({
          taskId: data.address.taskId,
          runtime,
          title: data.address.taskId,
          message: data.message,
          turnSeed: createRuntimeTurnSeed(),
          cloudModelGateway: options.cloudModelGateway,
          resolveProxy,
          localDeviceId: deviceId,
          workspacePath: stringValue(data.address.workspacePath),
          workspaceSource: 'local_path',
          ...(modelSelection?.modelName ? { modelId: modelSelection.modelName } : {}),
          ...(modelSelection?.modelType ? { modelType: modelSelection.modelType } : {}),
          ...(modelOptions ? { modelOptions } : {}),
          newSession: true,
          requireLocalCodexCatalog,
          user,
        }))
      return requestWithLocalDevice('runtime.tasks.handoff.retry', {
        taskId: data.address.taskId,
        address: data.address,
        segmentId: data.segmentId,
        expectedFirstTurnId: data.expectedFirstTurnId,
        message: data.message,
        executionRequest,
      })
    },
    openRuntimeWorkspace(data: RuntimeWorkspaceOpenRequest): Promise<RuntimeWorkspaceOpenResponse> {
      return requestWithLocalDevice('runtime.workspaces.open', data)
    },
    upsertLocalRuntimeProject(
      data: RuntimeLocalProjectUpsertRequest
    ): Promise<RuntimeLocalProjectUpsertResponse> {
      return requestWithLocalDevice('runtime.projects.upsert_local', data)
    },
    renameRuntimeWorkspace(
      data: RuntimeWorkspaceRenameRequest
    ): Promise<RuntimeWorkspaceOpenResponse> {
      return requestWithLocalDevice('runtime.workspaces.rename', data)
    },
    removeRuntimeWorkspace(
      data: RuntimeWorkspaceRemoveRequest
    ): Promise<RuntimeWorkspaceOpenResponse> {
      return requestWithLocalDevice('runtime.workspaces.remove', data)
    },
    reorderRuntimeProjects(
      data: RuntimeProjectReorderRequest
    ): Promise<RuntimeSidebarMutationResponse> {
      return requestWithLocalDevice('runtime.sidebar.projects.reorder', data)
    },
    setRuntimeProjectPinned(
      data: RuntimeProjectPinRequest,
      sidebarOptions?: LocalRuntimeSidebarOptions
    ): Promise<RuntimeSidebarMutationResponse> {
      return requestLocalSidebarMutation('runtime.sidebar.projects.pin', data, sidebarOptions)
    },
    setRuntimeProjectAppearance(
      data: RuntimeProjectAppearanceRequest
    ): Promise<RuntimeSidebarMutationResponse> {
      return requestWithLocalDevice('runtime.sidebar.projects.appearance', data)
    },
    syncRuntimeRemoteProjects(
      data: RuntimeRemoteProjectsSyncRequest,
      syncOptions?: LocalRuntimeSidebarOptions
    ): Promise<RuntimeSidebarMutationResponse> {
      return requestLocalSidebarMutation('runtime.sidebar.projects.sync_remote', data, syncOptions)
    },
    activateRuntimeProject(
      data: RuntimeProjectActivateRequest,
      sidebarOptions?: LocalRuntimeSidebarOptions
    ): Promise<RuntimeSidebarMutationResponse> {
      return requestLocalSidebarMutation('runtime.sidebar.projects.activate', data, sidebarOptions)
    },
    reorderRuntimeProjectTasks(
      data: RuntimeProjectTaskReorderRequest
    ): Promise<RuntimeSidebarMutationResponse> {
      return requestWithLocalDevice('runtime.sidebar.tasks.reorder', data)
    },
    setRuntimeTaskPinned(data: RuntimeTaskPinRequest): Promise<RuntimeSidebarMutationResponse> {
      return requestWithLocalDevice('runtime.sidebar.tasks.pin', data)
    },
    getWorktreeCapabilities(
      data: RuntimeWorktreeCapabilitiesRequest
    ): Promise<RuntimeWorktreeCapabilitiesResponse> {
      return requestWithLocalDevice('runtime.worktrees.capabilities', data)
    },
    preflightWorktree(
      data: RuntimeWorktreePreflightRequest
    ): Promise<RuntimeWorktreePreflightResponse> {
      return requestWithLocalDevice('runtime.worktrees.preflight', data)
    },
    getWorktreeSettings(data: { deviceId: string }): Promise<RuntimeWorktreeSettings> {
      return requestWithLocalDevice('runtime.worktrees.settings.get', data)
    },
    updateWorktreeSettings(data: RuntimeWorktreeSettingsPatch): Promise<RuntimeWorktreeSettings> {
      return requestWithLocalDevice('runtime.worktrees.settings.update', data)
    },
    listWorktrees(data: { deviceId: string }): Promise<RuntimeWorktreeListResponse> {
      return requestWithLocalDevice('runtime.worktrees.list', data)
    },
    prepareWorktree(data: RuntimeWorktreePrepareRequest): Promise<RuntimeWorktreeMutationResponse> {
      return requestWithLocalDevice('runtime.worktrees.prepare', data)
    },
    deleteWorktree(data: RuntimeWorktreeDeleteRequest): Promise<RuntimeWorktreeMutationResponse> {
      return requestWithLocalDevice('runtime.worktrees.delete', data)
    },
    restoreWorktree(data: RuntimeWorktreeDeleteRequest): Promise<RuntimeWorktreeMutationResponse> {
      return requestWithLocalDevice('runtime.worktrees.restore', data)
    },
    async getImNotificationSettings() {
      return {
        global: { enabled: false, sessionKey: null, session: null },
        runtimeTaskSubscriptions: [],
      }
    },
    updateGlobalImNotification() {
      return cloudConnectionRequired('updateGlobalImNotification')
    },
    updateImNotificationPresence() {
      return cloudConnectionRequired('updateImNotificationPresence')
    },
    subscribeRuntimeTaskNotifications() {
      return cloudConnectionRequired('subscribeRuntimeTaskNotifications')
    },
    unsubscribeRuntimeTaskNotifications(address: RuntimeTaskAddress) {
      return Promise.resolve({ address, subscribed: false, sessionKeys: [] })
    },
    archiveRuntimeTask(data: RuntimeTaskAddress): Promise<RuntimeTaskArchiveResponse> {
      return archiveConversation(data)
    },
    renameRuntimeTask(data: RuntimeTaskRenameRequest): Promise<RuntimeTaskArchiveResponse> {
      return requestWithLocalDevice('runtime.tasks.rename', data)
    },
    listArchivedConversations(
      data: ArchivedConversationsListRequest = {}
    ): Promise<ArchivedConversationsListResponse> {
      return requestWithLocalDevice('runtime.archived_conversations.list', data)
    },
    archiveConversation,
    archiveProjectConversations(
      data: RuntimeArchiveProjectConversationsRequest
    ): Promise<RuntimeArchivedConversationBulkResponse> {
      return requestWithLocalDevice(
        'runtime.archived_conversations.archive_project',
        normalizeLocalArchiveProjectRequest(data)
      )
    },
    archiveAllConversations(): Promise<RuntimeArchivedConversationBulkResponse> {
      return getDefaultDeviceId().then(deviceId =>
        request('runtime.archived_conversations.archive_all', {}, deviceId)
      )
    },
    unarchiveConversation(data: RuntimeTaskAddress): Promise<RuntimeTaskArchiveResponse> {
      return requestWithLocalDevice('runtime.archived_conversations.unarchive', data)
    },
    deleteArchivedConversation(data: RuntimeTaskAddress): Promise<RuntimeTaskArchiveResponse> {
      return requestWithLocalDevice('runtime.archived_conversations.delete', data)
    },
    deleteArchivedConversationsBulk(
      data: RuntimeArchivedConversationBulkRequest
    ): Promise<RuntimeArchivedConversationBulkResponse> {
      return requestWithLocalDevice('runtime.archived_conversations.delete_bulk', data)
    },
    previewArchivedConversationCleanup(data: RuntimeArchivedConversationBulkRequest) {
      return requestWithLocalDevice('runtime.archived_conversations.cleanup_preview', data)
    },
    cleanupArchivedConversations(data: RuntimeArchivedConversationBulkRequest) {
      return requestWithLocalDevice('runtime.archived_conversations.cleanup', data)
    },
    cancelRuntimeTask(data: RuntimeTaskCancelRequest): Promise<RuntimeTaskCancelResponse> {
      return requestWithLocalDevice('runtime.tasks.cancel', data)
    },
    async createRuntimeTask(
      data: RuntimeTaskCreateRequest,
      beforeDispatch?: () => Promise<void>
    ): Promise<RuntimeTaskCreateResponse> {
      const startedAt = Date.now()
      logRuntimeTaskCreateStage('local-create-started', {
        taskId: data.taskId ?? null,
        deviceId: data.deviceId ?? null,
        runtime: data.runtime,
      })
      const localDeviceId = await resolveDeviceId(data as unknown as Record<string, unknown>)
      const resolvedData = await resolveLocalRuntimeTaskWorkspace(
        options.resolveCloudDeviceId
          ? { ...data, executionDeviceId: await executionDeviceFor(data, options) }
          : data,
        localDeviceId,
        requestWithLocalDevice,
        adaptListResponse
      )
      if (
        !runtimeWorkspacePath(resolvedData) &&
        !usesBackendTeamWorkspace(resolvedData) &&
        !resolvedData.standaloneChatWorkspace &&
        !resolvedData.runtimeProjectKey &&
        !resolvedData.workspaceSourceTask
      ) {
        throw new Error('workspacePath is required')
      }
      logRuntimeTaskCreateStage('local-device-resolved', {
        taskId: resolvedData.taskId ?? null,
        requestedDeviceId: data.deviceId ?? null,
        deviceId: localDeviceId,
        elapsedMs: Date.now() - startedAt,
      })
      if (
        !(await prepareRuntimeModel({
          deviceId: localDeviceId,
          runtime: resolvedData.runtime,
          modelId: resolvedData.modelId,
        }))
      ) {
        throw modelCatalogSyncCancelled()
      }
      logRuntimeTaskCreateStage('local-primary-model-prepared', {
        taskId: resolvedData.taskId ?? null,
        deviceId: localDeviceId,
        modelId: resolvedData.modelId ?? null,
        elapsedMs: Date.now() - startedAt,
      })
      const supervisorSelection = resolvedData.initialSupervisor?.modelSelection
      const supervisorModelId = supervisorSelection?.modelName
      if (
        supervisorModelId &&
        supervisorModelNeedsCodex(supervisorSelection) &&
        !(await prepareRuntimeModel({ deviceId: localDeviceId, modelId: supervisorModelId }))
      ) {
        throw modelCatalogSyncCancelled()
      }
      logRuntimeTaskCreateStage('local-supervisor-model-prepared', {
        taskId: resolvedData.taskId ?? null,
        deviceId: localDeviceId,
        supervisorModelId: supervisorModelId ?? null,
        elapsedMs: Date.now() - startedAt,
      })
      const payload = await createLocalRuntimeTaskPayload(
        resolvedData,
        localDeviceId,
        requestWithLocalDevice,
        options.cloudModelGateway,
        resolveProxy,
        user,
        requireLocalCodexCatalog,
        options.materializeRuntimeTask
      )
      const collaborationDispatchTaskId = stringValue(
        recordValue((data as unknown as Record<string, unknown>).collaborationDispatch).taskId
      )
      delete payload.collaborationDispatch
      const rpcMethod = collaborationDispatchTaskId
        ? 'runtime.collaboration.dispatch'
        : 'runtime.tasks.create'
      const rpcPayload = collaborationDispatchTaskId
        ? {
            dispatchKind: 'collaboration_group',
            dispatchTaskId: collaborationDispatchTaskId,
            managerRuntimeRequest: payload,
          }
        : payload
      logRuntimeTaskCreateStage('local-payload-built', {
        taskId: resolvedData.taskId ?? null,
        deviceId: localDeviceId,
        elapsedMs: Date.now() - startedAt,
      })
      debugLocalRuntimeCreatePayload(resolvedData, payload)
      logLocalIssueRuntimeContext('create-payload-built', resolvedData, payload)
      const executionRequest = recordValue(payload.executionRequest)
      console.info('[Wework] Friendly task title request', {
        taskId: resolvedData.taskId,
        enabled: Boolean(resolvedData.friendlyTitle),
        executionRequestIncluded: Boolean(payload.friendlyTitleExecutionRequest),
        modelId: resolvedData.friendlyTitle?.modelId ?? null,
      })
      console.info('[Wework] Local runtime execution identity', {
        taskId: stringValue(executionRequest.task_id),
        userId: executionRequest.user_id ?? null,
        userName: stringValue(executionRequest.user_name),
      })
      // Fence delivery only after preparation succeeds and before Runtime can accept the task.
      await beforeDispatch?.()
      logRuntimeTaskCreateStage('local-rpc-dispatched', {
        taskId: resolvedData.taskId ?? null,
        deviceId: localDeviceId,
        method: rpcMethod,
        elapsedMs: Date.now() - startedAt,
      })
      const response = await request<Partial<RuntimeTaskCreateResponse>>(
        rpcMethod,
        rpcPayload,
        localDeviceId
      )
      logRuntimeTaskCreateStage('local-rpc-resolved', {
        taskId: resolvedData.taskId ?? null,
        deviceId: localDeviceId,
        elapsedMs: Date.now() - startedAt,
        accepted: response.accepted ?? true,
      })
      const responseRecord = recordValue(response)
      const rejected = response.accepted === false || responseRecord.success === false
      const reportedWorkspacePath =
        stringValue(responseRecord.workspacePath) ?? stringValue(responseRecord.workspace_path)
      const sourceWorkspacePath = stringValue(payload.workspacePath)
      const materializedTeam = Boolean(
        recordValue(recordValue(payload.runtimeHandle).wegentTeam).id
      )
      const workspacePending = materializedTeam && responseRecord.workspacePending === true
      const worktreePrepareFailed =
        materializedTeam &&
        !rejected &&
        !workspacePending &&
        (executionRequest.workspace_source === 'git_worktree' ||
          runtimeWorkspaceSource(resolvedData) === 'git_worktree') &&
        (!reportedWorkspacePath ||
          (sourceWorkspacePath !== null &&
            normalizeRuntimeWorkspacePath(reportedWorkspacePath) ===
              normalizeRuntimeWorkspacePath(sourceWorkspacePath)))
      const workspacePath =
        workspacePending || worktreePrepareFailed
          ? ''
          : (reportedWorkspacePath ??
            sourceWorkspacePath ??
            (rejected ? '' : requiredRuntimeWorkspacePath(resolvedData)))
      const taskId =
        stringValue(responseRecord.taskId) ??
        stringValue(responseRecord.task_id) ??
        stringValue(executionRequest.task_id) ??
        createRuntimeExecutionIds(resolvedData)[0]
      const runtimeHandle = {
        ...recordValue(payload.runtimeHandle),
        ...recordValue(responseRecord.runtimeHandle ?? responseRecord.runtime_handle),
      }
      return {
        ...response,
        accepted: !rejected && !worktreePrepareFailed,
        deviceId: localDeviceId,
        taskId,
        workspacePath,
        runtime: response.runtime ?? resolvedData.runtime,
        ...(worktreePrepareFailed
          ? {
              error:
                response.error ||
                'Git worktree preparation did not return an independent workspacePath',
              errorCode:
                stringValue(responseRecord.errorCode) ??
                stringValue(responseRecord.error_code) ??
                stringValue(responseRecord.code) ??
                'worktree_prepare_failed',
            }
          : {}),
        ...(Object.keys(runtimeHandle).length > 0 ? { runtimeHandle } : {}),
      }
    },
    forceStartRuntimeTask(address: RuntimeTaskAddress): Promise<RuntimeTaskCancelResponse> {
      return requestWithLocalDevice('runtime.tasks.force_start', address)
    },
    reorderQueuedRuntimeTask(
      data: RuntimeTaskQueueReorderRequest
    ): Promise<RuntimeTaskQueueReorderResponse> {
      return requestWithLocalDevice('runtime.tasks.queue.reorder', data)
    },
    async forkRuntimeTask(data: RuntimeTaskForkRequest): Promise<RuntimeTaskForkResponse> {
      if (!data.lastTurnId) return requestWithLocalDevice('runtime.tasks.import_fork', data)
      if (!usesCodexHistory(data.source)) {
        return requestWithLocalDevice('runtime.tasks.fork_at_turn', {
          ...data,
          taskId: data.source.taskId,
        })
      }

      const selection = data.modelSelection
      let modelConfig: Record<string, unknown> | undefined
      if (selection?.modelName) {
        if (
          selection.modelType === 'runtime' &&
          !(await prepareRuntimeModel({
            deviceId: data.target.deviceId,
            modelId: selection.modelName,
          }))
        ) {
          throw modelCatalogSyncCancelled()
        }
        modelConfig = await materializeCodexTaskModelConfig(
          selection,
          { ...options, resolveProxy },
          requireLocalCodexCatalog
        )
      }
      return requestWithLocalDevice('runtime.tasks.fork_at_turn', {
        ...data,
        taskId: data.source.taskId,
        ...(modelConfig ? { modelConfig } : {}),
      })
    },
  }
}

function debugLocalRuntimeCreatePayload(
  request: RuntimeTaskCreateRequest,
  payload: Record<string, unknown>
) {
  if (globalThis.localStorage?.getItem('wework:debug-runtime') !== '1') return
  const executionRequest = recordValue(payload.executionRequest)
  console.debug('[Wework] Local runtime create payload', {
    taskId: request.taskId,
    runtime: request.runtime,
    requestModelOptions: summarizeLocalModelOptions(request.modelOptions),
    payloadModelOptions: summarizeLocalModelOptions(recordValue(payload.modelOptions)),
    payloadCollaborationMode: stringValue(payload.collaborationMode),
    executionRequestCollaborationMode: stringValue(executionRequest.collaborationMode),
    executionRequestModelId: stringValue(recordValue(executionRequest.model_config).model_id),
  })
}

function logLocalIssueRuntimeContext(
  stage: string,
  request: RuntimeTaskCreateRequest | RuntimeSendRequest,
  payload: Record<string, unknown>
) {
  if (request.origin?.type !== 'board_task') return
  const executionRequest = recordValue(payload.executionRequest)
  const executionOrigin = recordValue(executionRequest.origin)
  console.info('[Wework] Issue runtime context trace', {
    stage,
    taskId:
      'address' in request
        ? request.address.taskId
        : (request.taskId ?? stringValue(executionRequest.task_id)),
    deviceId:
      'address' in request ? request.address.deviceId : (request.deviceId ?? payload.deviceId),
    requestCloudProjectId: request.cloudProjectId ?? null,
    requestOriginType: request.origin.type,
    requestLoopItemId: request.origin.loopItemId,
    requestAdditionalContextKeys: Object.keys(request.additionalContext ?? {}).sort(),
    payloadCloudProjectId: stringValue(payload.cloudProjectId),
    payloadOriginType: stringValue(recordValue(payload.origin).type),
    executionCloudProjectId: stringValue(executionRequest.cloudProjectId),
    executionOriginType: stringValue(executionOrigin.type),
    executionLoopItemId: stringValue(executionOrigin.loopItemId),
  })
}

function normalizeLocalAutomationSchedule(
  schedule: Automation['schedule'] | { type: 'one_time'; execute_at: string }
): Automation['schedule'] {
  if (schedule.type !== 'one_time') return schedule
  return {
    type: 'one_time',
    executeAt: 'executeAt' in schedule ? schedule.executeAt : schedule.execute_at,
  }
}

function serializeLocalAutomationSchedule(
  schedule: AutomationMutation['schedule']
): AutomationMutation['schedule'] | { type: 'one_time'; execute_at: string } {
  if (schedule.type !== 'one_time') return schedule
  return { type: 'one_time', execute_at: schedule.executeAt }
}

function withAutomationRunSource(
  run: AutomationRun,
  source: AutomationSource,
  deviceId: string
): AutomationRun {
  return { ...run, source, deviceId: run.deviceId ?? deviceId }
}

export function createAutomationApiFromIpc(
  request: <T>(method: string, params?: Record<string, unknown>, deviceId?: string) => Promise<T>,
  requestWithLocalDevice: RequestWithLocalDevice,
  options: AutomationIpcOptions,
  automationDeviceId = LOCAL_DEVICE_ID,
  source: AutomationSource = 'local'
): NonNullable<WorkbenchServices['automationApi']> {
  const user = options.user ?? LOCAL_USER
  const withSource = (automation: Automation): Automation => ({
    ...automation,
    source,
    sourceDeviceId: options.currentDeviceId?.() ?? automationDeviceId,
    schedule: normalizeLocalAutomationSchedule(automation.schedule),
  })
  const requireLocalCodexCatalog = options.syncConfiguredModelCatalog !== true
  const resolveDeviceId =
    options.resolveDeviceId ??
    (async (data?: Record<string, unknown>) => stringValue(data?.deviceId) ?? LOCAL_DEVICE_ID)
  const adaptListResponse = options.adaptListResponse ?? adaptRuntimeWorkListResponse

  const prepareAutomation = async (data: AutomationMutation) => {
    const request = data.taskRequest
    const localDeviceId = await resolveDeviceId(request as unknown as Record<string, unknown>)
    if (request.standInOwner !== undefined) {
      const savedRequest = { ...request }
      delete savedRequest.runtime
      const continuation = data.continuationPayload as RuntimeSendRequest | null | undefined
      return {
        id: data.id ?? '',
        version: data.version ?? 0,
        name: data.name,
        description: data.description ?? '',
        prompt: data.prompt,
        schedule: serializeLocalAutomationSchedule(data.schedule),
        timezone: data.timezone,
        enabled: data.enabled,
        conversationMode: data.conversationMode,
        notificationPolicy: data.notificationPolicy,
        taskRequest: {
          ...savedRequest,
          schemaVersion: 2,
          deviceId: localDeviceId,
        },
        taskPayload: {},
        continuationPayload: continuation ? { taskId: continuation.address.taskId } : null,
      }
    }
    if (request.runtime === undefined) throw new Error('Automation execution tool is required')
    const taskRequest: RuntimeTaskCreateRequest = {
      ...request,
      schemaVersion: 2,
      deviceId: localDeviceId,
    }
    const resolvedTaskRequest = await resolveLocalRuntimeTaskWorkspace(
      taskRequest,
      localDeviceId,
      requestWithLocalDevice,
      adaptListResponse,
      false
    )
    const continuationRequest =
      data.conversationMode === 'continue_thread' && data.continuationPayload
        ? (data.continuationPayload as unknown as RuntimeSendRequest)
        : null
    const supervisorSelection = taskRequest.initialSupervisor?.modelSelection
    const models = [
      { modelId: taskRequest.modelId, runtime: taskRequest.runtime },
      { modelId: continuationRequest?.modelId, runtime: continuationRequest?.address.runtime },
      ...(supervisorModelNeedsCodex(supervisorSelection)
        ? [
            {
              modelId: supervisorSelection?.modelName,
              runtime: getDefaultRuntimeProvider().id,
            },
          ]
        : []),
    ]
    for (const model of models) {
      if (
        model.modelId &&
        !(await options.prepareRuntimeModel({ deviceId: localDeviceId, ...model }))
      ) {
        throw modelCatalogSyncCancelled()
      }
    }
    const resolveProxy = options.resolveProxy
    const taskPayload = await createLocalRuntimeTaskPayload(
      resolvedTaskRequest,
      localDeviceId,
      requestWithLocalDevice,
      options.cloudModelGateway,
      resolveProxy,
      user,
      requireLocalCodexCatalog
    )
    const continuationPayload = continuationRequest
      ? await createLocalRuntimeSendPayload(
          continuationRequest,
          localDeviceId,
          options.cloudModelGateway,
          resolveProxy,
          user,
          requireLocalCodexCatalog,
          options
        )
      : null
    return {
      id: data.id ?? '',
      version: data.version ?? 0,
      name: data.name,
      description: data.description ?? '',
      prompt: data.prompt,
      schedule: serializeLocalAutomationSchedule(data.schedule),
      timezone: data.timezone,
      enabled: data.enabled,
      conversationMode: data.conversationMode,
      notificationPolicy: data.notificationPolicy,
      taskRequest,
      taskPayload,
      continuationPayload,
    }
  }

  return {
    async listAutomations(): Promise<AutomationListResponse> {
      const response = await request<{ items?: Automation[] }>(
        'runtime.automations.list',
        {},
        automationDeviceId
      )
      return { items: (response.items ?? []).map(withSource) }
    },
    async getAutomation({ id: automationId }) {
      const response = await request<{ automation: Automation }>(
        'runtime.automations.get',
        { automationId },
        automationDeviceId
      )
      return { automation: withSource(response.automation) }
    },
    async createAutomation(data: AutomationMutation) {
      const automation = await prepareAutomation(data)
      const response = await request<{ automation: Automation }>(
        'runtime.automations.create',
        { automation },
        automationDeviceId
      )
      return { automation: withSource(response.automation) }
    },
    async updateAutomation({ id }, data) {
      const automation = await prepareAutomation({ ...data, id })
      const response = await request<{ automation: Automation }>(
        'runtime.automations.update',
        { automation },
        automationDeviceId
      )
      return { automation: withSource(response.automation) }
    },
    deleteAutomation({ id: automationId }) {
      return request<{ deleted: boolean }>(
        'runtime.automations.delete',
        { automationId },
        automationDeviceId
      )
    },
    async toggleAutomation({ id: automationId }, enabled) {
      const response = await request<{ automation: Automation }>(
        'runtime.automations.toggle',
        { automationId, enabled },
        automationDeviceId
      )
      return { automation: withSource(response.automation) }
    },
    async runAutomationNow({ id: automationId }) {
      const response = await request<{ run: AutomationRun | null }>(
        'runtime.automations.run_now',
        { automationId },
        automationDeviceId
      )
      return {
        run: response.run
          ? withAutomationRunSource(
              response.run,
              source,
              await (options.resolveRunDeviceId?.() ?? Promise.resolve(automationDeviceId))
            )
          : null,
      }
    },
    async listAutomationRuns(address): Promise<AutomationRunListResponse> {
      const response = await request<{ items?: AutomationRun[] }>(
        'runtime.automation_runs.list',
        address ? { automationId: address.id } : {},
        automationDeviceId
      )
      const deviceId = await (options.resolveRunDeviceId?.() ?? Promise.resolve(automationDeviceId))
      return {
        items: (response.items ?? []).map(item => withAutomationRunSource(item, source, deviceId)),
      }
    },
  }
}

function summarizeLocalModelOptions(
  modelOptions: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!modelOptions) return {}
  return {
    keys: Object.keys(modelOptions),
    collaborationMode:
      stringValue(modelOptions.collaborationMode) ?? stringValue(modelOptions.collaboration_mode),
    reasoning: stringValue(modelOptions.reasoning),
    summary: stringValue(modelOptions.summary),
    speed: stringValue(modelOptions.speed) ?? stringValue(modelOptions.service_tier),
  }
}

export function createLocalAppServices(
  deps: LocalAppServicesDeps = {}
): WorkbenchServices & { getLocalRuntimeDevice(): Promise<DeviceInfo> } {
  const currentLocalParticipant = deps.user ?? LOCAL_USER
  const localParticipationIdentity = {
    nativeOwnerUserId: 0 as const,
    currentUser: Object.freeze({
      id: currentLocalParticipant.id,
      user_name: currentLocalParticipant.user_name,
    }),
    viewerUserIds: Object.freeze([...new Set([LOCAL_USER.id, currentLocalParticipant.id])]),
  }
  let devicePlugins: { deviceId: string; api: ProjectDevicePluginApi } | undefined
  const projectPluginApi: NonNullable<WorkbenchServices['pluginApi']> = {
    async listPlugins() {
      // Agent configuration must remain local-only. Both app/list and
      // plugin/installed can refresh ChatGPT state and time out together.
      const installed =
        await resolveRuntimeProviderExtension('plugins').listLocalInstalledPluginsFromDisk()
      return buildProjectPluginCatalog(installed).map(plugin => ({
        ...plugin,
        catalogSource: 'local' as const,
      }))
    },
  }
  const available = deps.available ?? deps.ensure ?? getLocalExecutorStatus
  const ensure = deps.ensure ?? ensureLocalExecutorStarted
  const request = deps.request ?? requestLocalExecutor
  const subscribe = deps.subscribe ?? subscribeLocalExecutorEvents
  const readWorkspaceTextFile = deps.readWorkspaceTextFile ?? readLocalWorkspaceTextFile
  const readWorkspaceFileChunk = deps.readWorkspaceFileChunk ?? readLocalWorkspaceFileChunk
  const listWorkspaceEntries = deps.listWorkspaceEntries ?? listLocalWorkspaceEntries
  let lastStatus: LocalExecutorStatus | null = null
  let availablePromise: Promise<LocalExecutorStatus> | null = null
  let ensurePromise: Promise<LocalExecutorStatus> | null = null

  const availableStatus = async () => {
    if (!availablePromise) {
      availablePromise = available()
        .then(status => {
          lastStatus = status
          return status
        })
        .finally(() => {
          availablePromise = null
        })
    }
    return availablePromise
  }

  const ensureStatus = async () => {
    if (!ensurePromise) {
      ensurePromise = ensure()
        .then(async status => {
          lastStatus = status
          reconcileLocalModelCatalogRuntime(status.runtimeInstanceId)
          await reconcilePendingLocalModelCatalog(request, status.runtimeInstanceId)
          return status
        })
        .finally(() => {
          ensurePromise = null
        })
    }
    return ensurePromise
  }
  const resolveProxy: RuntimeProxyResolver = async (targetUrl, codexProviderId) => {
    if (!codexProviderId) return resolveLocalCodexProxyUrl(targetUrl)
    await ensureStatus()
    return resolveLocalCodexProxyUrl(
      await resolveRuntimeProviderExtension('providerProxy').resolveProviderRequestUrl(
        codexProviderId,
        request
      )
    )
  }

  const bootstrapStatus = deps.available || !deps.ensure ? availableStatus : ensureStatus
  const getLocalRuntimeSidebarIdentity = async () => {
    try {
      const status = await (
        deps.available ??
        deps.ensure ??
        (() => ensureLocalExecutorAvailable({ refresh: true }))
      )()
      const identity = localRuntimeSidebarIdentity(status)
      lastStatus = status
      return identity
    } catch (error) {
      if (isInvalidLocalRuntimeIdentityError(error)) lastStatus = null
      throw error
    }
  }
  const getLocalDeviceId = async () => localDeviceIdFromStatus(await bootstrapStatus())
  const getDeviceCommandLocalDeviceId = async () =>
    localDeviceIdFromStatus(lastStatus ?? (await bootstrapStatus()))

  const executeCommand = async (
    deviceId: string,
    data: {
      command_key: string
      path?: string
      cwd?: string
      args?: string[]
      stdin?: string
      env?: Record<string, unknown>
      timeout_seconds?: number
      max_output_bytes?: number
    }
  ) => {
    const startedAt = performance.now()
    const tracePhase = (phase: string) => {
      if (data.command_key !== 'home_dir' && data.command_key !== 'ls_dirs') return
      console.debug('[Wework] Device directory command phase', {
        commandKey: data.command_key,
        phase,
        elapsedMs: Math.round(performance.now() - startedAt),
      })
    }
    try {
      tracePhase('resolve_device')
      const localDeviceId = await getDeviceCommandLocalDeviceId()
      tracePhase('dispatch')
      return await request<DeviceCommandResponse>(
        'device.execute_command',
        normalizeLocalDeviceRecord({ deviceId, ...data }, localDeviceId)
      )
    } finally {
      tracePhase('settled')
    }
  }

  const getLocalRuntimeDevice = async (): Promise<DeviceInfo> => {
    try {
      return localDeviceFromStatus(await bootstrapStatus())
    } catch (error) {
      return localDeviceFromStatus({
        ...localExecutorErrorStatus(error),
        deviceId: localDeviceIdFromStatus(lastStatus),
      })
    }
  }
  const deviceApi: WorkbenchServices['deviceApi'] = {
    async listDevices(options) {
      const device = await getLocalRuntimeDevice()
      if (device.status === 'online' && options?.includeWorktreeCapabilities !== false) {
        try {
          const capabilities = await request<RuntimeWorktreeCapabilitiesResponse>(
            'runtime.worktrees.capabilities',
            { deviceId: device.device_id }
          )
          device.runtime_features = {
            ...(device.runtime_features ?? { schemaVersion: 1 }),
            worktrees: capabilities.runtimeWorktrees,
          }
        } catch (error) {
          device.error = error instanceof Error ? error.message : String(error)
        }
      }
      return [device]
    },
    async getRuntimeSettings(deviceId: string) {
      const settings = await runtimeWorkApi.getRuntimeSettings()
      return {
        device_id: deviceId,
        max_concurrent_tasks: settings.maxConcurrentTasks,
        max_concurrent_stand_in_tasks: settings.maxConcurrentStandInTasks,
        max_concurrent_agent_tasks: settings.maxConcurrentAgentTasks,
        active_tasks: 0,
        queued_tasks: 0,
      }
    },
    async updateRuntimeSettings(
      deviceId: string,
      limits: Parameters<WorkbenchServices['deviceApi']['updateRuntimeSettings']>[1]
    ) {
      const settings = await runtimeWorkApi.updateRuntimeSettings({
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
    async getHomeDirectory(deviceId: string) {
      const response = await executeCommand(deviceId, {
        command_key: 'home_dir',
        timeout_seconds: 10,
        max_output_bytes: 4096,
      })
      assertCommandSuccess(response, 'Failed to resolve home directory')
      return commandText(response)
    },
    async getProjectWorkspaceRoot(deviceId: string) {
      const response = await executeCommand(deviceId, {
        command_key: 'project_workspace_root',
        timeout_seconds: 10,
        max_output_bytes: 4096,
      })
      assertCommandSuccess(response, 'Failed to resolve project directory')
      return commandText(response)
    },
    async listDirectories(deviceId: string, path: string) {
      const response = await executeCommand(deviceId, {
        command_key: 'ls_dirs',
        path,
        timeout_seconds: 15,
        max_output_bytes: 1024 * 64,
      })
      assertCommandSuccess(response, 'Failed to list directories')
      return commandStringList(response)
    },
    async createDirectory(deviceId: string, path: string) {
      const response = await executeCommand(deviceId, {
        command_key: 'mkdir_p',
        args: [path],
        timeout_seconds: 15,
        max_output_bytes: 4096,
      })
      assertCommandSuccess(response, 'Failed to create directory')
    },
    executeCommand,
    upgradeDevice: () => cloudConnectionRequired('upgradeDevice'),
    async listSkills(deviceId: string) {
      const response = await executeCommand(deviceId, {
        command_key: 'ls_skills',
        timeout_seconds: 15,
        max_output_bytes: 1024 * 256,
      })
      assertCommandSuccess(response, 'Failed to list skills')
      return decodeRuntimeSkills(response.stdout)
    },
    async listWorkspaceEntries(_deviceId: string, path: string): Promise<WorkspaceTreeResponse> {
      return listWorkspaceEntries(path)
    },
    async readWorkspaceTextFile(
      _deviceId: string,
      filePath: string
    ): Promise<WorkspaceTextFileResponse> {
      return readWorkspaceTextFile(filePath)
    },
    async readWorkspaceFileChunk(_deviceId: string, filePath: string, offset: number) {
      return readWorkspaceFileChunk(filePath, offset)
    },
    async writeWorkspaceTextFile(
      deviceId: string,
      filePath: string,
      content: string,
      expectedRevision: string
    ) {
      const { parentPath, fileName } = splitAbsoluteWorkspaceFilePath(filePath)
      const response = await executeCommand(deviceId, {
        command_key: 'workspace_write_text_file',
        path: parentPath,
        args: [fileName, expectedRevision],
        stdin: content,
        timeout_seconds: 15,
        max_output_bytes: WORKSPACE_TEXT_FILE_MAX_OUTPUT_BYTES,
      })
      assertCommandSuccess(response, 'Failed to save workspace file')
      return normalizeWorkspaceTextFile(response.stdout, filePath)
    },
  }
  const runtimeWorkApi = createRuntimeWorkApiFromIpc(
    async (method, params, _deviceId, requestOptions) => {
      // IPC owns read readiness; model catalog preparation belongs to execution.
      return requestOptions
        ? request(method, params, undefined, requestOptions)
        : request(method, params)
    },
    getLocalDeviceId,
    {
      cloudModelGateway: deps.cloudModelGateway,
      resolveProxy,
      user: deps.user,
      materializeRuntimeTask: deps.materializeRuntimeTask,
      resolveCloudDeviceId: deps.resolveCloudDeviceId,
      getLocalRuntimeSidebarIdentity,
      resolveDeviceName: id =>
        id === lastStatus?.deviceId ? (lastStatus?.deviceName ?? undefined) : undefined,
      prepareLocalModelCatalog: async () => {
        await ensureStatus()
      },
      localIssueUserIds: localParticipationIdentity.viewerUserIds,
    }
  ) as unknown as NonNullable<WorkbenchServices['runtimeWorkApi']>
  const automationApi = createAutomationApiFromIpc(
    request,
    (method, params, options) =>
      options
        ? request(method, params as Record<string, unknown>, undefined, options)
        : request(method, params as Record<string, unknown>),
    {
      cloudModelGateway: deps.cloudModelGateway,
      resolveProxy,
      user: deps.user,
      prepareRuntimeModel: data => runtimeWorkApi.prepareRuntimeModel(data),
      currentDeviceId: () => localDeviceIdFromStatus(lastStatus),
      // Persisted intent can use the local alias; live navigation/event scopes cannot.
      resolveRunDeviceId: getLocalDeviceId,
    }
  )
  // Model discovery and inventory-only reads carry the same provider descriptors.
  const requestRunnerCatalog = async <T>(
    options?: Record<string, unknown>,
    signal?: AbortSignal,
    transport?: DshExecutorRequestOptions
  ): Promise<T> => {
    const quotaSources = (['antigravity', 'claude_code'] as const).map(id => ({
      id,
      publish: observeLocalQuotaCapability(id, signal),
    }))
    type Catalog = T & { provider_instances?: ManagedProviderInstance[] }
    const catalog = transport
      ? await request<Catalog>('runtime.runner.catalog', options, undefined, transport)
      : await request<Catalog>('runtime.runner.catalog', options)
    if (catalog.provider_instances) {
      for (const { id, publish } of quotaSources) {
        const provider = catalog.provider_instances.find(instance => instance.id === id)
        publish(
          typeof provider?.quota_available === 'boolean'
            ? { available: provider.quota_available, scope: null }
            : null
        )
      }
    }
    return catalog
  }
  // Local project-space identity is the local session user, not the connected
  // cloud account. The approval/creator checks compare against LOCAL_USER, so
  // robots created with the cloud user id would never be approvable locally.
  const readRunnerCatalog = async (inventoryOnly = false) => {
    const catalog = await requestRunnerCatalog<{
      models: RunnerModel[]
      runtimes: RunnerEnvironment['runtimes']
      errors?: string[]
    }>(inventoryOnly ? { inventoryOnly } : undefined)
    return {
      models: inventoryOnly ? [] : catalog.models,
      ...(catalog.runtimes === undefined ? {} : { runtimes: catalog.runtimes }),
      catalog_error: catalog.errors?.join(', ') || null,
    }
  }
  const localRunnerEnvironments = async (
    localProject: CloudProject | Promise<CloudProject> | null,
    inventoryOnly = false
  ): Promise<RunnerEnvironment[]> => {
    const [status, catalog, project] = await Promise.all([
      bootstrapStatus(),
      readRunnerCatalog(inventoryOnly),
      localProject,
    ])
    const device = localDeviceFromStatus(status)
    return [
      {
        id: device.device_id,
        device_key: device.device_id,
        name: device.name,
        owner_type: 'user',
        owner_id: String(LOCAL_USER.id),
        status: device.status === 'online' ? 'online' : 'offline',
        // The local executor owns its projects. Prepared directories are only a cache.
        project_authorized: project?.project_store === 'local',
        ...catalog,
      },
    ]
  }
  const listRunnerEnvironments = (projectId?: string, inventoryOnly = false) =>
    localRunnerEnvironments(
      projectId ? deliveryApi.getCloudProject(projectId) : null,
      inventoryOnly
    )
  const localProjectChatAgentApi = createLocalProjectChatAgentApi(
    request,
    LOCAL_USER.id,
    listRunnerEnvironments,
    deps.listCloudModels,
    projectId => listRunnerEnvironments(projectId, true),
    () => readRunnerCatalog()
  )
  const assignmentRequestWithLocalDevice: RequestWithLocalDevice = (method, data, options) =>
    options
      ? request(method, data as Record<string, unknown>, undefined, options)
      : request(method, data as Record<string, unknown>)
  const assignmentModels = (agent: LocalProjectChatAgent) => {
    const configured =
      (agent.allowedModels?.length ?? 0) > 0
        ? agent.allowedModels!
        : agent.model
          ? [
              {
                name: agent.model,
                type: agent.modelType,
                namespace: agent.modelNamespace,
              },
            ]
          : []
    if (isDefaultLocalAgent(agent) && !agent.modelPolicy && configured.length === 0) {
      throw new Error('请先在项目智能体配置中为当前设备智能体选择可用模型')
    }
    return configured
  }
  const assignmentRuntimePayload = async (
    projectId: string,
    itemId: string,
    agent: LocalProjectChatAgent,
    role: 'direct' | 'manager' | 'member',
    project: CloudProject,
    task: CloudLoopItem,
    group?: NonNullable<CloudProject['collaboration_groups']>[number],
    selectedModel = assignmentModels(agent)[0],
    runnerSelection?: RunnerSelection,
    assignment = createAssignmentRouting(
      () => localRunnerEnvironments(project),
      deps.listCloudModels
    ),
    comment?: { model?: RunnerSelection['model'] | null }
  ) => {
    // A fresh discussion has no conversation to resume. Never substitute the
    // device default for an Issue's user-selected model.
    const inheritedModel =
      !runnerSelection && agent.modelPolicy?.mode === 'user_select' ? comment?.model : undefined
    if (inheritedModel) runnerSelection = { model: inheritedModel }
    const environments = agent.executionPolicy ? await assignment.environments() : []
    let catalog =
      agent.executionPolicy && requiresCloudModelCatalog(agent.modelPolicy, runnerSelection)
        ? await assignment.models()
        : undefined
    let routing: ReturnType<typeof resolveRunnerSelection> | null = null
    if (agent.executionPolicy && agent.modelPolicy) {
      const input = {
        environments,
        cloudModels: catalog?.byKey,
        executionPolicy: agent.executionPolicy,
        modelPolicy: agent.modelPolicy,
        runtime: agent.runtime,
        selection: runnerSelection,
        boundEnvironmentId: task.runner_binding?.environment_id,
        defaultEnvironmentId: getLocalUser().preferences?.default_execution_target,
      }
      try {
        if (comment && agent.modelPolicy.mode === 'user_select' && !runnerSelection?.model)
          throw new Error('RUNNER_MODEL_REQUIRED: select a model for this discussion')
        routing = resolveRunnerSelection(input)
      } catch (error) {
        if (!(error instanceof Error)) throw error
        const staleModel =
          inheritedModel &&
          /^(RUNNER_MODEL_UNAVAILABLE|RUNNER_RUNTIME_MISMATCH):/.test(error.message)
        if (
          !staleModel &&
          (runnerSelection ||
            !/^(RUNNER_SELECTION_REQUIRED|RUNNER_MODEL_REQUIRED|ISSUE_RUNNER_CONFLICT):/.test(
              error.message
            ))
        )
          throw error
        const recovery = error.message.startsWith('ISSUE_RUNNER_CONFLICT:')
        const cloudModels =
          staleModel && !catalog
            ? async () => {
                catalog ??= await assignment.models()
                return catalog.models
              }
            : (catalog?.models ?? [])
        const selection = await assignment
          .select({
            environments,
            cloud_models: cloudModels,
            cloud_only: agent.executionPolicy.mode === 'project_pool',
            runtime: agent.runtime,
            execution_policy:
              task.runner_binding && !recovery
                ? { mode: 'fixed', environment_id: task.runner_binding.environment_id }
                : agent.executionPolicy,
            model_policy: agent.modelPolicy,
            ...(recovery
              ? { recovery_from_environment_id: task.runner_binding?.environment_id }
              : {}),
          })
          .catch(cause => {
            throw recovery ? error : cause
          })
        routing = resolveRunnerSelection({ ...input, cloudModels: catalog?.byKey, selection })
      }
    }
    const preparedEnvironments = Object.entries(project.execution_environment?.devices ?? {})
      .flatMap(([deviceId, state]) => {
        const workspacePath = state.workspace_path?.trim()
        return state.status === 'ready' && workspacePath
          ? [
              {
                deviceId,
                workspacePath,
                preparedAt: state.prepared_at ?? '',
              },
            ]
          : []
      })
      .sort(
        (left, right) =>
          Number(right.deviceId === agent.executionDeviceId) -
            Number(left.deviceId === agent.executionDeviceId) ||
          right.preparedAt.localeCompare(left.preparedAt) ||
          left.deviceId.localeCompare(right.deviceId)
      )
    const candidateDevices =
      routing && new Set(routing.candidates.map(candidate => candidate.device_key))
    const preparedEnvironment = preparedEnvironments.find(
      item => !candidateDevices || candidateDevices.has(item.deviceId)
    )
    const deviceId =
      preparedEnvironment?.deviceId ??
      routing?.candidates[0]?.device_key ??
      (await getLocalDeviceId())
    const workspacePath = preparedEnvironment?.workspacePath
    const environment = routing?.candidates.find(item => item.device_key === deviceId)
    const nativeModel = environment?.models.find(
      item =>
        routing?.model.source !== 'cloud' && runnerModelKey(item) === runnerModelKey(routing!.model)
    )
    const cloudModel =
      routing?.model.source === 'cloud' ? catalog?.byKey.get(runnerModelKey(routing.model)) : null
    // The discovery catalog hides models the admin took offline. Resolve the
    // saved reference through the single-model endpoint so the execution
    // fields (upstream protocol, token limits) come from the current row.
    const nativeModelBinding = nativeModel
      ? resolveRuntimeProvider(nativeModel.runtime).modelPolicy.resolveAssignmentModelBinding(
          nativeModel
        )
      : null
    const instanceId = nativeModelBinding?.providerInstanceId
    const savedCloudModel = await resolveAssignmentCloudModel(
      cloudModel,
      routing?.model.source === 'cloud' ? routing.model.cloud_model : null,
      deps.resolveCloudModel
    )
    const cloudFields = assignmentCloudExecutionFields(savedCloudModel, routing?.model)
    const groupContext = group
      ? [
          `分工名称：${group.name}`,
          group.description ? `分工说明：${group.description}` : '',
          group.instructions ? `协作规则：${group.instructions}` : '',
          project.workflow_definition
            ? `项目流程：${JSON.stringify(project.workflow_definition)}`
            : '',
          `负责人和协作者：${JSON.stringify({ leader: group.leader, members: group.members })}`,
        ]
          .filter(Boolean)
          .join('\n')
      : ''
    const message = [
      `Issue：${task.title}`,
      task.description ? `Issue 描述：\n${task.description}` : '',
      groupContext,
    ]
      .filter(Boolean)
      .join('\n\n')
    const modelId = nativeModel?.local_model_id ?? cloudFields?.modelId ?? selectedModel?.name
    const agentProvider = resolveRuntimeProvider(agent.runtime)
    if (agentProvider.capabilities.requiresExecutorWarmup) await ensureStatus()
    const payload = await createLocalRuntimeTaskPayload(
      {
        runtime: agent.runtime,
        taskId: `${itemId}-${role}-${agent.id}`,
        title: task.title,
        message,
        deviceId,
        workspacePath,
        standaloneChatWorkspace: !workspacePath,
        runtimeProjectName: project.name,
        runtimeWorkspaceRoots: workspacePath ? [workspacePath] : [],
        modelId,
        ...(instanceId ? { providerInstanceId: instanceId } : {}),
        modelOptions: nativeModelBinding?.modelOptions ?? cloudFields?.modelOptions,
        modelType: nativeModel
          ? 'runtime'
          : (cloudFields?.modelType ?? selectedModel?.type ?? null),
        additionalSkills: agent.additionalSkills.map(skill => ({
          name: skill.name,
          namespace: skill.namespace,
          is_public: skill.isPublic,
        })),
        projectInstructions: agent.systemPrompt,
        projectPlugins: agent.plugins,
        cloudProjectId: String(projectId),
        origin: {
          type: 'issue_dispatch',
          cloudProjectId: String(projectId),
          loopItemId: itemId,
          projectStore: 'local',
          dispatchRole: role,
          ...(group ? { collaborationGroupId: group.id } : {}),
        },
        bot: [
          {
            id: agent.id,
            name: agent.displayName || agent.name,
            shell_type: getRuntimeProviderShellType(agent.runtime),
            mcp_servers: agent.mcpServers,
          },
        ],
      },
      deviceId,
      assignmentRequestWithLocalDevice,
      deps.cloudModelGateway,
      resolveProxy,
      deps.user ?? getLocalUser(),
      true,
      deps.materializeRuntimeTask
    )
    return routing
      ? {
          ...payload,
          runnerRouting: {
            ...routing,
            candidates: undefined,
            environment_id: environment!.id,
            account_label: nativeModel?.account_label ?? 'cloud_gateway',
          },
        }
      : payload
  }
  const deliveryApi: LocalProjectSpaceApi = createLocalDeliveryApi(request, {
    async prepareAssignmentExecutionPayload({
      projectId,
      itemId,
      assigneeType,
      assigneeId,
      runnerSelection,
    }) {
      const [project, task] = await Promise.all([
        deliveryApi.getCloudProject(projectId),
        deliveryApi.getLoopItem(itemId, projectId),
      ])
      const projectAgents = await localProjectChatAgentApi.list(String(projectId), {
        forceRefresh: true,
      })
      const workspaceAgents =
        String(projectId) === DEFAULT_WORK_ITEM_PROJECT_ID
          ? []
          : await localProjectChatAgentApi.list(DEFAULT_WORK_ITEM_PROJECT_ID, {
              forceRefresh: true,
            })
      const agents = new Map(workspaceAgents.map(agent => [agent.id, agent]))
      for (const agent of projectAgents) agents.set(agent.id, agent)
      if (assigneeType === 'agent') {
        const agent = agents.get(assigneeId)
        if (!agent || agent.status !== 'active') {
          throw new Error(`Local agent '${assigneeId}' is unavailable`)
        }
        return assignmentRuntimePayload(
          projectId,
          itemId,
          agent,
          'direct',
          project,
          task,
          undefined,
          undefined,
          runnerSelection
        )
      }
      const group = (project.collaboration_groups ?? []).find(
        candidate => candidate.id === assigneeId
      )
      if (!group) throw new Error(`Collaboration group '${assigneeId}' is unavailable`)
      if (group.leader.kind === 'human') return { runnerSelection }
      const assignment = createAssignmentRouting(
        () => localRunnerEnvironments(project),
        deps.listCloudModels
      )
      const memberRuntimeProfiles = await Promise.all(
        Array.from(groupAgentModels(group), async ([memberId, model]) => {
          const agent = agents.get(memberId)
          if (!agent || agent.status !== 'active') {
            throw new Error(`Collaboration member '${memberId}' is unavailable`)
          }
          const member: LocalProjectChatAgent = model
            ? {
                ...agent,
                executionPolicy: agent.executionPolicy ?? {
                  mode: 'fixed',
                  environment_id:
                    agent.executionDeviceId || (await assignment.environments())[0].id,
                },
                modelPolicy: { mode: 'fixed', model },
              }
            : agent
          const routedPayload = member.executionPolicy
            ? await assignmentRuntimePayload(
                projectId,
                itemId,
                member,
                'member',
                project,
                task,
                group,
                undefined,
                model && runnerSelection ? { ...runnerSelection, model } : runnerSelection,
                assignment
              )
            : null
          const modelRuntimeProfiles = routedPayload
            ? [{ modelId: routedPayload.modelId as string, runtimePayload: routedPayload }]
            : await Promise.all(
                assignmentModels(agent).map(async selectedModel => ({
                  modelId: selectedModel.name,
                  runtimePayload: await assignmentRuntimePayload(
                    projectId,
                    itemId,
                    agent,
                    'member',
                    project,
                    task,
                    group,
                    selectedModel
                  ),
                }))
              )
          return {
            memberIds: [memberId],
            agentId: agent.id,
            agentName: agent.displayName || agent.name,
            runtimePayload: modelRuntimeProfiles[0]?.runtimePayload,
            modelRuntimeProfiles,
          }
        })
      )
      const managerRuntimeRequest =
        group.leader.kind === 'agent'
          ? await (async () => {
              const manager = agents.get(group.leader.id)
              if (!manager || manager.status !== 'active') {
                throw new Error(`Collaboration manager '${group.leader.id}' is unavailable`)
              }
              return assignmentRuntimePayload(
                projectId,
                itemId,
                manager,
                'manager',
                project,
                task,
                group,
                undefined,
                runnerSelection,
                assignment
              )
            })()
          : null
      return {
        dispatchKind: 'collaboration_group',
        dispatchTaskId: itemId,
        ...(managerRuntimeRequest ? { managerRuntimeRequest } : {}),
        memberRuntimeProfiles,
      }
    },
  })
  const externalIssueApi = createExternalIssueApi(request)
  const localLoopItemExecutionApi = createLocalLoopItemExecutionApi(request)
  const localProjectChatClient = createLocalProjectChatClient(request, {
    currentUser: localParticipationIdentity.currentUser,
    viewerUserIds: localParticipationIdentity.viewerUserIds,
    async prepareExecution({ projectId, taskId, agentId, text, runnerSelection }) {
      const [project, context, agents] = await Promise.all([
        deliveryApi.getCloudProject(projectId),
        localCommentContext(request, projectId, taskId, agentId),
        localProjectChatAgentApi.list(projectId),
      ])
      const agent = agents.find(item => item.id === agentId && item.status === 'active')
      if (!project || !agent) throw new Error('Project or agent is unavailable')
      const payload = await assignmentRuntimePayload(
        projectId,
        taskId,
        agent,
        'direct',
        project,
        context.task,
        undefined,
        undefined,
        runnerSelection as RunnerSelection | undefined,
        undefined,
        context
      )
      return { ...payload, message: text }
    },
  })
  const aitableApi = createLocalAITableApi(request)
  const dwsApi = createDwsApi(request)
  const teamApi = {
    listTeams: async () => [],
  }
  let rememberedCodexModels: CodexOfficialModel[] = []
  let rememberedCodexAuthConfigured: boolean | null = null
  const modelApi = {
    listModels: async (options?: { cloudOnly?: boolean; signal?: AbortSignal }) => {
      if (options?.cloudOnly) return { data: [] }
      const publishAuth = observeLocalQuotaCapability('codex', options?.signal)
      const traceId = createModelLoadingTrace()
      const started = performance.now()
      logModelLoading(traceId, 'catalog.started')
      // The picker merges this catalog with the cloud one, so a broken local
      // environment (unreadable preferences, an executor that refuses to start)
      // must degrade to "custom local models only" instead of rejecting the
      // whole list and leaving the model selector empty.
      let localCodexSubscriptionEnabled: boolean
      try {
        // Reading the picker must not write catalogs or restart a running provider.
        // Task preparation owns reconciliation before model execution.
        const status = await traceModelLoading(traceId, 'catalog.ensure_status', availableStatus)
        localCodexSubscriptionEnabled =
          resolveRuntimeProviderExtension('lifecycle').isRuntimeFeatureAvailable(
            status.runtimeFeatures
          ) && (await getAppPreferences()).localCodexSubscriptionEnabled
      } catch (error) {
        publishAuth(null)
        console.warn('[Wework] Failed to read the local model environment', error)
        return { data: localRuntimeModels([], null, false) }
      }
      const nativeModels = requestRunnerCatalog<{ models: RunnerModel[] }>(
        { includeCodex: false },
        options?.signal
      ).then(
        catalog => conversationRunnerModels(catalog.models ?? []),
        error => {
          console.warn('[Wework] Failed to read native provider models', error)
          return []
        }
      )
      if (!localCodexSubscriptionEnabled) {
        publishAuth({ available: false, scope: null })
        return { data: [...localRuntimeModels([], null, false), ...(await nativeModels)] }
      }
      let codexOfficialModels: CodexOfficialModel[]
      let codexOfficialError: string | null
      let codexAuthConfigured: boolean
      try {
        const [codexOfficialResult, nextCodexAuthConfigured] = await Promise.all([
          traceModelLoading(traceId, 'catalog.models', () =>
            resolveRuntimeProviderExtension('officialModels').requestOfficialModels(request)
          ).then(
            value => ({ value, error: null }),
            error => ({
              value: null,
              error: error instanceof Error ? error.message : String(error),
            })
          ),
          traceModelLoading(traceId, 'catalog.auth', () =>
            resolveRuntimeProviderExtension('auth')
              .getAuthStatus({ startRuntime: false, request })
              .catch(() => null)
          ).then(status => {
            publishAuth(status?.quota ?? null)
            return status?.error ? null : (status?.exists ?? null)
          }),
        ])
        const listedModels = codexOfficialResult.value
        const catalogError = listedModels ? codexModelCatalogError(listedModels) : null

        if (nextCodexAuthConfigured !== null) {
          rememberedCodexAuthConfigured = nextCodexAuthConfigured
        }
        if (!catalogError && listedModels && listedModels.models.length > 0) {
          rememberedCodexModels = listedModels.models
        }

        codexOfficialModels =
          catalogError || !listedModels ? rememberedCodexModels : listedModels.models
        codexOfficialError =
          rememberedCodexModels.length > 0 ? null : catalogError || codexOfficialResult.error
        const resolvedAuthConfigured = nextCodexAuthConfigured ?? rememberedCodexAuthConfigured
        if (resolvedAuthConfigured === null) {
          codexAuthConfigured = true
          codexOfficialError = codexOfficialError || 'Unable to verify local Codex authentication'
        } else {
          codexAuthConfigured = resolvedAuthConfigured
        }
      } catch (error) {
        codexOfficialModels = rememberedCodexModels
        codexOfficialError = error instanceof Error ? error.message : String(error)
        if (rememberedCodexAuthConfigured === false) {
          codexAuthConfigured = false
        } else {
          codexAuthConfigured = true
          if (rememberedCodexModels.length > 0) {
            codexOfficialError = null
          }
        }
      }
      const data = [
        ...localRuntimeModels(codexOfficialModels, codexOfficialError, codexAuthConfigured),
        ...(await nativeModels),
      ]
      logModelLoading(traceId, 'catalog.finished', {
        elapsedMs: Math.round(performance.now() - started),
        modelCount: data.length,
        officialQueryFailed: codexOfficialError !== null,
      })
      return { data }
    },
  }
  const replyPredictionApi = createReplyPredictionApi(
    async (method, params, signal) => {
      const normalized = normalizeLocalDeviceRecord(params, await getLocalDeviceId())
      signal?.throwIfAborted()
      return request(method, normalized)
    },
    selection =>
      materializeCodexTaskModelConfig(selection, {
        cloudModelGateway: deps.cloudModelGateway,
        resolveProxy,
      })
  )
  const textGenerationApi: NonNullable<WorkbenchServices['textGenerationApi']> = {
    async generateText(data) {
      return cancellableTextGeneration(data.signal, data.timeoutMs, async signal => {
        const prompt = data.prompt.trim()
        if (!prompt) throw new Error('Text generation prompt is required')
        const modelOptions = normalizeModelOptionAliases(data.modelOptions)
        const runtime = textGenerationRuntime(data.modelId, data.modelType, modelOptions)
        if (!runtime) {
          throw new Error(i18n.t('workbench.conversation_provider_text_generation_unavailable'))
        }
        const requiresModelCatalog = supportsRuntimeCapability(runtime, 'requiresModelCatalogReady')
        const deviceId = data.deviceId?.trim() || (await getLocalDeviceId())
        data.onProgress?.('preparing')
        if (
          requiresModelCatalog &&
          !(await runtimeWorkApi.prepareRuntimeModel({ deviceId, modelId: data.modelId }))
        ) {
          throw modelCatalogSyncCancelled()
        }
        signal.throwIfAborted()
        const generationTaskId = `text-generation-${createRuntimeTurnSeed()}`
        const executionRequest = await buildLocalRuntimeExecutionRequest({
          taskId: generationTaskId,
          runtime,
          bot: requiresModelCatalog ? undefined : [],
          title: data.title?.trim() || 'Generate text',
          message: prompt,
          turnSeed: createRuntimeTurnSeed(),
          modelId: data.modelId,
          modelType: data.modelType,
          modelOptions,
          cloudModelGateway: deps.cloudModelGateway,
          resolveProxy,
          localDeviceId: deviceId,
          workspaceSource: 'local_path',
          newSession: true,
          ephemeral: true,
          requireLocalCodexCatalog: requiresModelCatalog,
          user: deps.user ?? getLocalUser(),
        })
        executionRequest.enable_tools = false
        signal.throwIfAborted()
        executionRequest.enable_deep_thinking = false
        if (data.outputSchema) {
          executionRequest.output_schema = data.outputSchema
        }
        data.onProgress?.('generating')
        let receivedDelta = false
        let deltaCount = 0
        let deltaCharacters = 0
        console.debug('[Wework] Text generation stream', {
          event: 'subscribing',
          taskId: generationTaskId,
        })
        const unlisten = data.onDelta
          ? await subscribe(event => {
              if (
                event.event !== 'response.output_text.delta' ||
                String(event.payload.taskId ?? '') !== generationTaskId
              ) {
                return
              }
              const eventData = event.payload.data
              if (!eventData || typeof eventData !== 'object' || Array.isArray(eventData)) return
              const delta = (eventData as Record<string, unknown>).delta
              if (typeof delta === 'string' && delta) {
                receivedDelta = true
                deltaCount += 1
                deltaCharacters += delta.length
                console.debug('[Wework] Text generation stream', {
                  event: 'delta',
                  taskId: generationTaskId,
                  deltaCount,
                  deltaLength: delta.length,
                  totalCharacters: deltaCharacters,
                  sequence: event.sequence,
                })
                data.onDelta?.(delta)
              }
            })
          : undefined
        try {
          const response = await textGenerationRequest(
            signal,
            () => request<{ content?: string }>('runtime.text.generate', { executionRequest }),
            () => request('runtime.text.cancel', { taskId: generationTaskId })
          )
          signal.throwIfAborted()
          const content = response.content?.trim() ?? ''
          if (data.onDelta && content && !receivedDelta) {
            console.debug('[Wework] Text generation stream', {
              event: 'final-content-fallback',
              taskId: generationTaskId,
              contentLength: content.length,
            })
            data.onDelta(content)
          } else {
            console.debug('[Wework] Text generation stream', {
              event: 'completed',
              taskId: generationTaskId,
              deltaCount,
              totalCharacters: deltaCharacters,
              contentLength: content.length,
            })
          }
          return content
        } finally {
          unlisten?.()
        }
      })
    },
  }
  const branchNameApi: NonNullable<WorkbenchServices['branchNameApi']> = {
    async generateBranchName(data) {
      const sourceText = data.sourceText.trim()
      if (!sourceText) {
        throw new Error(i18n.t('workbench.environment_branch_generate_source_required'))
      }
      return textGenerationApi.generateText({
        title: 'Generate Git branch name',
        prompt: [
          'Generate a concise Git branch name for the work described below.',
          'Output only the branch name. Use lowercase ASCII letters, digits, hyphens, and one conventional prefix such as feature/, fix/, refactor/, docs/, test/, or chore/.',
          'Do not use spaces, quotes, punctuation, explanations, or Markdown. Keep it under 48 characters.',
          '',
          `Work: ${sourceText}`,
        ].join('\n'),
        deviceId: data.deviceId,
        modelId: data.modelId,
        modelType: data.modelType,
        modelOptions: data.modelOptions,
      })
    },
  }

  const localCatalog = createRuntimeComposerApi(
    { request: (method, params) => request(method, params) },
    deps.listCloudInstalledPlugins ?? (async () => [])
  )
  const composerCatalogApi: NonNullable<WorkbenchServices['composerCatalogApi']> = {
    async readCatalog(address, forceRefresh, options) {
      const deviceId = await getLocalDeviceId()
      // New workspaces can open with the local alias before discovery completes.
      // Existing tasks must still match the exact executor that owns them.
      const localWorkspace = 'scope' in address && address.deviceId === LOCAL_DEVICE_ID
      if (!localWorkspace && address.deviceId !== deviceId)
        throw new Error(`executor-not-local:${address.deviceId}`)
      return localCatalog.readCatalog({ ...address, deviceId }, forceRefresh, options)
    },
    async readPluginImage(targetDeviceId, path) {
      const deviceId = await getLocalDeviceId()
      if (targetDeviceId !== LOCAL_DEVICE_ID && targetDeviceId !== deviceId)
        throw new Error(`executor-not-local:${targetDeviceId}`)
      return localCatalog.readPluginImage(deviceId, path)
    },
  }

  const services = {
    teamApi,
    localParticipationIdentity,
    localIssueHumanRequestsApi: createLocalIssueHumanRequestsApi(
      request,
      localParticipationIdentity
    ),
    modelApi,
    skillApi: {
      listSkills: async () => [],
      getTeamSkills: async () => ({ skills: [], preload_skills: [] }),
    },
    projectApi: {
      listProjects: async () => ({ items: [] }),
      getProject: () => cloudConnectionRequired('getProject'),
      createProject: () => cloudConnectionRequired('createProject'),
      updateProject: () => cloudConnectionRequired('updateProject'),
      deleteProject: () => cloudConnectionRequired('deleteProject'),
    },
    taskApi: {
      getTurnFileChangesDiff: () => cloudConnectionRequired('getTurnFileChangesDiff'),
      revertTurnFileChanges: () => cloudConnectionRequired('revertTurnFileChanges'),
    },
    deviceApi,
    getLocalRuntimeSidebarIdentity,
    deliveryApi,
    externalIssueApi,
    localProjectChatAgentApi,
    localLoopItemExecutionApi,
    localHarnessModelApi: {
      async resolveLaunch(
        harnessId: LocalHarnessId,
        option: LocalHarnessModelOption | null,
        scope?: string,
        includeContext = true
      ) {
        if (!option) return null
        const registration = await request<HarnessProxyRegistration>(
          'runtime.harness_proxy.register',
          {
            scope: scope?.trim() || `harness:${harnessId}:${crypto.randomUUID()}`,
            upstream: await harnessProxyUpstream(harnessId, option, deps.cloudModelGateway),
          }
        )
        const launch = harnessLaunchThroughMessagesProxy(harnessId, option, registration)
        if (!findHarnessLaunchPolicy(harnessId)?.supportsContextRegistration || !includeContext)
          return launch
        try {
          const context = await request<HarnessContextRegistration>(
            'runtime.harness_context.register',
            {
              scope: 'harness:' + harnessId + ':' + crypto.randomUUID(),
              user: buildHarnessUserContext(
                deps.user ?? getLocalUser(),
                deps.cloudModelGateway ? 'cloud' : 'local'
              ),
              model: buildHarnessModelContext(option),
            }
          )
          return { ...launch, context }
        } catch (error) {
          await request('runtime.harness_proxy.unregister', { token: registration.token }).catch(
            () => undefined
          )
          throw error
        }
      },
      async unregisterProxy(token: string) {
        await request('runtime.harness_proxy.unregister', { token })
      },
      async unregisterContext(token: string) {
        await request('runtime.harness_context.unregister', { token })
      },
    },
    localDecisionRouterApi: {
      async resolveLaunch(scope?: string) {
        // Only the scope is caller-supplied. The upstream URL, the credential,
        // and the model catalogue stay in Executor-controlled configuration.
        const registration = await request<DecisionProxyRegistration>(
          'runtime.decision_proxy.register',
          { scope: scope?.trim() || `decision:${crypto.randomUUID()}` }
        )
        return normalizeDecisionRouterLaunch(registration)
      },
      async unregister(token: string) {
        await request('runtime.decision_proxy.unregister', { token })
      },
    },
    localProjectChatClient,
    aitableApi,
    dwsApi,
    projectSpaceApis: {
      local: deliveryApi,
      defaultLocation: 'local',
    },
    projectSpaceDetailServices: {
      local: {
        deliveryApi,
        projectChatClient: localProjectChatClient,
        projectChatAgentApi: localProjectChatAgentApi,
        localProjectChatAgentApi,
        loopItemExecutionApi: localLoopItemExecutionApi,
        localProjectAutomationApi: createLocalProjectAutomationApi(request, runtimeWorkApi),
        deviceApi,
        modelApi,
        teamApi,
        pluginApi: projectPluginApi,
      },
    },
    runtimeWorkApi,
    standInApi: createStandInExecutorApi(
      (method, payload) =>
        // The open assistant waits for its models; slow background observers must not delay them.
        method === 'runtime.runner.catalog'
          ? requestRunnerCatalog(payload, undefined, { priority: 'foreground' })
          : request(method, payload),
      deps.connectionDependencyPlugins,
      {
        enableConnectionPlugin: async (_deviceId, _providerId, packageName) => {
          await setCoreDshPluginEnabled(packageName, true)
          try {
            const host = getDshExtensionHost()
            if (!host) {
              throw Object.assign(new Error('connection_unavailable'), {
                code: 'connection_unavailable',
              })
            }
            await raceWithTimeout(
              host.backend
                .scope('wework-connection-host')
                .request('activateInstalledPlugin', { packageName }),
              20_000,
              () =>
                Object.assign(new Error('connection_unavailable'), {
                  code: 'connection_unavailable',
                })
            )
            return { success: true }
          } catch (error) {
            try {
              await setCoreDshPluginEnabled(packageName, false)
            } catch (rollbackError) {
              console.warn('[Stand-in] Failed to roll back connection plugin enablement', {
                packageName,
                error: rollbackError,
              })
              if (error instanceof Error) {
                throw Object.assign(new Error(error.message, { cause: error }), error, {
                  rollbackError,
                })
              }
              throw Object.assign(new Error(String(error), { cause: error }), {
                rollbackError,
              })
            }
            throw error
          }
        },
      }
    ),
    composerCatalogApi,
    projectDevicePluginApi(deviceId: string) {
      if (devicePlugins?.deviceId !== deviceId) {
        const api =
          resolveRuntimeProviderExtension('plugins').createLocalProjectDevicePluginApi(deviceId)
        devicePlugins = { deviceId, api }
      }
      return devicePlugins.api
    },
    pluginApi: projectPluginApi,
    branchNameApi,
    textGenerationApi,
    replyPredictionApi,
    automationApi,
    attachmentApi: createLocalAttachmentApi(),
    executorClient: createExecutorClientFromApis({
      transportKind: 'local-ipc',
      deviceApi,
      runtimeWorkApi,
    }),
    userApi: {
      updateCurrentUser: async (data: { preferences?: User['preferences'] }) =>
        saveLocalUserPreferences({
          ...getLocalUser().preferences,
          ...(data.preferences ?? {}),
        }),
      getRuntimeConfig: () => cloudConnectionRequired('getRuntimeConfig'),
      updateRuntimeConfig: () => cloudConnectionRequired('updateRuntimeConfig'),
      getProxyConfig: () => cloudConnectionRequired('getProxyConfig'),
      updateProxyConfig: () => cloudConnectionRequired('updateProxyConfig'),
      uploadRuntimeAuthJson: () => cloudConnectionRequired('uploadRuntimeAuthJson'),
      importRuntimeAuthJson: () => cloudConnectionRequired('importRuntimeAuthJson'),
    },
    chatStream: getRuntimeChatStream(subscribe, request),
    async recoverRuntimeConnections() {
      reconnectDshExecutorEvents()
    },
  } as unknown as WorkbenchServices
  return Object.assign(services, { getLocalRuntimeDevice })
}
import { createLocalIssueHumanRequestsApi } from '@/api/issueHumanRequests'
