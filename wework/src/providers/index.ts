import type { StandInRole } from '@/api/personalStandIn'
import type { RuntimeTaskAddress, RuntimeTaskSummary, UnifiedModel } from '@/types/api'
import type {
  ManagedProviderCapabilities,
  RuntimeProvider,
  RuntimeProviderCapabilities,
  RuntimeProviderExtensionKey,
  RuntimeProviderHarnessLaunchPolicy,
  RuntimeProviderId,
  RuntimeProviderShellType,
} from './contracts'
import {
  findRegisteredHarnessLabel,
  findRegisteredHarnessLaunchPolicy,
  findRegisteredRuntimeProvider,
  findRegisteredRuntimeProviderByShell,
  getDefaultRegisteredRuntimeProvider,
  getRegisteredRuntimeProvider,
  listRegisteredRuntimeProviders,
} from './registry'

export { OPENCODE_ACP_PROVIDER_ID } from './contracts'
export { ProjectPluginsUnsupportedError } from './pluginContracts'
export type {
  ConfiguredRuntimeMarketplace,
  CustomMcpConfig,
  CustomMcpEdit,
  CustomMcpList,
  CustomMcpService,
  ExternalContentImportOption,
  ExternalContentImportResult,
  ExternalContentSource,
  LocalPluginImportCompletion,
  LocalPluginImportIssue,
  LocalPluginImportPreview,
  LocalPluginInstallSource,
  PluginDetailReadOptions,
  ProjectDevicePluginApi,
  ProjectPluginRequest,
  RemotePluginCatalogSnapshot,
  RuntimeHomeInitializationSnapshot,
  RuntimeHomeInitializationSource,
  RuntimeHomeMigrationStatus,
  RuntimeLocalMarketplace,
  RuntimeLocalPluginApi,
  RuntimeLocalPluginConfig,
  RuntimeLocalPluginConfigPatch,
  RuntimeLocalPluginsState,
  RuntimeMarketplacePluginVersion,
  RuntimePluginConnectorAuth,
  RuntimeProviderPluginService,
  StandaloneSkill,
} from './pluginContracts'

export type {
  AgentRoutingValidationInput,
  ConversationExecutionTool,
  ConversationToolInstance,
  HarnessPermissionModeOption,
  HarnessProxyRegistration,
  HarnessTerminalLaunchInput,
  HarnessTerminalLaunchSpec,
  LocalExecutorRequest,
  LocalHarnessModelLaunchConfig,
  LocalHarnessModelOption,
  ManagedProviderAccountCapabilities,
  ManagedProviderCapabilities,
  ManagedProviderInstance,
  ManagedProviderKind,
  ManagedProviderPreset,
  ManagedProviderSaveInput,
  ProviderAccountLoginError,
  ProviderAccountLoginPhase,
  ProviderAccountLoginSnapshot,
  ProviderAccountSession,
  RuntimeAssignmentModelBinding,
  RuntimeBundledPluginSyncResult,
  RuntimeCatalogWriteResult,
  RuntimeCompactMode,
  RuntimeConversationReplacementContext,
  RuntimeLoadedModelsResult,
  RuntimeMessageEditPolicy,
  RuntimeMessageSequencePolicy,
  RuntimeModelCatalogOverride,
  RuntimeModelConfigInput,
  RuntimeModelSwitchContext,
  RuntimeOfficialModel,
  RuntimeOfficialModelList,
  RuntimeOfficialModelProvider,
  RuntimeOfficialModelProviderType,
  RuntimePermissionMode,
  RuntimeProvider,
  RuntimeProviderAccount,
  RuntimeProviderAccountAuthService,
  RuntimeProviderAccounts,
  RuntimeProviderAuthService,
  RuntimeProviderAuthStatus,
  RuntimeProviderCapabilities,
  RuntimeProviderConversationPolicy,
  RuntimeProviderExtensionKey,
  RuntimeProviderHarnessLaunchPolicy,
  RuntimeProviderId,
  RuntimeProviderInstanceManagementService,
  RuntimeProviderInstructions,
  RuntimeProviderInstructionsService,
  RuntimeProviderLifecycleService,
  RuntimeProviderLoginStart,
  RuntimeProviderModelPolicy,
  RuntimeProviderOfficialModelsService,
  RuntimeProviderProxyService,
  RuntimeProviderRoutingPolicy,
  RuntimeProviderSettingsService,
  RuntimeProviderShellType,
  RuntimeProviderStandInPolicy,
  RuntimeProviderUsageService,
  RuntimeRestartResult,
  RuntimeSubProvider,
  RuntimeTextGenerationDecision,
  RuntimeTextGenerationInput,
  RuntimeTransportOption,
  RuntimeUsageAvailability,
  RuntimeUsageDisplay,
  RuntimeUsageGroupDisplay,
  RuntimeUsageWindowDisplay,
  StandInCatalogIndexContext,
  StandInCatalogLookupContext,
} from './contracts'

export function listRuntimeProviders(): readonly RuntimeProvider[] {
  return listRegisteredRuntimeProviders()
}

export function providerConnectionIssue(
  error: string | undefined,
  capabilities: ManagedProviderCapabilities
) {
  if (error === 'authentication_required' && !capabilities.account)
    return 'workbench.conversation_provider_sign_in_required'
  if (error === 'executable_not_found' && capabilities.connectInstalled)
    return 'workbench.conversation_provider_not_installed'
}

export function listRuntimeProvidersWith<K extends RuntimeProviderExtensionKey>(
  extension: K
): readonly (RuntimeProvider & Required<Pick<RuntimeProvider, K>>)[] {
  return listRegisteredRuntimeProviders().filter(
    (provider): provider is RuntimeProvider & Required<Pick<RuntimeProvider, K>> =>
      Boolean(provider[extension])
  )
}

export function getDefaultRuntimeProvider(): RuntimeProvider {
  return getDefaultRegisteredRuntimeProvider()
}

export function getRuntimeProvider(id: RuntimeProviderId): RuntimeProvider {
  return getRegisteredRuntimeProvider(id)
}

export function findRuntimeProvider(
  runtime: string | null | undefined
): RuntimeProvider | undefined {
  return findRegisteredRuntimeProvider(runtime)
}

export function resolveRuntimeProvider(runtime: string | null | undefined): RuntimeProvider {
  return findRegisteredRuntimeProvider(runtime) ?? getDefaultRegisteredRuntimeProvider()
}

export function isKnownRuntimeProviderId(value: unknown): value is RuntimeProviderId {
  if (typeof value !== 'string') return false
  const provider = findRegisteredRuntimeProvider(value)
  return provider?.id === value
}

export function normalizeRuntimeProviderId(runtime: string | null | undefined): RuntimeProviderId {
  return resolveRuntimeProvider(runtime).id
}

export function getRuntimeProviderByShell(
  shellType: string | null | undefined
): RuntimeProvider | undefined {
  return findRegisteredRuntimeProviderByShell(shellType)
}

export function getRuntimeProviderLabel(runtime: string | null | undefined): string {
  const provider = findRegisteredRuntimeProvider(runtime)
  return (
    provider?.label ?? (typeof runtime === 'string' ? runtime : getDefaultRuntimeProvider().label)
  )
}

export function getRuntimeProviderShellType(
  runtime: string | null | undefined
): RuntimeProviderShellType {
  return resolveRuntimeProvider(runtime).shellType
}

export function getRuntimeProviderForModel(
  model: UnifiedModel | null | undefined
): RuntimeProvider | undefined {
  if (!model) return undefined
  const byFamily = findRegisteredRuntimeProvider(model.runtime?.family)
  if (byFamily) return byFamily.modelPolicy.matchesModel(model) ? byFamily : undefined
  return listRegisteredRuntimeProviders().find(provider => provider.modelPolicy.matchesModel(model))
}

export function getRuntimeProviderForToolId(
  toolId: string | undefined
): RuntimeProvider | undefined {
  if (!toolId) return undefined
  return listRegisteredRuntimeProviders().find(provider =>
    provider.modelPolicy.matchesToolId(toolId)
  )
}

export function findHarnessLaunchPolicy(
  harnessId: string | null | undefined
): RuntimeProviderHarnessLaunchPolicy | undefined {
  return findRegisteredHarnessLaunchPolicy(harnessId)
}

export function findHarnessLabel(harnessId: string | null | undefined): string | undefined {
  return findRegisteredHarnessLabel(harnessId)
}

export function supportsRuntimeCapability(
  runtime: string | null | undefined,
  capability: keyof RuntimeProviderCapabilities,
  options: { fallbackToDefault?: boolean } = {}
): boolean {
  const provider = options.fallbackToDefault
    ? resolveRuntimeProvider(runtime)
    : findRegisteredRuntimeProvider(runtime)
  return provider ? Boolean(provider.capabilities[capability]) : false
}

export function getRuntimeProviderExtension<K extends RuntimeProviderExtensionKey>(
  runtime: string | null | undefined,
  extension: K
): NonNullable<RuntimeProvider[K]> | undefined {
  const provider = findRegisteredRuntimeProvider(runtime)
  return provider?.[extension] as NonNullable<RuntimeProvider[K]> | undefined
}

export function requireRuntimeProviderExtension<K extends RuntimeProviderExtensionKey>(
  runtime: string | null | undefined,
  extension: K
): NonNullable<RuntimeProvider[K]> {
  const service = getRuntimeProviderExtension(runtime, extension)
  if (!service) {
    throw new Error(`Runtime provider ${runtime ?? 'unknown'} does not support ${extension}`)
  }
  return service
}

export function resolveRuntimeProviderExtension<K extends RuntimeProviderExtensionKey>(
  extension: K,
  preferredRuntime?: string | null
): NonNullable<RuntimeProvider[K]> {
  if (preferredRuntime) {
    const preferred = getRuntimeProviderExtension(preferredRuntime, extension)
    if (preferred) return preferred
  }
  const provider = listRegisteredRuntimeProviders().find(candidate => Boolean(candidate[extension]))
  if (!provider) {
    throw new Error(`No registered runtime provider supports ${extension}`)
  }
  return provider[extension] as NonNullable<RuntimeProvider[K]>
}

const EMPTY_RUNTIME_FIELD: Record<string, never> = Object.freeze({})

export function taskAddressRuntimeField(
  runtime: string | null | undefined
): { runtime: string } | Record<string, never> {
  if (!runtime) return EMPTY_RUNTIME_FIELD
  return resolveRuntimeProvider(runtime).conversationPolicy.omitRuntimeInTaskAddress
    ? EMPTY_RUNTIME_FIELD
    : { runtime }
}

export function resolveProtectedTaskModelName(
  address: RuntimeTaskAddress,
  task: RuntimeTaskSummary | null
): string | undefined {
  const runtime = task?.runtime ?? address.runtime
  return findRegisteredRuntimeProvider(runtime)?.modelPolicy.resolveProtectedTaskModelName?.(
    address,
    task
  )
}

export function usesReadOnlyModelBinding(
  role: Pick<StandInRole, 'model' | 'taskPermissions'>
): boolean {
  const runtime = role.model?.runtime
  return Boolean(
    findRegisteredRuntimeProvider(runtime)?.modelPolicy.usesReadOnlyModelBinding?.(role)
  )
}
