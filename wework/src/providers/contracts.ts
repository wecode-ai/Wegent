import type { RuntimeProviderAccounts } from './accountContracts'
import type {
  ModelOptions,
  ModelSelectionConfig,
  RuntimeTaskAddress,
  RuntimeTaskCreateRequest,
  RuntimeTaskSummary,
  UnifiedModel,
} from '@/types/api'
import type { LocalModelCatalogEntry } from '@/features/model-settings/localModelCatalog'
import type { HarnessContextRegistration } from '@/features/harness-apps/harnessContext'
import type { StandInRole } from '@/api/personalStandIn'
import type {
  RunnerModel,
  RunnerModelCatalogEntry,
  RunnerModelIdentity,
  UnifiedAgentRuntime,
} from '@wegent/collaboration'
import type { RuntimeProviderPluginService } from './pluginContracts'

export type RuntimeProviderId = 'codex' | 'claude_code' | 'acp'

export type RuntimeProviderShellType = UnifiedAgentRuntime

export type RuntimePermissionMode = NonNullable<RuntimeTaskCreateRequest['runtimePermissionMode']>

export interface LocalHarnessModelOption {
  key: string
  label: string
  source: 'local' | 'cloud'
  model: UnifiedModel
  options: ModelOptions
}

export interface LocalHarnessModelLaunchConfig {
  modelId: string
  env: Record<string, string>
  proxyToken: string
  baseUrl: string
  context?: HarnessContextRegistration
}

export interface HarnessProxyRegistration {
  token: string
  baseUrl: string
}

export type RuntimeMessageEditPolicy =
  | { kind: 'all' }
  | { kind: 'turn'; turnId: string }
  | { kind: 'none' }

export type RuntimeCompactMode = 'rpc' | 'slash_command' | 'unsupported'

export type RuntimeTextGenerationDecision = 'unsupported' | 'runtime_native' | 'pass'

export interface RuntimeMessageSequencePolicy {
  readonly supported: boolean
  readonly normalOnly: boolean
  readonly showDuringApproval: boolean
}

export const OPENCODE_ACP_PROVIDER_ID = 'acp-opencode'

export interface ConversationToolInstance {
  id: string
  label: string
  runtime: RuntimeProviderId
  available?: boolean
  installed?: boolean
  managed_model_available?: boolean
  use_for_new_chats?: boolean
}

export interface ConversationExecutionTool extends ConversationToolInstance {
  providerAvailable?: boolean
  models: UnifiedModel[]
  selectableModels?: Map<string, UnifiedModel>
  preferredModel: UnifiedModel | null
}

export interface RuntimeProviderCapabilities {
  readonly supportsGoal: boolean
  readonly supportsSupervisor: boolean
  readonly supportsQueuedGuidance: boolean
  readonly supportsParallelLaunch: boolean
  readonly supportsTaskFork: boolean
  readonly supportsReplyPrediction: boolean
  readonly supportsAgentPlugins: boolean
  readonly supportsLazyTurnNavigation: boolean
  readonly requiresExecutorWarmup: boolean
  readonly requiresModelCatalogReady: boolean
  readonly usesProxyResolution: boolean
  readonly isInstanceBound: boolean
  readonly supportsCloudModels: boolean
  readonly supportsBackgroundReview: boolean
  readonly supportsNativeCliFallback: boolean
  readonly supportsCreationProfiles: boolean
}

export interface RuntimeModelSwitchContext {
  activeModel: UnifiedModel | null | undefined
  targetModel: UnifiedModel | null
  activeSelection?: ModelSelectionConfig | null
  activeProviderId?: string | null
  supportsModelProviderSwitch: boolean
  activeRuntime?: string
}

export interface RuntimeConversationReplacementContext {
  boundRuntime: string | undefined
  selectedRuntime: RuntimeProviderId
  selectedModelOptions?: Record<string, string>
  activeModelSelection?: ModelSelectionConfig | null
}

export interface RuntimeModelConfigInput {
  modelName?: string
  modelType?: string | null
  modelOptions?: Record<string, string>
  resolveLocalModelId?: (modelName?: string | null) => string | null
}

export interface RuntimeAssignmentModelBinding {
  providerInstanceId?: string
  modelOptions: Record<string, string>
}

export interface RuntimeTextGenerationInput {
  modelId: string
  modelType?: string | null
  modelOptions: Record<string, string>
  providerModelSelected?: boolean
}

export interface RuntimeProviderModelPolicy {
  readonly waitsForCloudCatalogDefault: boolean
  readonly usesLegacyActiveProviderLookup: boolean
  matchesModel(model: UnifiedModel): boolean
  isManagedRuntimeModel?(model: UnifiedModel): boolean
  isManagedToolModel?(model: UnifiedModel): boolean
  resolveFallbackSelectedModel(activeModel: UnifiedModel | null | undefined): UnifiedModel | null
  resolveExecutionTool(model: UnifiedModel): ConversationToolInstance | null
  resolveToolIdForInstance(instance: ConversationToolInstance): string
  resolveToolIdForTask(
    address?: RuntimeTaskAddress | null,
    summary?: RuntimeTaskSummary | null
  ): string | undefined
  matchesToolId(toolId: string | undefined): boolean
  formatToolLabel(toolId: string): string | undefined
  toolOptionTestId(toolId: string): string
  resolveSavedProvider?(activeSelection?: ModelSelectionConfig | null): string | null
  resolveOptionProviderId?(options?: ModelOptions): string | undefined
  resolveModelProviderId?(model: UnifiedModel): string | undefined
  resolveTelemetryProvider?(weworkModelKind: unknown): string | null
  requiresNewConversationForModelSwitch(context: RuntimeModelSwitchContext): boolean | null
  requiresConversationReplacement(context: RuntimeConversationReplacementContext): boolean
  validateModelSelection?(input: RuntimeModelConfigInput): void
  resolveDelegatedModelName?(input: RuntimeModelConfigInput): string | undefined
  resolveModelConfig(input: RuntimeModelConfigInput): Record<string, unknown> | null
  resolveAssignmentModelBinding(nativeModel: RunnerModel): RuntimeAssignmentModelBinding
  supportsLocalTextGeneration(model: UnifiedModel): boolean
  supportsSupervisorModel(model: UnifiedModel): boolean
  resolveTextGenerationDecision(input: RuntimeTextGenerationInput): RuntimeTextGenerationDecision
  decorateModelControl?(model: UnifiedModel | null): UnifiedModel | null
  resolveProtectedTaskModelName?(
    address: RuntimeTaskAddress,
    task: RuntimeTaskSummary | null
  ): string | undefined
  usesReadOnlyModelBinding?(role: Pick<StandInRole, 'model' | 'taskPermissions'>): boolean
}

export interface RuntimeProviderConversationPolicy {
  readonly compactMode: RuntimeCompactMode
  readonly messageSequence: RuntimeMessageSequencePolicy
  readonly usesLegacyHistory: boolean
  readonly preparesRollbackPayload: boolean
  readonly omitRuntimeInTaskAddress: boolean
  readonly resumesGoalWithContinuationMessage: boolean
  readonly optimisticReplaceOnMessageEdit: boolean
  readonly preloadTurnNavigationOnPartialTranscript: boolean
  resolveMessageEditPolicy(
    task: RuntimeTaskAddress,
    summary: RuntimeTaskSummary | null
  ): RuntimeMessageEditPolicy
  shouldRefreshTranscriptAfterTurn(
    turnId: string,
    outcome: 'succeeded' | 'failed' | 'cancelled'
  ): boolean
  resolveImplicitThreadId(task: RuntimeTaskSummary): string | null
}

export interface StandInCatalogIndexContext {
  byIdentity: Map<string, RunnerModelCatalogEntry>
  bySelection: Map<string, RunnerModelCatalogEntry>
  identityKey(identity: RunnerModelIdentity): string
}

export interface StandInCatalogLookupContext {
  byIdentity: Map<string, RunnerModelCatalogEntry>
  bySelection: Map<string, RunnerModelCatalogEntry>
  identityKey(identity: RunnerModelIdentity): string
}

export interface RuntimeProviderStandInPolicy {
  readonly loadNativeCatalogInitially: boolean
  indexCatalogEntry(entry: RunnerModelCatalogEntry, context: StandInCatalogIndexContext): void
  resolveModelIdentity(
    model: UnifiedModel,
    options: ModelOptions | undefined,
    context: StandInCatalogLookupContext
  ): RunnerModelIdentity | null
  resolveDisplayModel(
    models: UnifiedModel[],
    model: UnifiedModel,
    context: StandInCatalogLookupContext
  ): UnifiedModel
}

export interface AgentRoutingValidationInput {
  executionPolicy?: { mode?: string } | null
  modelPolicy?: {
    mode?: string
    model?: { source?: string | null; runtime?: string | null } | null
  } | null
}

export interface RuntimeProviderRoutingPolicy {
  validateAgentRouting(routing: AgentRoutingValidationInput): boolean
  formatAgentModelLabel(
    model: RunnerModelIdentity,
    selectedModel: RunnerModel | null | undefined,
    fallbackName: string
  ): string
}

export interface HarnessTerminalLaunchInput {
  args: string[]
  persistedNativeSessionId?: string | null
}

export interface HarnessTerminalLaunchSpec {
  args: string[]
  nativeSessionId: string | null
  acceptBypassPermissions: boolean
}

export interface HarnessPermissionModeOption {
  readonly value: string
  readonly labelKey: string
  readonly defaultLabel: string
}

export interface RuntimeProviderHarnessLaunchPolicy {
  readonly genericTitles: readonly string[]
  readonly supportsContextRegistration: boolean
  readonly supportsArchiveSessionButton?: boolean
  readonly permissionModes?: readonly HarnessPermissionModeOption[]
  readonly permissionModeTestId?: string
  normalizePermissionMode(value: unknown): string
  buildLaunchArgs(args: string[], permissionMode: string): string[]
  buildTerminalSessionLaunch?(input: HarnessTerminalLaunchInput): HarnessTerminalLaunchSpec
  buildProxyLaunchConfig(
    option: LocalHarnessModelOption,
    registration: HarnessProxyRegistration
  ): LocalHarnessModelLaunchConfig
  mapRuntimePermissionMode(permissionMode: string | undefined): RuntimePermissionMode
}

export interface RuntimeSubProvider {
  readonly id: string
  readonly label: string
  readonly harnessLaunch?: RuntimeProviderHarnessLaunchPolicy
}

export type LocalExecutorRequest = <T>(
  method: string,
  params?: Record<string, unknown>
) => Promise<T>

export type { RuntimeProviderAccount, RuntimeProviderAccounts } from './accountContracts'

export interface RuntimeProviderLoginStart {
  type: string
  loginId: string
  authUrl: string
}

export interface RuntimeProviderAuthStatus {
  runtime: RuntimeProviderId
  targetPath: string
  exists: boolean
  quota: RuntimeUsageAvailability
  updatedAt: string | null
  sha256: string | null
  catalogScope: string | null
  sizeBytes: number | null
  error: string | null
}

export interface RuntimeProviderAuthService {
  startLogin(request?: LocalExecutorRequest): Promise<RuntimeProviderLoginStart>
  listAccounts(request?: LocalExecutorRequest): Promise<RuntimeProviderAccounts>
  switchAccount(accountId: string, request?: LocalExecutorRequest): Promise<RuntimeProviderAccounts>
  cancelLogin(loginId: string, request?: LocalExecutorRequest): Promise<void>
  getAuthStatus(options?: {
    startRuntime?: boolean
    request?: LocalExecutorRequest
  }): Promise<RuntimeProviderAuthStatus>
  notifyCatalogScopeChanged(): void
}

export type RuntimeOfficialModelProviderType = 'official' | 'provider'

export interface RuntimeOfficialModel {
  id: string
  displayName: string
  modelId: string
  providerId: string
  providerName: string
  providerType: RuntimeOfficialModelProviderType
  providerCurrent: boolean
  description: string | null
  hidden: boolean
  isDefault: boolean
  defaultReasoningEffort: string | null
  supportedReasoningEfforts: string[]
  supportsFastMode: boolean
}

export interface RuntimeOfficialModelProvider {
  id: string
  displayName: string
  type: RuntimeOfficialModelProviderType
  current: boolean
  available: boolean
  error: string | null
  models: RuntimeOfficialModel[]
}

export interface RuntimeOfficialModelList {
  providers: RuntimeOfficialModelProvider[]
  models: RuntimeOfficialModel[]
}

export interface RuntimeModelCatalogOverride {
  slug: string
  baseline: LocalModelCatalogEntry
  effective: LocalModelCatalogEntry
  overridden: boolean
}

export interface RuntimeProviderOfficialModelsService {
  readonly unavailableModelName: string
  resolveBuiltinCatalogModel(catalogModelId?: string): Record<string, unknown> | null
  resolveCatalogModelIdForUpstream(modelIds: Array<string | null | undefined>): string | null
  requestOfficialModels(request?: LocalExecutorRequest): Promise<RuntimeOfficialModelList>
  getOfficialModels(): Promise<RuntimeOfficialModelList>
  getCatalogOverrides(
    slugs: string[],
    request?: LocalExecutorRequest
  ): Promise<RuntimeModelCatalogOverride[]>
  saveCatalogOverride(
    slug: string,
    entry: LocalModelCatalogEntry,
    request?: LocalExecutorRequest
  ): Promise<void>
  deleteCatalogOverride(slug: string, request?: LocalExecutorRequest): Promise<void>
}

export interface RuntimeProviderInstructions {
  instructions: string
  configPath: string | null
}

export interface RuntimeProviderInstructionsService {
  getInstructions(): Promise<RuntimeProviderInstructions>
  saveInstructions(instructions: string): Promise<RuntimeProviderInstructions>
}

export interface RuntimeUsageWindowDisplay {
  id: string
  label: string
  title: string
  value: string
  percent: number | null
  resetsAt: number | null
  hideWhenNull?: boolean
}

export interface RuntimeUsageGroupDisplay {
  id: string
  title: string
  windows: readonly RuntimeUsageWindowDisplay[]
}

export interface RuntimeUsageDisplay {
  status: 'available' | 'none'
  windows: readonly RuntimeUsageWindowDisplay[]
  groups?: readonly RuntimeUsageGroupDisplay[]
  trayTitle: string
  tooltip: string
}

export interface RuntimeUsageAvailability {
  available: boolean
  scope: string | null
}

export interface RuntimeProviderUsageService {
  /** Explicit refresh can join a passive read to apply provider-side changes. */
  readonly promotePendingRead?: boolean
  getUsageAvailability?(): Promise<RuntimeUsageAvailability>
  getUsageDisplay(options: { readOnly: boolean }): Promise<RuntimeUsageDisplay>
  getEmptyUsageDisplay(): RuntimeUsageDisplay
  formatUsageResetTime(resetsAt: number | null, now?: Date, locale?: string): string | null
}

export interface RuntimeTransportOption {
  readonly value: string
  readonly label: string
  readonly testId: string
}

export interface RuntimeProviderSettingsService {
  readonly defaultPersonality: string
  readonly supportedPersonalities: readonly string[]
  readonly supportedTransports: readonly RuntimeTransportOption[]
  getPersonality(): Promise<string>
  savePersonality(personality: string): Promise<string>
  getTransport(): Promise<string>
  saveTransport(transport: string): Promise<void>
}

export interface RuntimeProviderProxyService {
  resolveProviderRequestUrl(
    providerId: string,
    request: <T>(method: string, params: Record<string, unknown>) => Promise<T>
  ): Promise<string>
  resolveConfigProviderId(modelConfig: Record<string, unknown>): string | undefined
  applyRuntimeProxyConfig(
    modelConfig: Record<string, unknown>,
    proxyUrl: string | null
  ): Record<string, unknown>
}

export interface RuntimeRestartResult {
  restarted?: boolean
  requiresConfirmation?: boolean
  activeTaskCount?: number
  pendingRequestCount?: number
}

export interface RuntimeCatalogWriteResult {
  alreadyLoaded?: boolean
}

export interface RuntimeLoadedModelsResult {
  data?: Array<{ id?: string }>
}

export interface RuntimeBundledPluginSyncResult {
  name?: string
  status: 'ready' | 'deferred' | 'failed'
  updated?: boolean
  error?: string
}

export interface RuntimeProviderLifecycleService {
  readonly unavailableErrorCode: string
  readonly unavailableErrorMessage: string
  readonly catalogNotLoadedErrorCode: string
  isRuntimeFeatureAvailable(features: Record<string, unknown> | null | undefined): boolean
  updateRuntimeConfig(
    request: LocalExecutorRequest,
    config: { proxyUrl: string | null }
  ): Promise<void>
  ensureRuntimeStarted(
    request: LocalExecutorRequest
  ): Promise<{ ready: boolean; initializeElapsedMs?: number }>
  restartRuntime(
    request: LocalExecutorRequest,
    options?: {
      ifIdle?: boolean
      force?: boolean
      catalogModelId?: string
      proxyUrl?: string | null
    }
  ): Promise<RuntimeRestartResult>
  writeCustomModelCatalog(
    request: LocalExecutorRequest,
    params: { checkLoaded?: boolean; models: LocalModelCatalogEntry[] }
  ): Promise<RuntimeCatalogWriteResult>
  listLoadedModels(
    request: LocalExecutorRequest,
    params?: { includeHidden?: boolean }
  ): Promise<RuntimeLoadedModelsResult>
  getStreamDebug(request: LocalExecutorRequest): Promise<{ enabled: boolean }>
  setStreamDebug(request: LocalExecutorRequest, enabled: boolean): Promise<{ enabled: boolean }>
  syncBundledPlugin(
    request: LocalExecutorRequest,
    params: { pluginName: string; marketplacePath: string }
  ): Promise<{ status: 'ready' | 'deferred'; updated: boolean }>
  syncBundledPluginBatch(
    request: LocalExecutorRequest,
    params: { pluginNames: string[]; marketplacePath: string }
  ): Promise<RuntimeBundledPluginSyncResult[]>
  reconcileBundledMarketplace(
    request: LocalExecutorRequest,
    params: { marketplaceId: string; source: string }
  ): Promise<{ marketplaceName: string; action: string }>
  failNextModelListForE2E(
    failNext: (method: string, message: string) => Promise<void>,
    message: string
  ): Promise<void>
}

export type ManagedProviderKind = string

export interface ManagedProviderPreset {
  readonly kind: ManagedProviderKind
  readonly label: string
  readonly toolId: string
}

export interface ManagedProviderInstance extends ConversationToolInstance {
  connection_generation?: string
  kind: ManagedProviderKind
  executable?: string
  resolved_executable?: string | null
  args?: string[]
  available: boolean
  quota_available?: boolean
  error?: string
}

export interface ManagedProviderAccountCapabilities {
  readonly connectedStatus: string
  readonly disconnectedStatus: string
  readonly signInLabel: string
  readonly signInAgainLabel: string
  readonly verifyLabel: string
  readonly signInTestId: string
  readonly verifyTestId: string
  readonly formSignInTestId: string
  readonly setupTestId: string
}

export interface ManagedProviderCapabilities {
  readonly editable?: true
  readonly custom?: true
  readonly connectInstalled?: true
  readonly account?: ManagedProviderAccountCapabilities
  readonly connectedStatus?: string
  readonly disconnectedStatus?: string
  readonly connectLabel?: string
}

export interface ManagedProviderSaveInput {
  id?: string
  expectedAppKey?: boolean
  expectedGeneration?: string
  kind: ManagedProviderKind
  label?: string
  executable?: string
  args?: string[]
}

export interface RuntimeProviderInstanceManagementService {
  readonly customKind: ManagedProviderKind
  readonly installedPresets: readonly ManagedProviderPreset[]
  listInstances(
    connectKind?: ManagedProviderKind
  ): Promise<{ device_id?: string; provider_instances?: ManagedProviderInstance[] }>
  accountRequest<T>(params: Record<string, unknown>): Promise<T>
  saveInstance(input: ManagedProviderSaveInput): Promise<ManagedProviderInstance>
  setAntigravityBilling(
    useAppKey: boolean
  ): Promise<'app_key_pending' | 'app_key_unavailable' | undefined>
  removeInstance(id: string, expectedGeneration?: string): Promise<void>
  capabilities(kind: ManagedProviderKind | undefined): ManagedProviderCapabilities
  connectedStatus(kind: ManagedProviderKind): string
  providerLabel(kind: ManagedProviderKind | undefined): string
}

export type ProviderAccountLoginPhase =
  | 'idle'
  | 'cancelling'
  | 'checking_account'
  | 'starting'
  | 'waiting'
  | 'awaiting_code'
  | 'verifying'

export type ProviderAccountLoginError =
  | 'open'
  | 'login'
  | 'submit'
  | 'cancel'
  | 'timeout'
  | 'busy'
  | 'probe'
  | 'configuration'
  | 'verification'
  | 'verification_open'

export interface ProviderAccountLoginSnapshot {
  phase: ProviderAccountLoginPhase
  error: ProviderAccountLoginError | null
  verification: 'opened' | 'not_requested' | null
}

export interface ProviderAccountSession {
  getSnapshot(): ProviderAccountLoginSnapshot
  subscribe(listener: () => void): () => void
  start(executable: string | undefined, signedIn: () => void): Promise<void>
  checkAccount(signInRequired?: () => void): Promise<void>
  submit(code: string): Promise<void>
  cancel(): Promise<void>
}

export interface RuntimeProviderAccountAuthService {
  createAccountSession(kind?: ManagedProviderKind): ProviderAccountSession
}

export interface RuntimeProviderDescriptor {
  readonly id: RuntimeProviderId
  readonly aliases: readonly string[]
  readonly shellType: RuntimeProviderShellType
  readonly label: string
  readonly accentColor: string
  readonly capabilities: RuntimeProviderCapabilities
  readonly subAdapters?: readonly RuntimeSubProvider[]
  readonly harnessLaunch?: RuntimeProviderHarnessLaunchPolicy
}

export interface NativeSessionResponse {
  sessionId: string
  generation?: string
  capabilities: Partial<Record<'list' | 'rename' | 'delete' | 'history' | 'options', boolean>>
  nextCursor?: string
  session?: { title?: string; updatedAt?: string }
  sessions?: { taskId: string; sessionId: string; title?: string; updatedAt?: string }[]
  messages?: [boolean, string][]
  truncated?: boolean
  configOptions?: { name: string; currentValue: string | boolean }[]
  modes?: { currentModeId: string }
}

export interface RuntimeProvider extends RuntimeProviderDescriptor {
  readonly nativeSessions?: (params: Record<string, unknown>) => Promise<NativeSessionResponse>
  readonly modelPolicy: RuntimeProviderModelPolicy
  readonly conversationPolicy: RuntimeProviderConversationPolicy
  readonly standInPolicy: RuntimeProviderStandInPolicy
  readonly routingPolicy: RuntimeProviderRoutingPolicy
  readonly auth?: RuntimeProviderAuthService
  readonly officialModels?: RuntimeProviderOfficialModelsService
  readonly instructions?: RuntimeProviderInstructionsService
  readonly usage?: RuntimeProviderUsageService
  readonly settings?: RuntimeProviderSettingsService
  readonly providerProxy?: RuntimeProviderProxyService
  readonly lifecycle?: RuntimeProviderLifecycleService
  readonly plugins?: RuntimeProviderPluginService
  readonly instanceManagement?: RuntimeProviderInstanceManagementService
  readonly accountAuth?: RuntimeProviderAccountAuthService
}

export type RuntimeProviderExtensionKey =
  | 'harnessLaunch'
  | 'auth'
  | 'officialModels'
  | 'instructions'
  | 'usage'
  | 'settings'
  | 'providerProxy'
  | 'lifecycle'
  | 'plugins'
  | 'instanceManagement'
  | 'accountAuth'
