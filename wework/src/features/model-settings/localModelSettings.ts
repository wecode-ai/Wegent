import { resolveRuntimeProviderExtension, type ConversationToolInstance } from '@/providers'
import { getProviderModelConfigs, markProviderModelCatalogReady } from './providerModelState'
import {
  createDefaultLocalModelCatalogEntry,
  type LocalModelCatalogEntry,
} from './localModelCatalog'
import { modelInterfaceToolProfile } from '../../../electron/src/host/model-interface-runtime'
import { isLocalWorkbenchDeviceAlias } from '@/lib/workbench-device'
import type { StandInExecutorApi } from '@/api/standIn'

function builtinCatalogModel(catalogModelId?: string) {
  return resolveRuntimeProviderExtension('officialModels').resolveBuiltinCatalogModel(
    catalogModelId
  )
}

function catalogModelIdForUpstream(modelIds: Array<string | null | undefined>) {
  return resolveRuntimeProviderExtension('officialModels').resolveCatalogModelIdForUpstream(
    modelIds
  )
}

export {
  KIMI_CODING_CONTEXT_WINDOW,
  KIMI_K3_CONTEXT_WINDOW,
  DEEPSEEK_FLASH_MODEL_ID,
  DEEPSEEK_V4_FLASH_MODEL_ID,
  DEEPSEEK_V4_PRO_MODEL_ID,
  DEEPSEEK_V4_CONTEXT_WINDOW,
} from '../../../electron/src/shared/model-provider-profiles'
import {
  KIMI_CODING_CONTEXT_WINDOW,
  KIMI_K3_CONTEXT_WINDOW,
  DEEPSEEK_V4_CONTEXT_WINDOW,
} from '../../../electron/src/shared/model-provider-profiles'

export interface LocalModelConfig {
  id: string
  providerConnectionId?: string
  providerRevision?: string
  providerProfileId?: string
  displayName: string
  group?: string
  modelId: string
  baseUrl: string
  apiFormat: LocalModelApiFormat
  interfaceProtocols?: LocalModelApiFormat[]
  codexToolCompatibility?: LocalModelCodexToolCompatibility
  toolProfile: LocalModelToolProfile
  requestPath?: string
  apiKey?: string
  apiKeyConfigured?: boolean
  contextWindow?: number
  maxOutputTokens?: number
  webSearchMode: LocalModelWebSearchMode
  imageGenerationEnabled: boolean
  visionModelConfigId?: string
  codexCatalogModelId?: string
  catalogEntry?: LocalModelCatalogEntry
  catalogReady: boolean
  catalogPendingRuntimeInstanceId?: string
  enabled: boolean
  updatedAt: string
}

export type LocalModelApiFormat =
  | 'openai-responses'
  | 'openai-chat-completions'
  | 'anthropic-messages'

export type LocalModelWebSearchMode = 'disabled' | 'cached' | 'live'

export type LocalModelToolProfile = 'custom' | 'function' | 'shell'

export type LocalModelCodexToolCompatibility = 'native' | 'standard'

export interface SaveLocalModelConfigInput {
  id?: string | null
  providerProfileId?: string | null
  displayName?: string | null
  group?: string | null
  modelId: string
  baseUrl: string
  apiFormat?: LocalModelApiFormat | null
  codexToolCompatibility?: LocalModelCodexToolCompatibility | null
  toolProfile?: LocalModelToolProfile | null
  requestPath?: string | null
  apiKey?: string | null
  contextWindow?: number | string | null
  maxOutputTokens?: number | string | null
  webSearchMode?: LocalModelWebSearchMode | null
  imageGenerationEnabled?: boolean | null
  visionModelConfigId?: string | null
  codexCatalogModelId?: string | null
  catalogEntry?: LocalModelCatalogEntry | null
  catalogReady?: boolean
  catalogPendingRuntimeInstanceId?: string | null
  enabled?: boolean
}

export type LocalModelSettingsEventConfig = Omit<LocalModelConfig, 'apiKey'> & {
  apiKeyConfigured: boolean
}

export type LocalModelCatalogSnapshot = Pick<LocalModelConfig, 'id' | 'updatedAt'>

export const LOCAL_MODEL_SETTINGS_STORAGE_KEY = 'wework.localModelSettings.v1'
export const LOCAL_MODEL_SETTINGS_CHANGED_EVENT = 'wework:local-model-settings-changed'
export type LocalModelSettingsChange = CustomEvent<{
  configs?: LocalModelSettingsEventConfig[]
  providerDeviceId?: string
  providerKind?: string
  catalogOnly?: boolean
}>

export function notifyLocalCatalogChanged() {
  window.dispatchEvent(
    new CustomEvent(LOCAL_MODEL_SETTINGS_CHANGED_EVENT, { detail: { catalogOnly: true } })
  )
}
export const conversationProviderEvents = new EventTarget()
export type ConversationProviderChange = CustomEvent<{
  deviceId: string
  providerKind?: string
  sourceId?: string
  billingOnly?: boolean
  useAppKey?: boolean
  inventory?: Promise<ConversationToolInstance[] | undefined>
}>

type ReadCatalog = StandInExecutorApi['catalog']
// Each notification shares only its own inventory read across visible panes.
const refreshes = new WeakMap<
  ConversationProviderChange,
  WeakMap<ReadCatalog, ReturnType<ReadCatalog>>
>()

export function readProviderInventory(
  event: ConversationProviderChange | undefined,
  read: ReadCatalog,
  deviceId: string
) {
  if (!event) return read(deviceId, { inventoryOnly: true })
  let reads = refreshes.get(event)
  if (!reads) refreshes.set(event, (reads = new WeakMap()))
  const request =
    reads.get(read) ??
    read(
      deviceId,
      event.detail.billingOnly
        ? { inventoryOnly: true, billingOnly: true }
        : { inventoryOnly: true }
    )
  reads.set(read, request)
  return request
}
export function matchesProviderDevice(deviceId: string | null | undefined, local: string) {
  return Boolean(local && deviceId && (deviceId === local || isLocalWorkbenchDeviceAlias(deviceId)))
}

export function notifyProviderModelsChanged(deviceId: string | undefined, providerKind?: string) {
  window.dispatchEvent(
    new CustomEvent(LOCAL_MODEL_SETTINGS_CHANGED_EVENT, {
      detail: { providerDeviceId: deviceId, providerKind },
    })
  )
}
// Other windows must re-read their own executor, never accept a billing
// decision or executable configuration from another renderer.
export const providerInvalidations =
  typeof window !== 'undefined' && window.BroadcastChannel
    ? new window.BroadcastChannel('wework:conversation-provider-invalidation')
    : null

export function publishProviderChange(detail: ConversationProviderChange['detail']) {
  conversationProviderEvents.dispatchEvent(new CustomEvent('change', { detail }))
  const { deviceId, providerKind } = detail
  const modelsChanged = !detail.billingOnly && detail.useAppKey === undefined
  providerInvalidations?.postMessage({ deviceId, providerKind, modelsChanged })
  if (modelsChanged) notifyProviderModelsChanged(deviceId, providerKind)
}

export function providerArguments(value: string): string[] {
  return value.split(/\r?\n/).filter(argument => argument.length > 0)
}

if (providerInvalidations) {
  providerInvalidations.onmessage = ({ data }) => {
    if (typeof data?.deviceId !== 'string' || !data.deviceId) return
    conversationProviderEvents.dispatchEvent(
      new CustomEvent('change', {
        detail: { deviceId: data.deviceId, billingOnly: data.modelsChanged === false },
      })
    )
    if (data.modelsChanged === true) notifyProviderModelsChanged(data.deviceId, data.providerKind)
  }
}
export const LOCAL_MODEL_NAME_PREFIX = 'local-model:'
export const DEFAULT_LOCAL_MODEL_REQUEST_PATH = '/responses'
export const DEFAULT_LOCAL_MODEL_CHAT_COMPLETIONS_REQUEST_PATH = '/chat/completions'
export const DEFAULT_LOCAL_MODEL_ANTHROPIC_MESSAGES_REQUEST_PATH = '/v1/messages'

export function defaultLocalModelRequestPath(apiFormat: LocalModelApiFormat): string {
  if (apiFormat === 'openai-chat-completions') {
    return DEFAULT_LOCAL_MODEL_CHAT_COMPLETIONS_REQUEST_PATH
  }
  if (apiFormat === 'anthropic-messages') {
    return DEFAULT_LOCAL_MODEL_ANTHROPIC_MESSAGES_REQUEST_PATH
  }
  return DEFAULT_LOCAL_MODEL_REQUEST_PATH
}

export function normalizeLocalModelApiFormat(value?: string | null): LocalModelApiFormat {
  return value === 'openai-chat-completions' || value === 'anthropic-messages'
    ? value
    : 'openai-responses'
}

export function normalizeLocalModelCodexToolCompatibility(
  value: string | null | undefined,
  apiFormat: LocalModelApiFormat
): LocalModelCodexToolCompatibility {
  if (apiFormat !== 'openai-responses') return 'standard'
  return value === 'native' ? 'native' : 'standard'
}

export function defaultLocalModelToolProfile(
  apiFormat: LocalModelApiFormat
): LocalModelToolProfile {
  return modelInterfaceToolProfile({ apiFormat })
}

export function normalizeLocalModelToolProfile(
  value: string | null | undefined,
  apiFormat: LocalModelApiFormat
): LocalModelToolProfile {
  return modelInterfaceToolProfile({ apiFormat, toolProfile: value })
}

function validateLocalModelToolProfile(
  toolProfile: LocalModelToolProfile,
  apiFormat: LocalModelApiFormat
): void {
  if (toolProfile === 'custom' && apiFormat !== 'openai-responses') {
    throw new Error('Native custom tools require the OpenAI Responses API format')
  }
}

function readStoredConfigs(): LocalModelConfig[] {
  try {
    const raw = globalThis.localStorage?.getItem(LOCAL_MODEL_SETTINGS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isLocalModelConfig).map(normalizeStoredLocalModelConfig)
  } catch {
    return []
  }
}

function isLocalModelConfig(value: unknown): value is LocalModelConfig {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.id === 'string' &&
    (record.providerProfileId === undefined || typeof record.providerProfileId === 'string') &&
    typeof record.displayName === 'string' &&
    (record.group === undefined || typeof record.group === 'string') &&
    typeof record.modelId === 'string' &&
    typeof record.baseUrl === 'string' &&
    (record.apiFormat === undefined ||
      record.apiFormat === 'openai-responses' ||
      record.apiFormat === 'openai-chat-completions' ||
      record.apiFormat === 'anthropic-messages') &&
    (record.codexToolCompatibility === undefined ||
      record.codexToolCompatibility === 'native' ||
      record.codexToolCompatibility === 'standard') &&
    (record.toolProfile === undefined ||
      record.toolProfile === 'custom' ||
      record.toolProfile === 'function' ||
      record.toolProfile === 'shell') &&
    (record.apiKeyConfigured === undefined || typeof record.apiKeyConfigured === 'boolean') &&
    (record.requestPath === undefined || typeof record.requestPath === 'string') &&
    (record.requestUrlMode === undefined ||
      record.requestUrlMode === 'responses_path' ||
      record.requestUrlMode === 'custom_url') &&
    typeof record.enabled === 'boolean' &&
    typeof record.updatedAt === 'string' &&
    (record.apiKey === undefined || typeof record.apiKey === 'string') &&
    (record.contextWindow === undefined ||
      (typeof record.contextWindow === 'number' &&
        Number.isInteger(record.contextWindow) &&
        record.contextWindow > 0)) &&
    (record.maxOutputTokens === undefined ||
      (typeof record.maxOutputTokens === 'number' &&
        Number.isSafeInteger(record.maxOutputTokens) &&
        record.maxOutputTokens > 0)) &&
    (record.webSearchMode === undefined ||
      record.webSearchMode === 'disabled' ||
      record.webSearchMode === 'cached' ||
      record.webSearchMode === 'live') &&
    (record.imageGenerationEnabled === undefined ||
      typeof record.imageGenerationEnabled === 'boolean') &&
    (record.visionModelConfigId === undefined || typeof record.visionModelConfigId === 'string') &&
    (record.codexCatalogModelId === undefined || typeof record.codexCatalogModelId === 'string') &&
    (record.catalogEntry === undefined ||
      (typeof record.catalogEntry === 'object' &&
        record.catalogEntry !== null &&
        !Array.isArray(record.catalogEntry))) &&
    (record.catalogReady === undefined || typeof record.catalogReady === 'boolean') &&
    (record.catalogPendingRuntimeInstanceId === undefined ||
      typeof record.catalogPendingRuntimeInstanceId === 'string')
  )
}

function normalizeStoredLocalModelConfig(config: LocalModelConfig): LocalModelConfig {
  const legacyConfig = config as LocalModelConfig & { requestUrlMode?: string }
  const providerProfileId =
    legacyConfig.providerProfileId === 'minimax' &&
    legacyConfig.baseUrl.replace(/\/+$/, '') === 'https://api.minimax.io/anthropic'
      ? 'minimax-global'
      : legacyConfig.providerProfileId
  const storedApiFormat = normalizeLocalModelApiFormat(legacyConfig.apiFormat)
  const deepSeekResponsesCatalogModelId = catalogModelIdForUpstream([legacyConfig.modelId])
  const migrateDeepSeekResponses =
    legacyConfig.providerProfileId === 'deepseek' &&
    deepSeekResponsesCatalogModelId !== null &&
    legacyConfig.baseUrl.replace(/\/+$/, '') === 'https://api.deepseek.com' &&
    storedApiFormat === 'openai-chat-completions' &&
    normalizeLocalModelRequestPath(legacyConfig.requestPath, storedApiFormat) ===
      DEFAULT_LOCAL_MODEL_CHAT_COMPLETIONS_REQUEST_PATH
  const apiFormat = migrateDeepSeekResponses ? 'openai-responses' : storedApiFormat
  const preferredRequestPath = migrateDeepSeekResponses
    ? DEFAULT_LOCAL_MODEL_REQUEST_PATH
    : legacyConfig.requestPath
  const splitUrl =
    legacyConfig.requestUrlMode === 'custom_url'
      ? splitLocalModelRequestUrl(legacyConfig.baseUrl, preferredRequestPath, apiFormat)
      : {
          baseUrl: legacyConfig.baseUrl,
          requestPath: normalizeLocalModelRequestPath(preferredRequestPath, apiFormat),
        }
  const isCustomProvider = (providerProfileId ?? 'custom') === 'custom'
  const catalogEntry =
    legacyConfig.catalogEntry ??
    (isCustomProvider
      ? createDefaultLocalModelCatalogEntry({
          id: legacyConfig.id,
          displayName: legacyConfig.displayName,
          toolProfile: normalizeLocalModelToolProfile(legacyConfig.toolProfile, apiFormat),
          contextWindow: legacyConfig.contextWindow,
        })
      : undefined)
  const needsCatalogMigration = isCustomProvider && !legacyConfig.catalogEntry
  const isKimiOpenPlatformK3 = providerProfileId === 'kimi' && legacyConfig.modelId === 'kimi-k3'
  const providerCatalogModelId = isCustomProvider
    ? undefined
    : (catalogModelIdForUpstream([legacyConfig.modelId]) ?? undefined)
  const providerCatalogContextWindow = providerCatalogModelId
    ? builtinCatalogModel(providerCatalogModelId)?.context_window
    : undefined
  const providerContextWindow = isKimiOpenPlatformK3
    ? KIMI_K3_CONTEXT_WINDOW
    : providerProfileId === 'kimi-coding' && providerCatalogModelId
      ? KIMI_CODING_CONTEXT_WINDOW
      : providerProfileId === 'deepseek' && providerCatalogModelId
        ? typeof providerCatalogContextWindow === 'number' && providerCatalogContextWindow > 0
          ? providerCatalogContextWindow
          : DEEPSEEK_V4_CONTEXT_WINDOW
        : undefined
  const nextConfig: LocalModelConfig = {
    id: legacyConfig.id,
    ...(providerProfileId ? { providerProfileId } : {}),
    displayName: legacyConfig.displayName,
    ...(legacyConfig.group ? { group: legacyConfig.group } : {}),
    modelId: legacyConfig.modelId,
    baseUrl: legacyConfig.baseUrl,
    apiFormat,
    codexToolCompatibility: normalizeLocalModelCodexToolCompatibility(
      legacyConfig.codexToolCompatibility,
      apiFormat
    ),
    toolProfile: modelInterfaceToolProfile({
      apiFormat,
      providerProfileId,
      toolProfile: legacyConfig.toolProfile,
    }),
    ...(legacyConfig.apiKey ? { apiKey: legacyConfig.apiKey } : {}),
    apiKeyConfigured: legacyConfig.apiKeyConfigured ?? Boolean(legacyConfig.apiKey),
    ...(providerContextWindow
      ? { contextWindow: providerContextWindow }
      : legacyConfig.contextWindow
        ? { contextWindow: legacyConfig.contextWindow }
        : {}),
    ...(legacyConfig.maxOutputTokens ? { maxOutputTokens: legacyConfig.maxOutputTokens } : {}),
    webSearchMode: migrateDeepSeekResponses
      ? 'live'
      : normalizeLocalModelWebSearchMode(legacyConfig.webSearchMode),
    imageGenerationEnabled: normalizeLocalModelImageGenerationEnabled(
      legacyConfig.imageGenerationEnabled
    ),
    ...(legacyConfig.visionModelConfigId
      ? { visionModelConfigId: legacyConfig.visionModelConfigId }
      : {}),
    ...(legacyConfig.codexCatalogModelId ||
    providerCatalogModelId ||
    typeof catalogEntry?.slug === 'string'
      ? {
          codexCatalogModelId:
            legacyConfig.codexCatalogModelId ||
            providerCatalogModelId ||
            (catalogEntry?.slug as string),
        }
      : {}),
    ...(catalogEntry ? { catalogEntry } : {}),
    catalogReady: legacyConfig.catalogReady ?? !needsCatalogMigration,
    ...(legacyConfig.catalogPendingRuntimeInstanceId
      ? { catalogPendingRuntimeInstanceId: legacyConfig.catalogPendingRuntimeInstanceId }
      : {}),
    enabled: legacyConfig.enabled,
    updatedAt: legacyConfig.updatedAt,
  }
  return {
    ...nextConfig,
    baseUrl: splitUrl.baseUrl,
    requestPath: normalizeLocalModelRequestPath(splitUrl.requestPath, apiFormat),
  }
}

function writeStoredConfigs(configs: LocalModelConfig[]): void {
  globalThis.localStorage?.setItem(LOCAL_MODEL_SETTINGS_STORAGE_KEY, JSON.stringify(configs))
  dispatchChanged(configs)
}

function dispatchChanged(configs: LocalModelConfig[]): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent(LOCAL_MODEL_SETTINGS_CHANGED_EVENT, {
      detail: { configs: configs.map(redactLocalModelConfig) },
    })
  )
}

function redactLocalModelConfig(config: LocalModelConfig): LocalModelSettingsEventConfig {
  const { apiKey, ...publicConfig } = config
  return {
    ...publicConfig,
    apiKeyConfigured: Boolean(apiKey),
  }
}

export function normalizeLocalModelBaseUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('Model URL is required')
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Model URL must be a valid HTTP URL')
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Model URL must be a valid HTTP URL')
  }

  return trimmed
}

export function normalizeLocalModelRequestPath(
  value?: string | null,
  apiFormat: LocalModelApiFormat = 'openai-responses'
): string {
  const defaultPath = defaultLocalModelRequestPath(apiFormat)
  const trimmed = value?.trim() || defaultPath
  const withoutTrailingSlash = trimmed.replace(/\/+$/, '')
  const path = withoutTrailingSlash.startsWith('/')
    ? withoutTrailingSlash
    : `/${withoutTrailingSlash}`
  return path || defaultPath
}

export function buildLocalModelRequestUrl(
  baseUrl: string,
  requestPath?: string | null,
  apiFormat: LocalModelApiFormat = 'openai-responses'
): string {
  const splitUrl = splitLocalModelRequestUrl(baseUrl, requestPath, apiFormat)
  return `${normalizeLocalModelBaseUrl(splitUrl.baseUrl)}${normalizeLocalModelRequestPath(
    splitUrl.requestPath,
    apiFormat
  )}`
}

/** Provider files store a base prefix, never an inferred complete request URL. */
export function localModelConfigRequestUrl(config: LocalModelConfig): string {
  if (config.providerConnectionId) {
    return `${normalizeLocalModelBaseUrl(config.baseUrl)}${normalizeLocalModelRequestPath(
      config.requestPath,
      config.apiFormat
    )}`
  }
  return buildLocalModelRequestUrl(config.baseUrl, config.requestPath, config.apiFormat)
}

export function splitLocalModelRequestUrl(
  value: string,
  preferredPath?: string | null,
  apiFormat: LocalModelApiFormat = 'openai-responses'
): { baseUrl: string; requestPath: string } {
  const requestPath = normalizeLocalModelRequestPath(preferredPath, apiFormat)
  const trimmed = value.trim().replace(/\/+$/, '')
  if (!trimmed) return { baseUrl: '', requestPath }

  const lowerTrimmed = trimmed.toLowerCase()
  const lowerRequestPath = requestPath.toLowerCase()
  if (lowerTrimmed.endsWith(lowerRequestPath)) {
    return {
      baseUrl: trimmed.slice(0, -requestPath.length).replace(/\/+$/, ''),
      requestPath,
    }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { baseUrl: trimmed, requestPath }
  }

  const segments = parsed.pathname.split('/').filter(Boolean)
  const lastSegment = segments.at(-1)
  if (!lastSegment || segments.length < 2 || lastSegment.toLowerCase() === 'v1') {
    return { baseUrl: trimmed, requestPath }
  }

  const basePath = segments.slice(0, -1).join('/')
  const baseUrl = `${parsed.origin}${basePath ? `/${basePath}` : ''}`
  const nextRequestPath = `/${lastSegment}${parsed.search}${parsed.hash}`
  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    requestPath: nextRequestPath,
  }
}

export function normalizeLocalModelId(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) {
    throw new Error('Model ID is required')
  }
  return trimmed
}

export function normalizeLocalModelContextWindow(
  value?: number | string | null
): number | undefined {
  return normalizeLocalModelTokenLimit(value, 'Context window')
}

function normalizeLocalModelTokenLimit(
  value: number | string | null | undefined,
  label: string
): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive integer`)
  }
  return parsed
}

export function normalizeLocalModelGroup(value?: string | null): string | undefined {
  const trimmed = value?.trim()
  return trimmed || undefined
}

export function normalizeLocalModelWebSearchMode(
  value?: LocalModelWebSearchMode | string | null
): LocalModelWebSearchMode {
  if (value === 'cached' || value === 'live') return value
  return 'disabled'
}

export function normalizeLocalModelImageGenerationEnabled(value?: boolean | null): boolean {
  return value === true
}

export function createLocalModelConfigId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `local-${Date.now().toString(36)}`
}

function nextLocalModelUpdatedAt(previous?: LocalModelConfig): string {
  const previousTimestamp = previous ? Date.parse(previous.updatedAt) : Number.NaN
  const timestamp = Number.isFinite(previousTimestamp)
    ? Math.max(Date.now(), previousTimestamp + 1)
    : Date.now()
  return new Date(timestamp).toISOString()
}

/** Read standalone local models that have not been moved into provider configuration. */
export function listLegacyLocalModelConfigs(): LocalModelConfig[] {
  return readStoredConfigs()
}

/** Combine legacy models with the provider projection, preferring provider-owned identities. */
export function listLocalModelConfigs(): LocalModelConfig[] {
  const owned = getProviderModelConfigs()
  const ids = new Set(owned.map(model => model.id))
  return [...readStoredConfigs().filter(model => !ids.has(model.id)), ...owned]
}

/** Remove only legacy records whose IDs were successfully persisted as provider models. */
export function removeMigratedLocalModelConfigs(ids: ReadonlySet<string>): void {
  writeStoredConfigs(readStoredConfigs().filter(model => !ids.has(model.id)))
}

/** Validate and save a standalone model while preventing edits to provider-owned records. */
export function saveLocalModelConfig(input: SaveLocalModelConfigInput): LocalModelConfig {
  if (input.id && getProviderModelConfigs().some(model => model.id === input.id)) {
    throw new Error('Edit this model in Provider settings or its YAML file')
  }
  const modelId = normalizeLocalModelId(input.modelId)
  const apiFormat = normalizeLocalModelApiFormat(input.apiFormat)
  const splitUrl = splitLocalModelRequestUrl(input.baseUrl, input.requestPath, apiFormat)
  const baseUrl = normalizeLocalModelBaseUrl(splitUrl.baseUrl)
  const requestPath = normalizeLocalModelRequestPath(splitUrl.requestPath, apiFormat)
  const displayName = input.displayName?.trim() || modelId
  const group = normalizeLocalModelGroup(input.group)
  const apiKey = input.apiKey?.trim() || undefined
  const contextWindow = normalizeLocalModelContextWindow(input.contextWindow)
  const maxOutputTokens = normalizeLocalModelTokenLimit(input.maxOutputTokens, 'Max output tokens')
  if (contextWindow && maxOutputTokens && maxOutputTokens >= contextWindow) {
    throw new Error('Max output tokens must be less than context window')
  }
  const id = input.id?.trim() || createLocalModelConfigId()
  const existing = readStoredConfigs()
  const previous = existing.find(config => config.id === id)
  const toolProfile = modelInterfaceToolProfile({
    apiFormat,
    providerProfileId: input.providerProfileId ?? previous?.providerProfileId,
    toolProfile: input.toolProfile ?? previous?.toolProfile,
  })
  const codexToolCompatibility = normalizeLocalModelCodexToolCompatibility(
    input.codexToolCompatibility ?? previous?.codexToolCompatibility,
    apiFormat
  )
  validateLocalModelToolProfile(toolProfile, apiFormat)
  const isCustomProvider =
    (input.providerProfileId ?? previous?.providerProfileId ?? 'custom') === 'custom'
  const catalogEntry =
    input.catalogEntry === undefined
      ? (previous?.catalogEntry ??
        (isCustomProvider
          ? createDefaultLocalModelCatalogEntry({
              id,
              displayName,
              toolProfile,
              contextWindow,
            })
          : undefined))
      : (input.catalogEntry ?? undefined)
  const catalogChanged =
    Boolean(catalogEntry) && JSON.stringify(catalogEntry) !== JSON.stringify(previous?.catalogEntry)
  const shouldClearPendingRuntimeInstanceId =
    input.catalogEntry !== undefined || (input.providerProfileId !== undefined && !isCustomProvider)
  const pendingRuntimeInstanceId =
    input.catalogPendingRuntimeInstanceId !== undefined
      ? input.catalogPendingRuntimeInstanceId?.trim() || undefined
      : shouldClearPendingRuntimeInstanceId
        ? undefined
        : previous?.catalogPendingRuntimeInstanceId
  const webSearchMode = normalizeLocalModelWebSearchMode(
    input.webSearchMode ?? previous?.webSearchMode
  )
  const imageGenerationEnabled = normalizeLocalModelImageGenerationEnabled(
    input.imageGenerationEnabled ?? previous?.imageGenerationEnabled
  )
  const visionModelConfigId =
    input.visionModelConfigId === undefined
      ? previous?.visionModelConfigId
      : input.visionModelConfigId?.trim() || undefined
  const enabled = input.enabled ?? previous?.enabled ?? true
  const inferredCatalogModelId = isCustomProvider ? null : catalogModelIdForUpstream([modelId])
  const codexCatalogModelId =
    input.codexCatalogModelId?.trim() ||
    inferredCatalogModelId ||
    (typeof catalogEntry?.slug === 'string' ? catalogEntry.slug : undefined)
  if (visionModelConfigId === id) {
    throw new Error('Vision proxy model must be different from the primary model')
  }
  if (
    visionModelConfigId &&
    !existing.some(config => config.id === visionModelConfigId && config.enabled)
  ) {
    throw new Error('Vision proxy model is missing or disabled')
  }
  if (!enabled && existing.some(config => config.id !== id && config.visionModelConfigId === id)) {
    throw new Error('Vision proxy model is still referenced by another model')
  }
  const next: LocalModelConfig = {
    id,
    ...(input.providerProfileId ? { providerProfileId: input.providerProfileId } : {}),
    displayName,
    ...(group ? { group } : {}),
    modelId,
    baseUrl,
    apiFormat,
    codexToolCompatibility,
    toolProfile,
    requestPath,
    apiKey,
    apiKeyConfigured: Boolean(apiKey),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    webSearchMode,
    imageGenerationEnabled,
    ...(visionModelConfigId ? { visionModelConfigId } : {}),
    ...(codexCatalogModelId ? { codexCatalogModelId } : {}),
    ...(catalogEntry ? { catalogEntry } : {}),
    catalogReady:
      input.catalogReady ??
      (!catalogEntry ? true : catalogChanged ? false : (previous?.catalogReady ?? false)),
    ...(pendingRuntimeInstanceId
      ? { catalogPendingRuntimeInstanceId: pendingRuntimeInstanceId }
      : {}),
    enabled,
    updatedAt: nextLocalModelUpdatedAt(previous),
  }
  const index = existing.findIndex(config => config.id === id)
  const configs =
    index >= 0 ? existing.map(config => (config.id === id ? next : config)) : [...existing, next]
  writeStoredConfigs(configs)
  return next
}

/** Acknowledge matching catalog versions across provider and standalone model sources. */
export function markLocalModelCatalogReady(snapshot: readonly LocalModelCatalogSnapshot[]): void {
  markProviderModelCatalogReady(snapshot)
  const writtenVersions = new Map(snapshot.map(model => [model.id, model.updatedAt]))
  const configs = readStoredConfigs().map(config => {
    if (writtenVersions.get(config.id) !== config.updatedAt) return config
    const rest = { ...config }
    delete rest.catalogPendingRuntimeInstanceId
    return { ...rest, catalogReady: true }
  })
  writeStoredConfigs(configs)
}

export function reconcileLocalModelCatalogRuntime(runtimeInstanceId?: string): void {
  if (!runtimeInstanceId) return
  const configs = readStoredConfigs()
  let changed = false
  const next = configs.map(config => {
    if (
      config.catalogReady ||
      !config.catalogPendingRuntimeInstanceId ||
      config.catalogPendingRuntimeInstanceId === runtimeInstanceId
    ) {
      return config
    }
    changed = true
    const rest = { ...config }
    delete rest.catalogPendingRuntimeInstanceId
    return { ...rest, catalogReady: true }
  })
  if (changed) writeStoredConfigs(next)
}

export function clearLocalModelConfigs(): void {
  globalThis.localStorage?.removeItem(LOCAL_MODEL_SETTINGS_STORAGE_KEY)
  dispatchChanged([])
}

export function localModelName(configOrId: LocalModelConfig | string): string {
  const id = typeof configOrId === 'string' ? configOrId : configOrId.id
  return `${LOCAL_MODEL_NAME_PREFIX}${id}`
}

export function localModelIdFromModelName(modelName?: string | null): string | null {
  if (!modelName?.startsWith(LOCAL_MODEL_NAME_PREFIX)) return null
  return modelName.slice(LOCAL_MODEL_NAME_PREFIX.length) || null
}

export function findLocalModelConfigByModelName(
  modelName?: string | null
): LocalModelConfig | null {
  const id = localModelIdFromModelName(modelName)
  const configs = listLocalModelConfigs()
  if (id) return configs.find(config => config.id === id) ?? null
  if (!modelName) return null
  return (
    configs.find(
      config => config.codexCatalogModelId === modelName || config.catalogEntry?.slug === modelName
    ) ?? null
  )
}
