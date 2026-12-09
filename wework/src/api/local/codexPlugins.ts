import { beginOperation } from '@/telemetry/operationBus'
import type { LocalPluginInventoryRead } from '@/features/plugins/pluginInventorySources'
import type {
  CodexPluginMarketplaceEntry,
  CodexPluginSummary,
  CodexPluginConnector,
  CodexPluginDetail,
  WegentStorePluginSummary,
  WegentStoreListResult,
} from '@wegent/chat-core/codex-plugin-types'
export type { CodexPluginSummary } from '@wegent/chat-core/codex-plugin-types'
import {
  normalizeMarketplaceSource,
  isLocalMarketplacePath,
  pluginDescription,
  pluginDisplayName,
  pluginComponents,
  resolvePluginInterfaceAssets,
  localMarketplaceSource as sharedLocalMarketplaceSource,
  toInstalledPlugin as sharedToInstalledPlugin,
  mergeInstalledPluginSummaries as sharedMergeInstalledPluginSummaries,
  toWegentStoreInstalledPlugin as sharedToWegentStoreInstalledPlugin,
} from '@wegent/chat-core/codex-installed-plugins'
export { normalizeMarketplaceSource } from '@wegent/chat-core/codex-installed-plugins'
import { catalogRecord, decodeCodexComposerSkills } from '@wegent/chat-core/codex-composer-catalog'
import {
  personalInstalledFromDisk,
  withPersonalInventoryDetails,
  type PersonalMarketplacePluginSummary,
  type PersonalMarketplaceListResult,
} from './codexPersonalInventory'
import { createSharedCodexAppCatalog } from './codexAppCatalog'
import {
  isOpenAiOfficialRemoteMarketplaceItem,
  openAiRemoteCatalog,
  RemotePluginCatalogIdentityChanged,
  type RemotePluginCatalogSnapshot,
} from './codexRemoteCatalog'
import { getLocalCodexAuthStatus } from './runtimeAuthStatus'
import { raceWithTimeout } from '@/lib/promise-timeout'
import { readStoredCloudConnection } from '@/features/cloud-connection/cloudConnectionStorage'
import { createRequestCache } from '@wegent/chat-core/request-cache'
import { createPluginDetailCache, type PluginDetailReadOptions } from './codexPluginDetails'
import { isBundledPluginIdentity } from '@/components/plugins/pluginSourcePresentation'
import {
  createVersionedInstalledCatalog,
  ExpiredPluginInventoryRequest,
  type InstalledCatalogScope,
} from './codexInstalledCatalog'
import {
  getPluginInventoryMutationVersion,
  getPluginMarketplaceAccountEpoch,
} from '@/features/plugins/pluginMarketplaceCache'
import i18n from '@/i18n'
import { sha256Hex } from '@/api/fileHash'
import { getErrorMessage } from '@/lib/error-message'
import { beginPluginRefreshDiagnostics } from '@/lib/plugin-refresh-diagnostics'
import { readElectronLocalFile } from '@/lib/electron-local-file'
import { isDesktopRuntime, isElectronRuntime } from '@/lib/runtime-environment'
import { LocalPluginUninstallCleanupError } from './pluginUninstallError'
import {
  beginPluginSettingsRequest,
  ExpiredPluginSettingsRequest,
} from '@/features/plugins/pluginSettingsRequest'
import { remotePluginInstallation } from './codexPluginInstallation'
import { getBundledPluginManifestGeneration } from '@/desktop/bundledPluginManifestGeneration'
import {
  ensureBundledPluginMarketplaceRegistered,
  ensureBundledPluginInstalled,
  initializeBundledPluginMarketplace,
  ensureLocalExecutorAvailable,
  ensureLocalExecutorStarted,
  getInitializedBundledPluginMarketplace,
  getKnownLocalExecutorDeviceId,
  getKnownLocalExecutorRuntimeInstanceId,
  requestLocalExecutor,
  withBundledPluginUpdatesPaused,
  resumeBundledPluginUpdates,
} from '@/desktop/localExecutor'
import type {
  InstalledPlugin,
  InstalledPluginListResponse,
  InstalledPluginUpdateRequest,
  LocalDeviceApp,
  LocalDeviceSkill,
  PluginInterface,
  PluginCopyResponse,
  PluginMarketplaceItem,
  PluginMarketplaceListResponse,
} from '@/types/api'
import {
  CODEX_PERSONAL_MARKETPLACE_ID,
  isPersonalMarketplaceId,
  WEWORK_PERSONAL_MARKETPLACE_ID,
} from '@/features/plugins/builtinPlugins'
import {
  INTERNAL_DEVICE_MARKETPLACE_ID,
  isBuiltInMarketplaceId,
  isOpenAiOfficialMarketplaceId,
  isOpenAiOfficialRemoteMarketplaceId,
} from '@/features/plugins/marketplaceIdentity'
import { rankMarketplaceSearchResults } from '@/features/plugins/marketplaceSearch'
import { preferWeworkPersonalInstalled } from '@/features/plugins/personalPluginMigration'
import { isWegentCloudMarketplace } from '@/features/plugins/pluginNavigation'
import { slimPluginComponentsForCache } from '@/features/plugins/slimPluginComponents'
import { slimPluginManifestForCache } from '@/features/plugins/slimPluginManifest'
import {
  linkedCloudInstalledPluginId,
  linkedCloudPluginId,
  isWegentManagedStorePlugin,
  mergeLocalInstalledWithStorePackages,
} from '@/components/plugins/installedPluginMerge'
import { installedPluginMarketplaceId } from '@/components/plugins/pluginDistribution'

const MAX_PERSONAL_PLUGIN_PACKAGE_BYTES = 50 * 1024 * 1024

interface LocalPluginPackageArtifact {
  name: string
  path: string
  size: number
  sha256: string
  cleanupToken: string
}

function validateLocalPluginPackageArtifact(
  value: LocalPluginPackageArtifact
): LocalPluginPackageArtifact {
  if (
    typeof value.name !== 'string' ||
    !value.name.trim() ||
    typeof value.path !== 'string' ||
    !value.path.trim() ||
    !Number.isSafeInteger(value.size) ||
    value.size <= 0 ||
    value.size > MAX_PERSONAL_PLUGIN_PACKAGE_BYTES ||
    typeof value.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.sha256) ||
    typeof value.cleanupToken !== 'string' ||
    !value.cleanupToken.trim()
  ) {
    throw new Error('Executor returned invalid personal plugin package metadata')
  }
  return value
}

export interface LocalCodexPluginsState {
  partial?: boolean
  sourceReads?: LocalPluginInventoryRead['sourceReads']
  marketplaceItems: PluginMarketplaceItem[]
  installedPlugins: InstalledPlugin[]
  marketplaces: LocalCodexMarketplace[]
  selectedMarketplaceId: string
  marketplacePath: string
  installRegistryPath: string
  deviceId: string
}

export interface LocalCodexHomeMigrationStatus {
  weworkCodexHome: string
  nativeCodexHome: string
  weworkCodexHomeExists: boolean
  nativeCodexHomeExists: boolean
  shouldPromptMigration: boolean
}

export type ExternalContentSource = 'codex' | 'claude-code'

export interface ExternalContentImportResult {
  source: ExternalContentSource
  sourcePath: string
  destinationPath: string
  importedEntries: string[]
}

export interface LocalCodexLocalConfig {
  codexHome: string
  configPath: string
  remoteAppsEnabled: boolean
  enabledPluginKeys?: string[]
  disabledPluginKeys?: string[]
}

export interface LocalCodexLocalConfigPatch {
  remoteAppsEnabled?: boolean
}

export interface LocalCodexMarketplace {
  id: string
  name: string
  path: string
}

export interface CodexMarketplacePluginVersion {
  pluginName: string
  installedVersion: string | null
  version: string | null
}

export interface ConfiguredCodexMarketplace extends Pick<LocalCodexMarketplace, 'id' | 'name'> {
  sourceType: 'git' | 'local'
  gitRef: string | null
  sourceRevision: string
  installationsRevision: string | null
  installed: { id: string; name: string; version: string | null }[] | null
}

export interface LocalPluginCopyImportResult {
  pluginName: string
  displayName: string
  version: string
  marketplacePath: string
  pluginPath: string
}

export interface LocalPluginImportIssue {
  code: string
  path: string | null
  message: string
}

export interface LocalPluginImportPreview {
  valid: boolean
  archivePath: string
  sha256: string
  name: string
  displayName: string
  version: string
  description: string
  skillCount: number
  mcpServerCount: number
  executableCapabilities: string[]
  existing: boolean
  existingVersion: string | null
  issues: LocalPluginImportIssue[]
}

interface LocalPluginPackageImportResult {
  pluginName: string
  displayName: string
  version: string
  marketplacePath: string
  pluginPath: string
  rollbackId: string
}

export interface LocalPluginImportCompletion {
  pluginName: string
  displayName: string
  version: string
  marketplacePath: string
}

export type LocalPluginInstallSource = Pick<
  LocalPluginImportCompletion,
  'pluginName' | 'marketplacePath'
>

interface LocalPluginInstallCommitResult {
  pluginKey: string
  localCommitted: boolean
}

export interface LocalPluginCloudLink {
  localPluginName: string
  cloudPluginId: number
  cloudReleaseId: number | null
  accountScope?: { backendUrl: string; userId: number } | null
}

interface ScopedLocalPluginCloudLinks {
  links: LocalPluginCloudLink[]
  mismatchedAccountPluginNames: ReadonlySet<string>
}

async function readLocalPluginCloudLinks(
  marketplacePath: string
): Promise<ScopedLocalPluginCloudLinks> {
  const cloudScope = readStoredPluginCloudScope()
  const links = await requestLocalExecutor<LocalPluginCloudLink[]>('executor.plugins.links.list', {
    marketplacePath,
  })
  if (cloudScope !== readStoredPluginCloudScope()) throw new ExpiredPluginInventoryRequest()
  if (
    !Array.isArray(links) ||
    links.some(link => !link || typeof link.localPluginName !== 'string')
  )
    throw new Error('Invalid local plugin cloud links')
  const connection = readStoredCloudConnection()
  const matchesAccount = (link: LocalPluginCloudLink) =>
    Boolean(
      link.accountScope &&
      connection &&
      link.accountScope.backendUrl.replace(/\/+$/, '') ===
        connection.backendUrl.replace(/\/+$/, '') &&
      link.accountScope.userId === connection.user.id
    )
  const currentLinks = links.filter(
    link => matchesAccount(link) || (!connection && !link.accountScope)
  )
  const currentNames = new Set(currentLinks.map(link => link.localPluginName))
  return {
    links: currentLinks,
    mismatchedAccountPluginNames: new Set(
      connection
        ? links
            .filter(
              link =>
                link.accountScope &&
                !matchesAccount(link) &&
                !currentNames.has(link.localPluginName)
            )
            .map(link => link.localPluginName)
        : []
    ),
  }
}

export interface PluginIdentityReference {
  marketplaceName: string
  pluginName: string
}

export function codexMarketplaceManifestSource(source: string): string {
  const normalized = source.trim().replace(/\\/g, '/')
  if (/\.json$/i.test(normalized)) return normalized
  return `${normalized.replace(/\/+$/, '')}/.agents/plugins/marketplace.json`
}

export interface LocalCodexPluginApi {
  importExternalContent(source: ExternalContentSource): Promise<ExternalContentImportResult>
  codexHomeMigrationStatus(): Promise<LocalCodexHomeMigrationStatus>
  initializeCodexHome(options: {
    migrateNativeHome: boolean
    remoteAppsEnabled?: boolean
  }): Promise<LocalCodexHomeMigrationStatus>
  migrateNativeCodexHome(remoteAppsEnabled?: boolean): Promise<LocalCodexHomeMigrationStatus>
  readCodexLocalConfig(): Promise<LocalCodexLocalConfig>
  updateCodexLocalConfig(patch: LocalCodexLocalConfigPatch): Promise<LocalCodexLocalConfig>
  packageCreatedPlugin(plugin: InstalledPlugin, requireCurrent?: () => void): Promise<File>
  ensureCreatedPluginInWeworkPersonal(plugin: InstalledPlugin): Promise<{
    pluginName: string
    marketplacePath: string
    pluginPath: string
    migrated: boolean
  }>
  linkPersonalPluginRelease(
    plugin: InstalledPlugin,
    cloudPluginId: number,
    cloudReleaseId: number | null,
    scope?: { isCurrent: () => boolean; accountInstall: 'keepRelease' | 'updateRelease' }
  ): Promise<void>
  importMarketplaceCopy(descriptor: PluginCopyResponse): Promise<InstalledPlugin>
  previewPluginImport(archivePath: string): Promise<LocalPluginImportPreview>
  importPluginPackage(
    preview: LocalPluginImportPreview,
    overwrite: boolean
  ): Promise<LocalPluginImportCompletion>
  savePluginExample(destinationPath: string): Promise<string>
  deletePersonalPlugin(pluginName: string, marketplacePath?: string): Promise<void>
  readState(params?: {
    q?: string
    marketplaceId?: string
    mergeAllMarketplaces?: boolean
    marketplaceKinds?: Array<'local'>
    refresh?: boolean
    /** Reuse this revision's recent live membership when loading a follow-up catalog. */
    reuseInstalledInventory?: boolean
  }): Promise<LocalCodexPluginsState>
  readMarketplacePluginDetail(
    marketplace: LocalCodexMarketplace,
    pluginName: string,
    options?: PluginDetailReadOptions
  ): Promise<InstalledPlugin>
  readRemoteCatalog(options: {
    forceRefetch: boolean
    cacheOnly?: boolean
    accountScope: string
    canStart?: () => boolean
    onCached: (snapshot: RemotePluginCatalogSnapshot | undefined, deviceId: string) => void
  }): Promise<{ snapshot?: RemotePluginCatalogSnapshot; deviceId: string }>
  listInstalledPlugins(options?: {
    refresh?: boolean
    /** Read current membership and reject partial inventory instead of assuming absence. */
    requireComplete?: boolean
  }): Promise<InstalledPluginListResponse & LocalPluginInventoryRead>
  listSkills(params?: { cwds?: string[]; forceReload?: boolean }): Promise<LocalDeviceSkill[]>
  listApps(params?: {
    forceRefetch?: boolean
    includeInaccessible?: boolean
    signal?: AbortSignal
  }): Promise<LocalDeviceApp[]>
  listAvailablePlugins(params?: {
    q?: string
    marketplaceId?: string
    refresh?: boolean
  }): Promise<PluginMarketplaceListResponse>
  selectMarketplace(id: string): Promise<LocalCodexPluginsState>
  /** Persist the active marketplace without reconciling plugin/list. */
  rememberMarketplaceSelection(id: string): void
  readInstalledPluginForTrial(id: string | number): Promise<InstalledPlugin>
  /**
   * Enrich one installed summary via `plugin/read` only. Never calls `plugin/list`
   * / full `readState` — safe for composer send preflight.
   */
  readInstalledPluginDetail(
    plugin: InstalledPlugin,
    options?: PluginDetailReadOptions
  ): Promise<InstalledPlugin>
  listConfiguredMarketplaces(): Promise<ConfiguredCodexMarketplace[]>
  checkGitMarketplaceVersions(
    id: string,
    sourceRevision: string
  ): Promise<CodexMarketplacePluginVersion[]>
  deleteMarketplace(
    id: string,
    sourceRevision: string,
    installationsRevision: string,
    confirmedPluginIds: string[]
  ): Promise<void>
  upsertMarketplace(data: { id?: string; path: string }): Promise<LocalCodexPluginsState>
  installAvailablePlugin(
    item: PluginMarketplaceItem,
    onLocalCommit?: (source: LocalPluginInstallSource) => void
  ): Promise<InstalledPlugin>
  /** Reinstall an independently published source after the caller verifies the current owner. */
  installPersonalPluginSource(
    item: PluginMarketplaceItem,
    isCurrent: () => boolean,
    onLocalCommit?: (source: LocalPluginInstallSource) => void
  ): Promise<InstalledPlugin>
  updateInstalledPlugin(
    id: string | number,
    data: InstalledPluginUpdateRequest
  ): Promise<InstalledPlugin>
  uninstallInstalledPlugin(id: string | number): Promise<void>
}

const emptyState: LocalCodexPluginsState = {
  marketplaceItems: [],
  installedPlugins: [],
  marketplaces: [],
  selectedMarketplaceId: '',
  marketplacePath: '',
  installRegistryPath: '',
  deviceId: '',
}

const SELECTED_MARKETPLACE_STORAGE_KEY = 'wework.plugins.selectedCodexMarketplace'
/** Durable catalog metadata only; installed membership always reloads from live inventory. */
const READ_STATE_LOCAL_STORAGE_KEY = 'wework.plugins.codexCatalog.v1'
/** Same-session fallback for the current durable key. */
const READ_STATE_SESSION_STORAGE_KEY = 'wework.plugins.codexCatalog.v1'
/** Previous durable keys contain stale installed membership and are deleted, not migrated. */
const READ_STATE_LEGACY_STORAGE_KEYS = [
  'wework.plugins.codexReadState.v2',
  'wework.plugins.codexReadState.v1',
] as const
/** Serve memory/local cache without hitting Codex while fresher than this. */
const READ_STATE_FRESH_TTL_MS = 60_000
/** Keep a durable snapshot so cold app launches can paint before plugin/list (~10s). */
const READ_STATE_DURABLE_TTL_MS = 7 * 24 * 60 * 60_000
/** Keep package artwork from exhausting the shared WebView localStorage quota. */
const MAX_DURABLE_DATA_URL_CHARS = 4096
/** A marketplace switch can produce several equivalent snapshots; bound their disk footprint. */
const MAX_DURABLE_READ_STATE_ENTRIES = 4
type CachedPluginsState = LocalCodexPluginsState & {
  /** Owns cloud-link projections; absent on unscoped legacy snapshots. */
  cloudScope?: string | null
  catalogPartial?: boolean
  installedPartial?: boolean
  /** Only full inventory reads cover Codex; disk scans must not clear its failures. */
  installedReadGeneration?: number
  /** Session-only ownership, kept in the existing cache and never persisted. */
  installedSources?: {
    codex?: InstalledPlugin[]
    store?: InstalledPlugin[]
    personal?: InstalledPlugin[]
  }
}
type InstalledReadSnapshot = Pick<
  CachedPluginsState,
  | 'deviceId'
  | 'cloudScope'
  | 'installedPlugins'
  | 'installedSources'
  | 'sourceReads'
  | 'installedPartial'
  | 'installedReadGeneration'
>
let cachedState: CachedPluginsState | null = null
let cachedStateGeneration = 0
let cachedStateBundledManifestGeneration = 0
let settingsScopeEpoch = 0
let cachedCatalogGeneration = 0
let nextReadStateGeneration = 1
let cachedStateAt = 0
let cachedStateParamsKey = ''
let activeReadStateDeviceId: string | null = null
let activeReadStateCloudScope: string | null | undefined
const inflightReadState = new Map<string, Promise<LocalCodexPluginsState>>()
let installedReadRevision = 0
let activeInstalledIdentity: string | undefined
type AccountInstalledCatalogScope = InstalledCatalogScope & { cloudScope: string | null }
let lastVerifiedInstalledScope: AccountInstalledCatalogScope | undefined
let activeInventoryMutationVersion: number | undefined
const installedCatalog = createVersionedInstalledCatalog<{
  marketplaces: CodexPluginMarketplaceEntry[]
}>(installedCatalogRevision)
const authStatusRequests = createRequestCache(() => installedReadRevision)
const diskInventoryRequests = createRequestCache(() => installedReadRevision)
const inflightLocalDiskInventory = new Map<string, Promise<LocalPluginInventoryRead>>()
let inflightWegentStoreList: { key: string; pending: Promise<InstalledPlugin[]> } | null = null
let didHydrateReadStateSession = false
let warmupReadStatePromise: Promise<LocalCodexPluginsState> | null = null
const appCatalog = createSharedCodexAppCatalog(codexAppServerRequest)
const pluginDetails = createPluginDetailCache<CodexPluginDetail>(
  detail => detail.configuration?.errorCode !== 'plugin_configuration_read_failed'
)

type PersistedReadStateEntry = {
  paramsKey: string
  cachedAt: number
  state: LocalCodexPluginsState & Pick<CachedPluginsState, 'catalogPartial'>
}

type PersistedReadStateStore = {
  version: 2
  entries: Record<string, PersistedReadStateEntry>
}

/** Clears the short-lived readState cache. Intended for tests and explicit invalidation. */
export function clearLocalCodexPluginsReadStateCache(): void {
  settingsScopeEpoch += 1
  appCatalog.invalidate()
  invalidateReadState()
}

function invalidateReadState(deviceId: string | null = null): void {
  pluginDetails.invalidate()
  installedReadRevision += 1
  activeInventoryMutationVersion = getPluginInventoryMutationVersion()
  installedCatalog.invalidate()
  diskInventoryRequests.invalidate()
  inflightLocalDiskInventory.clear()
  activeInstalledIdentity = undefined
  lastVerifiedInstalledScope = undefined
  cachedState = null
  cachedStateGeneration = nextReadStateGeneration++
  cachedStateBundledManifestGeneration = 0
  cachedCatalogGeneration = cachedStateGeneration
  cachedStateAt = 0
  cachedStateParamsKey = ''
  activeReadStateDeviceId = deviceId
  activeReadStateCloudScope = readStoredPluginCloudScope()
  inflightReadState.clear()
  inflightWegentStoreList = null
  didHydrateReadStateSession = false
  warmupReadStatePromise = null
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(READ_STATE_LOCAL_STORAGE_KEY)
      window.sessionStorage.removeItem(READ_STATE_SESSION_STORAGE_KEY)
      for (const legacyKey of READ_STATE_LEGACY_STORAGE_KEYS) {
        window.localStorage.removeItem(legacyKey)
        window.sessionStorage.removeItem(legacyKey)
      }
    } catch {
      didHydrateReadStateSession = true
      console.warn('[Wework plugins] Failed to clear persisted catalog cache')
    }
  }
}

function readStateParamsKey(
  params: {
    marketplaceId?: string
    mergeAllMarketplaces?: boolean
    marketplaceKinds?: Array<'local'>
  },
  cloudScope = readStoredPluginCloudScope()
): string {
  // Search query is applied in-memory after load; keep it out of the cache key so
  // typing/clearing search reuses the same plugin/list + plugin/installed snapshot.
  const selection = [
    params.marketplaceId?.trim() || '',
    params.mergeAllMarketplaces ? 'all' : 'selected',
    params.marketplaceKinds ? [...new Set(params.marketplaceKinds)].sort().join(',') : 'all-kinds',
  ].join('|')
  return JSON.stringify([selection, cloudScope])
}

function parsePersistedReadStateStore(raw: string | null): PersistedReadStateStore | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as {
      version?: number
      entries?: Record<string, PersistedReadStateEntry>
    }
    if (
      (parsed?.version !== 1 && parsed?.version !== 2) ||
      !parsed.entries ||
      typeof parsed.entries !== 'object'
    ) {
      return null
    }
    // The current catalog schema still accepts both envelope versions.
    return { version: 2, entries: parsed.entries }
  } catch {
    return null
  }
}

function preferredPersistedReadStateEntry(
  store: PersistedReadStateStore
): PersistedReadStateEntry | undefined {
  // PluginsWorkspace always peeks the merged catalog for first paint. Preserve
  // that canonical entry ahead of a newer single-market snapshot under quota.
  return (
    store.entries[readStateParamsKey({ mergeAllMarketplaces: true })] ??
    Object.values(store.entries).sort((left, right) => right.cachedAt - left.cachedAt)[0]
  )
}

function readPersistedReadStateStore(): PersistedReadStateStore {
  if (typeof window === 'undefined') return { version: 2, entries: {} }
  const localRaw = window.localStorage.getItem(READ_STATE_LOCAL_STORAGE_KEY)
  const fromLocal = parsePersistedReadStateStore(localRaw)
  if (fromLocal) {
    const compacted: PersistedReadStateStore = {
      version: 2,
      entries: Object.fromEntries(
        Object.entries(fromLocal.entries).map(([key, entry]) => [
          key,
          { ...entry, state: toDurableReadState(entry.state) },
        ])
      ),
    }
    const compactedRaw = JSON.stringify(compacted)
    if (localRaw && compactedRaw.length < localRaw.length) {
      // Early v2 builds stored complete plugin details. Compact them before any
      // network refresh so an old snapshot cannot keep the shared quota full.
      try {
        window.localStorage.setItem(READ_STATE_LOCAL_STORAGE_KEY, compactedRaw)
      } catch {
        // The compact in-memory value is still usable for this session.
      }
    }
    return compacted
  }

  // Installed membership in the old snapshots may be stale. Drop them and rebuild.
  for (const legacyKey of READ_STATE_LEGACY_STORAGE_KEYS) {
    try {
      window.localStorage.removeItem(legacyKey)
      window.sessionStorage.removeItem(legacyKey)
    } catch {
      // Live reads remain authoritative when storage cleanup is unavailable.
    }
  }

  // Promote the current schema's same-session fallback when durable storage was unavailable.
  const fromSession = parsePersistedReadStateStore(
    window.sessionStorage.getItem(READ_STATE_SESSION_STORAGE_KEY)
  )
  if (fromSession) {
    const persisted = writePersistedReadStateStore(fromSession)
    if (persisted) {
      try {
        window.sessionStorage.removeItem(READ_STATE_SESSION_STORAGE_KEY)
      } catch {
        // Ignore storage failures; memory cache still works for the session.
      }
    }
    return fromSession
  }
  return { version: 2, entries: {} }
}

function writePersistedReadStateStore(store: PersistedReadStateStore): boolean {
  if (typeof window === 'undefined') return false
  const previousRaw = window.localStorage.getItem(READ_STATE_LOCAL_STORAGE_KEY)
  try {
    window.localStorage.setItem(READ_STATE_LOCAL_STORAGE_KEY, JSON.stringify(store))
    return true
  } catch (error) {
    console.warn(
      '[Wework] durable Codex plugin cache write failed; retrying with latest entry only',
      error
    )
  }
  // Quota / private-mode: keep a single latest snapshot so cold launches still paint.
  try {
    const latest = preferredPersistedReadStateEntry(store)
    if (!latest) return false
    const latestRaw = JSON.stringify({
      version: 2 as const,
      entries: { [latest.paramsKey]: latest },
    })
    try {
      window.localStorage.setItem(READ_STATE_LOCAL_STORAGE_KEY, latestRaw)
      return true
    } catch {
      // WebKit can reject replacement while the old value still occupies quota.
      // Free this exact cache key, retry the compact active snapshot, and restore
      // the previous atomic value if the retry still cannot be stored.
      window.localStorage.removeItem(READ_STATE_LOCAL_STORAGE_KEY)
      try {
        window.localStorage.setItem(READ_STATE_LOCAL_STORAGE_KEY, latestRaw)
        return true
      } catch (retryError) {
        if (previousRaw) {
          try {
            window.localStorage.setItem(READ_STATE_LOCAL_STORAGE_KEY, previousRaw)
          } catch {
            // Keep the newest snapshot in sessionStorage below.
          }
        }
        throw retryError
      }
    }
  } catch (error) {
    console.warn('[Wework] durable Codex plugin cache write failed', error)
    try {
      const latest = preferredPersistedReadStateEntry(store)
      if (latest) {
        window.sessionStorage.setItem(
          READ_STATE_SESSION_STORAGE_KEY,
          JSON.stringify({ version: 2 as const, entries: { [latest.paramsKey]: latest } })
        )
      }
    } catch {
      // Memory cache remains available until the WebView is destroyed.
    }
    return false
  }
}

function slimDurableAssetUrl(value?: string | null): string | null {
  if (!value) return null
  return value.startsWith('data:') && value.length > MAX_DURABLE_DATA_URL_CHARS ? null : value
}

function slimPluginInterfaceForDurableCache(
  value: PluginInterface | null | undefined
): PluginInterface | null {
  if (!value) return null
  // Remote OpenAI summaries often stash HTTPS icons on logo/logoDark after normalize.
  // Drop longDescription / screenshots / policy URLs to keep localStorage under quota.
  return {
    displayName: value.displayName ?? null,
    shortDescription: value.shortDescription ?? null,
    developerName: value.developerName ?? null,
    category: value.category ?? null,
    capabilities: value.capabilities,
    websiteUrl: value.websiteUrl ?? null,
    privacyPolicyUrl: value.privacyPolicyUrl ?? null,
    termsOfServiceUrl: value.termsOfServiceUrl ?? null,
    logo: slimDurableAssetUrl(value.logo),
    logoDark: slimDurableAssetUrl(value.logoDark),
    brandColor: value.brandColor ?? null,
  }
}

/**
 * Persist a compact catalog snapshot so cold launches can paint OpenAI/local tabs
 * before plugin/list (~10s). Drop screenshots and keep skill/app/connector names
 * so plugin detail can show capabilities without waiting on plugin/read.
 */
function toDurableReadState(state: CachedPluginsState): CachedPluginsState {
  return {
    ...state,
    marketplaceItems: state.marketplaceItems.map(item => ({
      ...item,
      installed: false,
      installedLocally: false,
      installedPluginId: null,
      installedVersion: null,
      enabled: false,
      updateAvailable: false,
      currentDeviceInstallation: null,
      description:
        item.interface?.shortDescription?.trim() ||
        (item.description.length > 240 ? `${item.description.slice(0, 240)}…` : item.description),
      components: slimPluginComponentsForCache(item.components),
      interface: slimPluginInterfaceForDurableCache(item.interface),
      manifest: slimPluginManifestForCache(item.manifest),
    })),
    // Installed membership belongs to the renderer inventory and live source reads.
    // Persisting it here created a second seven-day source that survived uninstall.
    installedPlugins: [],
    sourceReads: undefined,
    installedSources: undefined,
    // Legacy snapshots have only a combined partial flag; preserve that uncertainty.
    catalogPartial: state.catalogPartial ?? Boolean(state.partial),
    installedPartial: undefined,
    installedReadGeneration: undefined,
  }
}

function installedPluginCacheIdentity(plugin: InstalledPlugin): string {
  const id = installedPluginId(plugin)
  if (id != null && String(id).trim()) return String(id)
  return pluginMarketplaceIdentity(
    String(plugin.spec.source.pluginKey || plugin.metadata.name || ''),
    installedPluginMarketplaceId(plugin) ?? ''
  )
}

/**
 * An app-server reconnection can briefly return a successful but incomplete
 * plugin/list response after the desktop app resumes. Treat a missing OpenAI
 * marketplace as incomplete when the durable snapshot still has one: otherwise
 * that transient response permanently replaces the cache with an empty official
 * catalog and every later open looks like a first sync.
 */
function retainOpenAiOfficialCatalog(
  previous: LocalCodexPluginsState | null,
  next: LocalCodexPluginsState,
  options?: { retainRemoteInstalled?: boolean }
): LocalCodexPluginsState {
  const previousRemoteMarketplaces = (previous?.marketplaces ?? []).filter(
    marketplace =>
      isOpenAiOfficialRemoteMarketplaceId(marketplace.id) ||
      isOpenAiOfficialRemoteMarketplaceId(marketplace.name)
  )
  const hasCurrentRemoteItems = next.marketplaceItems.some(isOpenAiOfficialRemoteMarketplaceItem)
  const shouldRetainRemoteCatalog = previousRemoteMarketplaces.length > 0 && !hasCurrentRemoteItems
  const hasCurrentRemoteInstalled = next.installedPlugins.some(plugin =>
    isOpenAiOfficialRemoteMarketplaceId(installedPluginMarketplaceId(plugin))
  )
  const shouldRetainRemoteInstalled =
    options?.retainRemoteInstalled === true && !hasCurrentRemoteInstalled
  if (!shouldRetainRemoteCatalog && !shouldRetainRemoteInstalled) return next

  const existingItemIds = new Set(next.marketplaceItems.map(item => String(item.id)))
  const retainedItems = shouldRetainRemoteCatalog
    ? (previous?.marketplaceItems ?? []).filter(
        item => isOpenAiOfficialRemoteMarketplaceItem(item) && !existingItemIds.has(String(item.id))
      )
    : []
  const existingMarketplaceIds = new Set(next.marketplaces.map(marketplace => marketplace.id))
  const retainedMarketplaces = shouldRetainRemoteCatalog
    ? previousRemoteMarketplaces.filter(marketplace => !existingMarketplaceIds.has(marketplace.id))
    : []
  const existingInstalledIds = new Set(next.installedPlugins.map(installedPluginCacheIdentity))
  const retainedInstalled = shouldRetainRemoteInstalled
    ? (previous?.installedPlugins ?? []).filter(
        plugin =>
          isOpenAiOfficialRemoteMarketplaceId(installedPluginMarketplaceId(plugin)) &&
          !existingInstalledIds.has(installedPluginCacheIdentity(plugin))
      )
    : []
  console.warn(
    '[Wework] Codex plugin/list returned an incomplete OpenAI marketplace after resume; retaining cached catalog'
  )
  const installedPlugins = [...next.installedPlugins, ...retainedInstalled]
  return {
    ...next,
    marketplaceItems: applyInstalledPluginsToMarketplaceItems(
      [...next.marketplaceItems, ...retainedItems],
      installedPlugins
    ),
    installedPlugins,
    marketplaces: [...next.marketplaces, ...retainedMarketplaces],
  }
}

function persistReadStateSnapshot(
  paramsKey: string,
  state: LocalCodexPluginsState,
  cachedAt: number
) {
  const store = readPersistedReadStateStore()
  store.entries[paramsKey] = {
    paramsKey,
    cachedAt,
    state: toDurableReadState(state),
  }
  const retainedEntries = Object.entries(store.entries)
    .sort(([, left], [, right]) => right.cachedAt - left.cachedAt)
    .slice(0, MAX_DURABLE_READ_STATE_ENTRIES)
  store.entries = Object.fromEntries(retainedEntries)
  writePersistedReadStateStore(store)
}

function readStateMatchesDevice(
  state: LocalCodexPluginsState | null | undefined,
  deviceId: string
): state is LocalCodexPluginsState {
  return Boolean(
    state &&
    deviceId &&
    state.deviceId.trim() === deviceId &&
    (state as CachedPluginsState).cloudScope === readStoredPluginCloudScope()
  )
}

function resetInMemoryReadStateForDevice(deviceId: string): void {
  const cloudScope = readStoredPluginCloudScope()
  if (activeReadStateDeviceId === deviceId && activeReadStateCloudScope === cloudScope) return
  pluginDetails.invalidate()
  installedReadRevision += 1
  activeInstalledIdentity = undefined
  lastVerifiedInstalledScope = undefined
  activeInventoryMutationVersion = getPluginInventoryMutationVersion()
  installedCatalog.invalidate()
  settingsScopeEpoch += 1
  activeReadStateDeviceId = deviceId
  activeReadStateCloudScope = cloudScope
  cachedState = null
  cachedStateGeneration = nextReadStateGeneration++
  cachedStateBundledManifestGeneration = 0
  cachedCatalogGeneration = cachedStateGeneration
  cachedStateAt = 0
  cachedStateParamsKey = ''
  inflightReadState.clear()
  inflightWegentStoreList = null
  didHydrateReadStateSession = false
  warmupReadStatePromise = null
}

function hydrateReadStateCacheFromSession(deviceId: string): void {
  if (didHydrateReadStateSession) return
  didHydrateReadStateSession = true
  if (cachedState) return
  const store = readPersistedReadStateStore()
  const entry = Object.values(store.entries)
    .filter(entry => readStateMatchesDevice(entry.state, deviceId))
    .sort((left, right) => right.cachedAt - left.cachedAt)[0]
  if (!entry) return
  if (Date.now() - entry.cachedAt > READ_STATE_DURABLE_TTL_MS) return
  if (!readStateMatchesDevice(entry.state, deviceId)) return
  cachedState = entry.state
  cachedStateAt = entry.cachedAt
  cachedStateParamsKey = entry.paramsKey
  cachedStateBundledManifestGeneration = 0
  cachedStateGeneration = Math.max(cachedStateGeneration, 1)
}

function rememberReadStateSnapshot(
  paramsKey: string,
  state: LocalCodexPluginsState,
  generation: number,
  bundledManifestGeneration = 0
): void {
  const deviceId = getKnownLocalExecutorDeviceId()?.trim() ?? ''
  if (!readStateMatchesDevice(state, deviceId)) return
  if (generation < cachedCatalogGeneration) return
  cachedState = state
  cachedStateGeneration = Math.max(cachedStateGeneration, generation)
  cachedStateBundledManifestGeneration = bundledManifestGeneration
  cachedCatalogGeneration = generation
  cachedStateAt = Date.now()
  cachedStateParamsKey = paramsKey
  persistReadStateSnapshot(paramsKey, state, cachedStateAt)
}

/** Transfer membership and its source outcomes together, independently of the catalog. */
function withInstalledReadSnapshot(
  catalog: CachedPluginsState,
  installed: InstalledReadSnapshot
): CachedPluginsState {
  return {
    ...catalog,
    deviceId: installed.deviceId,
    cloudScope: installed.cloudScope,
    installedPlugins: installed.installedPlugins,
    installedSources: installed.installedSources,
    sourceReads: installed.sourceReads,
    installedPartial: installed.installedPartial,
    installedReadGeneration: installed.installedReadGeneration,
    partial: Boolean(catalog.catalogPartial || installed.installedPartial),
    marketplaceItems: applyLocalCatalogMembership(
      catalog.marketplaceItems,
      installed.installedPlugins
    ),
  }
}

function rememberInstalledReadSnapshot(
  installed: Omit<InstalledReadSnapshot, 'installedReadGeneration'>,
  generation: number,
  bundledManifestGeneration = 0
): void {
  if (
    !installed.deviceId ||
    installed.cloudScope !== readStoredPluginCloudScope() ||
    installed.deviceId !== getKnownLocalExecutorDeviceId()?.trim() ||
    generation < cachedStateGeneration
  )
    return
  const previous = readStateMatchesDevice(cachedState, installed.deviceId)
    ? cachedState
    : emptyState
  cachedState = withInstalledReadSnapshot(previous, {
    ...installed,
    installedReadGeneration: generation,
  })
  cachedStateGeneration = generation
  cachedStateBundledManifestGeneration = bundledManifestGeneration
  cachedStateAt = Date.now()
}

/** Read live inventory for diagnostics without selecting, hydrating, or refreshing a catalog. */
export function peekLocalInstalledPluginInventory(): LocalPluginInventoryRead | null {
  const deviceId = getKnownLocalExecutorDeviceId()?.trim() ?? ''
  if (!readStateMatchesDevice(cachedState, deviceId) || !cachedState.sourceReads) return null
  return {
    deviceId: cachedState.deviceId,
    items: cachedState.installedPlugins,
    sourceReads: cachedState.sourceReads,
    partial: cachedState.installedPartial,
  }
}

/** Returns the last local Codex marketplace snapshot without waiting on plugin/list. */
export function peekLocalCodexPluginsReadState(
  params: {
    marketplaceId?: string
    mergeAllMarketplaces?: boolean
    marketplaceKinds?: Array<'local'>
  } = {}
): LocalCodexPluginsState | null {
  const deviceId = getKnownLocalExecutorDeviceId()?.trim() ?? ''
  if (!deviceId) return null
  resetInMemoryReadStateForDevice(deviceId)
  hydrateReadStateCacheFromSession(deviceId)
  const paramsKey = readStateParamsKey(params)
  if (readStateMatchesDevice(cachedState, deviceId) && cachedStateParamsKey === paramsKey) {
    return cachedState
  }
  const persisted = readPersistedReadStateStore().entries[paramsKey]
  if (!persisted) return null
  if (Date.now() - persisted.cachedAt > READ_STATE_DURABLE_TTL_MS) return null
  if (!readStateMatchesDevice(persisted.state, deviceId)) return null
  const session = readStateMatchesDevice(cachedState, deviceId) ? cachedState : null
  // Catalog completeness belongs to this selection; only inventory is shared.
  cachedState = session ? withInstalledReadSnapshot(persisted.state, session) : persisted.state
  cachedStateAt = persisted.cachedAt
  cachedStateParamsKey = paramsKey
  return cachedState
}

export function isLocalCodexPluginsReadStateFresh(
  params: {
    marketplaceId?: string
    mergeAllMarketplaces?: boolean
    marketplaceKinds?: Array<'local'>
  } = {}
): boolean {
  const peeked = peekLocalCodexPluginsReadState(params)
  if (!peeked) return false
  return Date.now() - cachedStateAt < READ_STATE_FRESH_TTL_MS
}

/**
 * Optionally warms Codex plugin/list into the durable cache.
 * Do not call this during app startup or chat: plugin/list (~10s) shares the Codex
 * app-server with turns and will stall send/response. Prefer localStorage peek +
 * loading the marketplace only when the Plugins page opens.
 */
export function warmLocalCodexPluginsReadState(): Promise<LocalCodexPluginsState> | null {
  if (!isDesktopRuntime()) return null
  resetInMemoryReadStateForDevice(getKnownLocalExecutorDeviceId()?.trim() ?? '')
  if (!warmupReadStatePromise) {
    warmupReadStatePromise = readState({ mergeAllMarketplaces: true })
      .then(state => {
        console.info('[Wework] warmed local Codex plugin catalog', {
          marketplaceCount: state.marketplaces.length,
          itemCount: state.marketplaceItems.length,
        })
        return state
      })
      .catch(error => {
        console.warn('[Wework] warm local Codex plugin catalog failed', error)
        warmupReadStatePromise = null
        throw error
      })
  }
  return warmupReadStatePromise
}

function withFilteredMarketplaceItems(
  state: LocalCodexPluginsState,
  query?: string
): LocalCodexPluginsState {
  if (!query?.trim()) return state
  return {
    ...state,
    marketplaceItems: filterPluginItems(state.marketplaceItems, query),
  }
}

function installedCatalogRevision(): string {
  return JSON.stringify([installedReadRevision, getPluginInventoryMutationVersion()])
}

function readInstalledAuthStatus(
  scope: Pick<InstalledCatalogScope, 'deviceId' | 'runtimeInstanceId'>
) {
  return authStatusRequests.get(
    JSON.stringify([scope.deviceId, scope.runtimeInstanceId]),
    getLocalCodexAuthStatus,
    0
  )
}

async function captureInstalledReadScope(
  cloudScope = readStoredPluginCloudScope()
): Promise<AccountInstalledCatalogScope> {
  const executorStatus = await ensureLocalExecutorStarted()
  const knownDeviceId = getKnownLocalExecutorDeviceId()?.trim()
  const deviceId = executorStatus.deviceId?.trim() || knownDeviceId || ''
  const auth = await readInstalledAuthStatus({
    deviceId,
    runtimeInstanceId: executorStatus.runtimeInstanceId,
  })
  const currentDeviceId = getKnownLocalExecutorDeviceId()?.trim()
  if (cloudScope !== readStoredPluginCloudScope()) throw new ExpiredPluginInventoryRequest()
  if (currentDeviceId && deviceId !== currentDeviceId) throw new ExpiredPluginInventoryRequest()
  resetInMemoryReadStateForDevice(deviceId)
  const mutationVersion = getPluginInventoryMutationVersion()
  const identity = JSON.stringify([
    deviceId,
    executorStatus.runtimeInstanceId,
    auth.sha256,
    cloudScope,
  ])
  if (
    (activeInstalledIdentity !== undefined && activeInstalledIdentity !== identity) ||
    (activeInventoryMutationVersion !== undefined &&
      activeInventoryMutationVersion !== mutationVersion)
  ) {
    settingsScopeEpoch += 1
    invalidateReadState(deviceId)
  }
  activeInstalledIdentity = identity
  activeInventoryMutationVersion = mutationVersion
  return {
    deviceId,
    runtimeInstanceId: executorStatus.runtimeInstanceId,
    account: auth.sha256,
    cloudScope,
    revision: installedCatalogRevision(),
  }
}

function assertInstalledReadCurrent(scope: AccountInstalledCatalogScope): void {
  if (
    scope.cloudScope !== readStoredPluginCloudScope() ||
    scope.revision !== installedCatalogRevision() ||
    (Boolean(getKnownLocalExecutorDeviceId()) &&
      scope.deviceId !== getKnownLocalExecutorDeviceId()?.trim()) ||
    activeInstalledIdentity !==
      JSON.stringify([scope.deviceId, scope.runtimeInstanceId, scope.account, scope.cloudScope])
  )
    throw new ExpiredPluginInventoryRequest()
}

async function verifyInstalledReadCurrent(scope: AccountInstalledCatalogScope): Promise<void> {
  const current = await ensureLocalExecutorStarted()
  if (
    current.runtimeInstanceId !== scope.runtimeInstanceId ||
    (current.deviceId?.trim() && current.deviceId.trim() !== scope.deviceId)
  )
    throw new ExpiredPluginInventoryRequest()
  const auth = await readInstalledAuthStatus(scope)
  assertInstalledReadCurrent(scope)
  if (auth.sha256 !== scope.account) {
    lastVerifiedInstalledScope = undefined
    throw new ExpiredPluginInventoryRequest()
  }
  lastVerifiedInstalledScope = scope
}

/** Display a verified fresh snapshot without making an auth probe its loading boundary. */
async function freshVerifiedReadState(): Promise<CachedPluginsState | null> {
  const scope = lastVerifiedInstalledScope
  if (!cachedState || !scope?.runtimeInstanceId) return null
  if (Date.now() - cachedStateAt >= READ_STATE_FRESH_TTL_MS) return null
  const current = await ensureLocalExecutorStarted()
  if (
    current.runtimeInstanceId !== scope.runtimeInstanceId ||
    current.deviceId?.trim() !== scope.deviceId
  )
    return null
  try {
    assertInstalledReadCurrent(scope)
  } catch (error) {
    if (error instanceof ExpiredPluginInventoryRequest) return null
    throw error
  }
  return cachedState &&
    Date.now() - cachedStateAt < READ_STATE_FRESH_TTL_MS &&
    readStateMatchesDevice(cachedState, scope.deviceId)
    ? cachedState
    : null
}

function requestPluginInstalled(
  scope: AccountInstalledCatalogScope,
  reuseRecent = false,
  bundledManifestGeneration = getBundledPluginManifestGeneration()
) {
  return installedCatalog.read(
    scope,
    () =>
      codexAppServerRequest<{
        marketplaces: CodexPluginMarketplaceEntry[]
      }>('plugin/installed', { cwds: null, installSuggestionPluginNames: null }),
    reuseRecent ? READ_STATE_FRESH_TTL_MS : 0,
    `plugin/installed:${bundledManifestGeneration}`
  )
}

async function codexAppServerRequest<T>(
  method: string,
  params: Record<string, unknown> = {}
): Promise<T> {
  await ensureLocalExecutorStarted()
  const startedAt = Date.now()
  try {
    const result = await requestLocalExecutor<T>('codex.app_server_request', {
      method,
      params,
    })
    const elapsedMs = Date.now() - startedAt
    // plugin/list and plugin/installed have been ~10s in production; keep a focused
    // breadcrumb so we can tell which nested method is still slow after local-kinds.
    if (method.startsWith('plugin/') || elapsedMs >= 1_000) {
      console.info('[Wework] codex.app_server_request', {
        method,
        elapsedMs,
        marketplaceKinds: params.marketplaceKinds ?? null,
      })
    }
    return result
  } catch (error) {
    const elapsedMs = Date.now() - startedAt
    const message = error instanceof Error ? error.message : String(error)
    const isCatalog = method === 'plugin/list'
    console.warn('[Wework] codex.app_server_request failed', {
      method,
      elapsedMs,
      marketplaceKinds: params.marketplaceKinds ?? null,
      // Challenge pages can contain large HTML payloads and session parameters.
      ...(isCatalog
        ? {
            httpStatus: message.match(/\b([45]\d{2})\b/)?.[1] ?? null,
            errorType: error instanceof Error ? error.name : 'Unknown',
          }
        : { error: message }),
    })
    throw error
  }
}

function selectedMarketplaceId(): string {
  if (typeof window === 'undefined') return ''
  return window.localStorage.getItem(SELECTED_MARKETPLACE_STORAGE_KEY) ?? ''
}

function installedPluginId(plugin: InstalledPlugin): unknown {
  const labels = plugin.metadata.labels
  if (!labels || typeof labels !== 'object') return null
  return (labels as Record<string, unknown>).id
}

function matchesInstalledPluginTrialLookup(
  plugin: InstalledPlugin,
  lookupId: string | number
): boolean {
  const normalized = String(lookupId).trim()
  if (!normalized) return false
  const labelId = installedPluginId(plugin)
  if (labelId != null && String(labelId) === normalized) return true

  const payload = plugin.spec.sourcePayload
  const payloadRecord = payload && typeof payload === 'object' ? payload : {}
  const cloudInstalledId = payloadRecord.cloudInstalledPluginId
  if (cloudInstalledId != null && String(cloudInstalledId) === normalized) return true

  const pluginKey = plugin.spec.source.pluginKey.trim()
  const marketplace =
    (typeof payloadRecord.marketplaceName === 'string' && payloadRecord.marketplaceName.trim()) ||
    (typeof plugin.metadata.namespace === 'string' && plugin.metadata.namespace.trim()) ||
    plugin.spec.source.marketplace ||
    plugin.spec.source.providerKey
  if (pluginKey && typeof marketplace === 'string' && marketplace.trim()) {
    if (`${pluginKey}@${marketplace.trim()}` === normalized) return true
  }
  return pluginKey.toLowerCase() === normalized.toLowerCase()
}

export async function writeCodexPluginEnabled(
  id: string | number,
  enabled: boolean
): Promise<void> {
  await writeCodexPluginEnabledConfig(id, enabled)
  clearLocalCodexPluginsReadStateCache()
}

async function writeCodexPluginEnabledConfig(id: string | number, enabled: boolean): Promise<void> {
  await codexAppServerRequest('config/value/write', {
    keyPath: pluginEnabledConfigKeyPath(id),
    value: enabled,
    mergeStrategy: 'upsert',
  })
}

export function pluginEnabledConfigKeyPath(id: string | number): string {
  return `plugins.${JSON.stringify(String(id))}.enabled`
}

export function installedPluginConfigId(
  plugin: InstalledPlugin,
  fallbackId: string | number
): string {
  const id = String(fallbackId)
  if (id.includes('@')) return id

  const payload = plugin.spec.sourcePayload
  const payloadRecord = payload && typeof payload === 'object' ? payload : {}
  const marketplace =
    (typeof payloadRecord.marketplaceName === 'string' && payloadRecord.marketplaceName.trim()) ||
    (typeof plugin.metadata.namespace === 'string' && plugin.metadata.namespace.trim()) ||
    plugin.spec.source.providerKey
  return `${plugin.spec.source.pluginKey}@${marketplace}`
}

function normalizedPluginIdentity(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

export function installedPluginMatchesReference(
  plugin: InstalledPlugin,
  reference: PluginIdentityReference
): boolean {
  if (plugin.spec.installState !== 'installed') return false
  const payload =
    plugin.spec.sourcePayload && typeof plugin.spec.sourcePayload === 'object'
      ? (plugin.spec.sourcePayload as Record<string, unknown>)
      : {}
  const pluginNames = [
    plugin.metadata.name,
    plugin.spec.source.pluginKey,
    plugin.spec.manifest.name,
    payload.pluginName,
  ]
  const marketplaceNames = [
    plugin.metadata.namespace,
    plugin.spec.source.providerKey,
    plugin.spec.source.marketplace,
    payload.marketplaceName,
  ]

  return (
    pluginNames.some(
      name => normalizedPluginIdentity(name) === normalizedPluginIdentity(reference.pluginName)
    ) &&
    marketplaceNames.some(
      name => normalizedPluginIdentity(name) === normalizedPluginIdentity(reference.marketplaceName)
    )
  )
}

export function installedPluginMatchesImportedPersonalPlugin(
  plugin: InstalledPlugin,
  pluginName: string
): boolean {
  const payload =
    plugin.spec.sourcePayload && typeof plugin.spec.sourcePayload === 'object'
      ? plugin.spec.sourcePayload
      : {}
  const marketplaceNames = [
    plugin.metadata.namespace,
    plugin.spec.source.marketplace,
    plugin.spec.source.providerKey,
    typeof payload.marketplaceName === 'string' ? payload.marketplaceName : '',
  ]
  return (
    plugin.spec.source.pluginKey === pluginName &&
    marketplaceNames.some(name => name === WEWORK_PERSONAL_MARKETPLACE_ID)
  )
}

interface EnsurePersonalPluginResult {
  pluginName: string
  marketplacePath: string
  pluginPath: string
  migrated: boolean
}

async function resolveWeworkPersonalMarketplacePath(
  state?: LocalCodexPluginsState | null
): Promise<string> {
  const current = state ?? cachedState
  const marketplace = current?.marketplaces.find(item => item.id === WEWORK_PERSONAL_MARKETPLACE_ID)
  if (marketplace && isLocalMarketplacePath(marketplace.path)) {
    return normalizeMarketplaceSource(marketplace.path)
  }
  const bundled =
    getInitializedBundledPluginMarketplace() ?? (await initializeBundledPluginMarketplace())
  if (bundled?.path && isLocalMarketplacePath(bundled.path)) {
    return normalizeMarketplaceSource(bundled.path)
  }
  const loaded = await readState()
  const loadedMarketplace = loaded.marketplaces.find(
    item => item.id === WEWORK_PERSONAL_MARKETPLACE_ID
  )
  if (loadedMarketplace && isLocalMarketplacePath(loadedMarketplace.path)) {
    return normalizeMarketplaceSource(loadedMarketplace.path)
  }
  throw new Error(`The ${WEWORK_PERSONAL_MARKETPLACE_ID} marketplace is unavailable`)
}

async function uninstallWeworkPersonalPluginLocally(pluginName: string): Promise<void> {
  await withBundledPluginUpdatesPaused(pluginName, async () => {
    const commit = await requestLocalExecutor<LocalPluginInstallCommitResult>(
      'runtime.codex.plugin.uninstall_local',
      { pluginName }
    )
    if (!commit.localCommitted) {
      throw new Error('Plugin did not reach its local uninstall commit')
    }
    clearLocalCodexPluginsReadStateCache()
  })
}

async function ensurePluginInWeworkPersonal(options: {
  sourceMarketplacePath: string
  pluginName: string
  installAfterMigrate?: boolean
}): Promise<EnsurePersonalPluginResult> {
  const destinationMarketplacePath = await resolveWeworkPersonalMarketplacePath()
  const ensured = await requestLocalExecutor<EnsurePersonalPluginResult>(
    'executor.plugins.personal.ensure',
    {
      sourceMarketplacePath: options.sourceMarketplacePath,
      destinationMarketplacePath,
      pluginName: options.pluginName,
    }
  )
  if (options.installAfterMigrate !== false && ensured.migrated) {
    try {
      await requestLocalExecutor('runtime.codex.plugin.install_local_first', {
        marketplacePath: codexMarketplaceManifestSource(ensured.marketplacePath),
        pluginName: ensured.pluginName,
      })
      resumeBundledPluginUpdates(ensured.pluginName)
    } catch (error) {
      // Migration already landed on disk; install can be retried on the next refresh.
      console.warn('[Wework] Failed to install migrated personal plugin', error)
    }
  }
  // `migrated: false` is a read-only idempotent hit. Do not
  // erase the just-written OpenAI catalog on every personal-plugin reconciliation.
  // A real migration reloads and persists a fresh snapshot in readState below.
  if (ensured.migrated) clearLocalCodexPluginsReadStateCache()
  return ensured
}

function isCodexRemoteInstallPluginName(pluginId: string, pluginName?: string): boolean {
  const trimmed = pluginId.trim()
  // Reject catalog-qualified ids (gmail@openai-curated-remote) and namespaced
  // ids. Also reject bare catalog names equal to plugin.name — Codex remote
  // install needs connector-style ids like plugin_connector_1p_*.
  if (!trimmed || trimmed.includes('@') || trimmed.includes(':')) return false
  if (!/^[A-Za-z0-9_~-]+$/.test(trimmed)) return false
  const bareName = pluginName?.trim().toLowerCase() || ''
  if (bareName && trimmed.toLowerCase() === bareName) return false
  return true
}

function pluginInstallName(item: PluginMarketplaceItem, localMarketplace: boolean): string {
  if (localMarketplace) return item.name
  const remoteId = item.remotePluginId?.trim() || ''
  if (remoteId && isCodexRemoteInstallPluginName(remoteId, item.name)) return remoteId
  const bareName = item.name.trim()
  if (bareName) return bareName
  const catalogId = String(item.id).trim()
  const at = catalogId.lastIndexOf('@')
  if (at > 0) return catalogId.slice(0, at)
  const colon = catalogId.indexOf(':')
  if (colon >= 0 && colon < catalogId.length - 1) return catalogId.slice(colon + 1)
  return catalogId
}

export function isRetriablePluginInstallCandidateError(message: string): boolean {
  return (
    /not found|unknown plugin|unexpected plugin id|invalid remote plugin id/i.test(message) ||
    /invalid plugin(?: name| id)?/i.test(message)
  )
}

function pushUniqueInstallCandidate(candidates: string[], value: string | null | undefined) {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (!trimmed || candidates.includes(trimmed)) return
  candidates.push(trimmed)
}

export async function resolveRemoteInstallPluginNames(
  marketplace: LocalCodexMarketplace,
  item: PluginMarketplaceItem,
  readDetail: typeof readPluginDetail = readPluginDetail
): Promise<string[]> {
  const candidates: string[] = []
  pushUniqueInstallCandidate(
    candidates,
    item.remotePluginId && isCodexRemoteInstallPluginName(item.remotePluginId, item.name)
      ? item.remotePluginId
      : ''
  )
  const catalogId = String(item.id).trim()
  if (isCodexRemoteInstallPluginName(catalogId, item.name)) {
    pushUniqueInstallCandidate(candidates, catalogId)
  }

  // plugin/list often omits remotePluginId and only returns gmail@marketplace /
  // bare gmail. plugin/read carries the connector-style id needed for install.
  if (candidates.length === 0) {
    try {
      const detail = await readDetail(marketplace, item.name)
      const summary = detail.summary
      pushUniqueInstallCandidate(
        candidates,
        summary?.remotePluginId && isCodexRemoteInstallPluginName(summary.remotePluginId, item.name)
          ? summary.remotePluginId
          : ''
      )
      pushUniqueInstallCandidate(
        candidates,
        summary?.id && isCodexRemoteInstallPluginName(summary.id, item.name) ? summary.id : ''
      )
    } catch (error) {
      console.warn('[Wework plugins] failed to resolve remote install plugin id', {
        marketplaceId: marketplace.id,
        pluginName: item.name,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  pushUniqueInstallCandidate(candidates, item.name)
  return candidates
}

function rememberSelectedMarketplaceId(id: string) {
  if (typeof window === 'undefined') return
  if (id) {
    window.localStorage.setItem(SELECTED_MARKETPLACE_STORAGE_KEY, id)
  } else {
    window.localStorage.removeItem(SELECTED_MARKETPLACE_STORAGE_KEY)
  }
}

function toDiskPersonalMarketplaceItem(
  plugin: PersonalMarketplacePluginSummary,
  marketplacePath: string
): PluginMarketplaceItem {
  const displayName = plugin.displayName?.trim() || plugin.name
  const description = plugin.description?.trim() || ''
  return {
    ...toMarketplaceItem(
      { name: WEWORK_PERSONAL_MARKETPLACE_ID, path: marketplacePath, plugins: [] },
      {
        id: `personal-disk:${plugin.name}`,
        remotePluginId: plugin.name,
        name: plugin.name,
        localVersion: plugin.version,
        source: { source: 'local', path: plugin.pluginPath || `./plugins/${plugin.name}` },
        installed: false,
        enabled: false,
        interface: {
          displayName,
          shortDescription: description,
          logo: plugin.logo ?? null,
          category: plugin.category ?? null,
        },
      }
    ),
    remotePluginId: plugin.name,
    installedLocally: false,
  }
}

/**
 * Lists wework-personal plugins from disk. Avoids Codex plugin/list (~10s reconcile)
 * so the personal-created tab can paint before app-server finishes.
 *
 * Does not wait for Codex app-server startup: Executor only reads disk and resolves
 * a default marketplace path when the in-memory bundled path is missing.
 */
export async function listPersonalMarketplacePluginsFromDisk(
  requireComplete = false
): Promise<PluginMarketplaceItem[]> {
  const listed = await readPersonalMarketplacePluginsFromDisk(requireComplete)
  if (!listed) return []
  return listed.plugins.map(plugin =>
    toDiskPersonalMarketplaceItem(
      plugin,
      plugin.marketplacePath || listed.marketplacePath || WEWORK_PERSONAL_MARKETPLACE_ID
    )
  )
}

async function readPersonalMarketplacePluginsFromDisk(
  requireComplete = false,
  requestedMarketplacePath?: string
): Promise<PersonalMarketplaceListResult | null> {
  if (!isElectronRuntime()) {
    if (requireComplete) throw new Error('Personal plugin source requires the desktop runtime')
    console.info('[Wework] personal marketplace disk list skipped', { reason: 'not-electron' })
    return null
  }
  const marketplacePath =
    requestedMarketplacePath ?? getInitializedBundledPluginMarketplace()?.path?.trim() ?? ''
  const listed = await requestLocalExecutor<PersonalMarketplaceListResult>(
    'executor.plugins.personal.list',
    { marketplacePath }
  )
  if (!listed || !Array.isArray(listed.plugins)) {
    throw new Error('Invalid personal plugin source inventory')
  }
  listed.plugins.forEach(plugin => {
    if (!plugin || typeof plugin.name !== 'string' || typeof plugin.pluginPath !== 'string')
      throw new Error('Invalid personal marketplace plugin')
    toDiskPersonalMarketplaceItem(plugin, listed.marketplacePath)
  })
  if (!listed.plugins.length) {
    console.info('[Wework] personal marketplace disk list empty', {
      marketplacePath: listed.marketplacePath || marketplacePath || null,
    })
    return listed
  }
  console.info('[Wework] personal marketplace disk list', {
    marketplacePath: listed.marketplacePath || marketplacePath || null,
    count: listed.plugins.length,
    names: listed.plugins.map(plugin => plugin.name),
  })
  return listed
}

function installedPersonalPackageSource(plugin: InstalledPlugin) {
  const marketplacePath = plugin.spec.sourcePayload?.marketplacePath
  if (typeof marketplacePath !== 'string' || !isLocalMarketplacePath(marketplacePath))
    throw new Error('Local plugin source path is unavailable')
  return {
    marketplacePath: normalizeMarketplaceSource(marketplacePath),
    pluginName: plugin.spec.source.pluginKey,
  }
}

function requireCurrentPluginSourceScope(isCurrent: () => boolean) {
  if (!isCurrent()) throw new Error('Plugin account changed; retry with the current account')
}

/** Display hints never authorize source installation: verify disk, registry and managed provenance. */
async function resolvePersonalPluginSource(item: PluginMarketplaceItem, isCurrent: () => boolean) {
  requireCurrentPluginSourceScope(isCurrent)
  const source = item.localPersonalSource
  const cloudPluginId = Number(item.id)
  if (
    item.accessRole !== 'owner' ||
    !Number.isSafeInteger(cloudPluginId) ||
    cloudPluginId <= 0 ||
    !source ||
    source.pluginName !== item.name ||
    !isLocalMarketplacePath(source.marketplacePath)
  )
    throw new Error('Published plugin source identity is unavailable; refresh and retry')
  const selectedMarketplacePath = normalizeMarketplaceSource(source.marketplacePath)
  const listed = await readPersonalMarketplacePluginsFromDisk(true, selectedMarketplacePath)
  requireCurrentPluginSourceScope(isCurrent)
  // Executor validates the requested directory against its owned personal root
  // and returns its canonical path, including filesystem aliases on macOS.
  if (!listed || !isLocalMarketplacePath(listed.marketplacePath)) {
    throw new Error('Published plugin source is unavailable; refresh and retry')
  }
  const marketplacePath = normalizeMarketplaceSource(listed.marketplacePath)
  const candidates = listed.plugins.filter(
    plugin =>
      plugin.name === source.pluginName &&
      normalizeMarketplaceSource(plugin.marketplacePath || listed.marketplacePath) ===
        marketplacePath
  )
  if (candidates?.length !== 1 || !isLocalMarketplacePath(candidates[0].pluginPath)) {
    throw new Error('Published plugin source is unavailable; refresh and retry')
  }
  const { links } = await readLocalPluginCloudLinks(marketplacePath)
  requireCurrentPluginSourceScope(isCurrent)
  const linked = Array.isArray(links)
    ? links.filter(link => link.localPluginName === source.pluginName)
    : []
  if (linked.length !== 1 || linked[0].cloudPluginId !== cloudPluginId) {
    throw new Error('Published plugin source is linked to another plugin or has no author link')
  }
  const managed = await listWegentStorePluginsFromDisk(true)
  requireCurrentPluginSourceScope(isCurrent)
  const pluginPath = candidates[0].pluginPath.replace(/[\\/]+$/, '')
  if (managed.some(plugin => catalogRecord(plugin.spec.manifest?.source).path === pluginPath)) {
    throw new Error('Managed plugin packages cannot be installed as an author source')
  }
  return { marketplacePath, selectedMarketplacePath, pluginName: source.pluginName, cloudPluginId }
}

function catalogItemId(
  marketplace: CodexPluginMarketplaceEntry,
  plugin: CodexPluginSummary
): string {
  // Keep built-in / personal ids stable for cloud merge and install lookups. Namespace
  // user-added marketplace rows so they never collide with cloud numeric plugin ids.
  if (isBuiltInMarketplaceId(marketplace.name) || isPersonalMarketplaceId(marketplace.name)) {
    return String(plugin.id)
  }
  return `${marketplace.name}:${plugin.id}`
}

function featuredPluginIdSet(featuredPluginIds: string[] | null | undefined): Set<string> {
  const ids = new Set<string>()
  for (const value of featuredPluginIds ?? []) {
    const trimmed = String(value || '').trim()
    if (trimmed) ids.add(trimmed)
  }
  return ids
}

function isFeaturedMarketplacePlugin(
  marketplace: CodexPluginMarketplaceEntry,
  plugin: CodexPluginSummary,
  featuredIds: Set<string>
): boolean {
  if (featuredIds.size === 0) return false
  const candidates = [
    plugin.id,
    plugin.remotePluginId,
    plugin.name,
    catalogItemId(marketplace, plugin),
    `${plugin.name}@${marketplace.name}`,
  ]
  return candidates.some(candidate => {
    const value = String(candidate || '').trim()
    return value !== '' && featuredIds.has(value)
  })
}

function marketplaceInfo(marketplace: CodexPluginMarketplaceEntry): LocalCodexMarketplace {
  return {
    id: marketplace.name,
    name: marketplace.interface?.displayName?.trim() || marketplace.name,
    path: marketplace.path ?? marketplace.name,
  }
}

export function toMarketplaceItem(
  marketplace: CodexPluginMarketplaceEntry,
  plugin: CodexPluginSummary,
  detail?: CodexPluginDetail | null,
  featuredIds: Set<string> = new Set()
): PluginMarketplaceItem {
  const components = pluginComponents(detail)
  const source = localMarketplaceSource(marketplace)
  const resolvedInterface = resolvePluginInterfaceAssets(marketplace, plugin, detail)
  const pluginInterface = resolvedInterface as
    | (PluginInterface & {
        tags?: string[]
        keywords?: string[]
        categories?: string[]
      })
    | null
    | undefined
  const remotePluginId =
    (typeof plugin.remotePluginId === 'string' &&
    isCodexRemoteInstallPluginName(plugin.remotePluginId, plugin.name)
      ? plugin.remotePluginId.trim()
      : '') ||
    (typeof plugin.id === 'string' && isCodexRemoteInstallPluginName(plugin.id, plugin.name)
      ? plugin.id.trim()
      : '') ||
    ''
  return {
    id: catalogItemId(marketplace, plugin),
    remotePluginId,
    name: plugin.name,
    displayName: pluginDisplayName(plugin),
    description: pluginDescription(plugin, detail),
    version: plugin.localVersion ?? null,
    author: resolvedInterface?.developerName ?? null,
    visibility: source.visibility,
    featured: isFeaturedMarketplacePlugin(marketplace, plugin, featuredIds),
    installed: plugin.installed,
    installedPluginId: plugin.installed ? plugin.id : null,
    enabled: plugin.enabled,
    sourceType: 'marketplace',
    interface: resolvedInterface,
    components,
    manifest: {
      name: plugin.name,
      id: plugin.id,
      marketplaceId: marketplace.name,
      marketplacePath: marketplace.path ?? null,
      source: plugin.source ?? null,
      installPolicy: plugin.installPolicy ?? null,
      authPolicy: plugin.authPolicy ?? null,
      availability: plugin.availability ?? null,
      disabledReason: plugin.disabledReason ?? null,
      eligiblePlanTypes: plugin.eligiblePlanTypes ?? null,
      tags: pluginInterface?.tags ?? [],
      keywords: [...(plugin.keywords ?? []), ...(pluginInterface?.keywords ?? [])],
      categories: pluginInterface?.categories ?? [],
    },
    ownerUserId: 0,
    sourceProvider: source.sourceProvider,
    sourceLabel: source.sourceLabel,
  }
}

/** Read authoritative managed inventory without cached or partial results. */
export async function readPluginReconciliationInventory(): Promise<InstalledPlugin[]> {
  const inventory = await requestLocalExecutor<WegentStoreListResult>('executor.plugins.store.list')
  if (inventory.supportsPluginReconciliation !== true || !Array.isArray(inventory.plugins)) {
    throw new Error('Update the desktop runtime to check plugin installations')
  }
  return inventory.plugins.map(plugin => toWegentStoreInstalledPlugin(plugin, inventory.storePath))
}

/**
 * Lists packages referenced by the active capability manifest. Avoids Codex
 * plugin/list so installed enterprise ZIPs can paint without scanning caches.
 */
export async function listWegentStorePluginsFromDisk(
  requireComplete = false
): Promise<InstalledPlugin[]> {
  if (!isElectronRuntime()) return []
  const cloudScope = readStoredPluginCloudScope()
  const key = JSON.stringify([
    getKnownLocalExecutorDeviceId(),
    getKnownLocalExecutorRuntimeInstanceId(),
    installedCatalogRevision(),
    cloudScope,
  ])
  const pending =
    (!requireComplete && inflightWegentStoreList?.key === key
      ? inflightWegentStoreList.pending
      : null) ??
    requestLocalExecutor<WegentStoreListResult>('executor.plugins.store.list')
      .then(listed => {
        if (cloudScope !== readStoredPluginCloudScope()) throw new ExpiredPluginInventoryRequest()
        if (!listed || !Array.isArray(listed.plugins))
          throw new Error('Invalid local plugin inventory')
        if (!listed.plugins.length) {
          console.info('[Wework] wegent store disk list empty', {
            storePath: listed.storePath || null,
          })
          return [] as InstalledPlugin[]
        }
        console.info('[Wework] wegent store disk list', {
          storePath: listed.storePath || null,
          count: listed.plugins.length,
          names: listed.plugins.map(plugin => plugin.name),
        })
        return listed.plugins.map(plugin =>
          toWegentStoreInstalledPlugin(plugin, listed.storePath || plugin.pluginPath)
        )
      })
      .finally(() => {
        if (inflightWegentStoreList?.pending === pending) inflightWegentStoreList = null
      })
  inflightWegentStoreList = { key, pending }
  return pending
}

/** A disk read replaces only personal membership; other Codex markets stay intact. */
function codexAndPersonalInstallations(
  sources: CachedPluginsState['installedSources']
): InstalledPlugin[] {
  const codex = sources?.codex ?? []
  if (sources?.personal === undefined) return codex
  return [
    ...codex.filter(plugin => !isPersonalMarketplaceId(installedPluginMarketplaceId(plugin) ?? '')),
    ...sources.personal,
  ]
}

/** Reads installed local packages without starting either Codex online catalog. */
export async function listLocalInstalledPluginsFromDisk(): Promise<InstalledPlugin[]> {
  return (await readLocalInstalledInventoryFromDisk()).items
}

export async function readLocalInstalledInventoryFromDisk(): Promise<LocalPluginInventoryRead> {
  if (!isElectronRuntime()) return { items: [] }
  const deviceId = getKnownLocalExecutorDeviceId()?.trim() ?? ''
  const runtimeInstanceId = getKnownLocalExecutorRuntimeInstanceId()
  const cloudScope = readStoredPluginCloudScope()
  resetInMemoryReadStateForDevice(deviceId)
  const revision = installedCatalogRevision()
  const readDisk = () =>
    readAndPublishDiskInstalledInventory(deviceId, runtimeInstanceId, revision, cloudScope)
  if (!deviceId || !runtimeInstanceId) return readDisk()
  const key = JSON.stringify([
    deviceId,
    runtimeInstanceId,
    revision,
    cloudScope,
    getInitializedBundledPluginMarketplace()?.path,
  ])
  const existing = inflightLocalDiskInventory.get(key)
  if (existing) return existing
  // Start with the current Runtime before a device or account switch can intervene.
  const pending = readDisk().finally(() => {
    if (inflightLocalDiskInventory.get(key) === pending) inflightLocalDiskInventory.delete(key)
  })
  inflightLocalDiskInventory.set(key, pending)
  return pending
}

async function readAndPublishDiskInstalledInventory(
  deviceId: string,
  runtimeInstanceId: string | null,
  revision: string,
  cloudScope: string | null
): Promise<LocalPluginInventoryRead> {
  const generation = nextReadStateGeneration++
  const { installedSources: diskSources, ...read } = await readDiskInstalledInventory(deviceId)
  if (cloudScope !== readStoredPluginCloudScope()) throw new ExpiredPluginInventoryRequest()
  const previous = readStateMatchesDevice(cachedState, deviceId) ? cachedState : null
  if (
    deviceId &&
    deviceId === getKnownLocalExecutorDeviceId() &&
    runtimeInstanceId === getKnownLocalExecutorRuntimeInstanceId() &&
    revision === installedCatalogRevision() &&
    generation >= cachedStateGeneration
  ) {
    const installedSources = { ...previous?.installedSources, ...diskSources }
    cachedState = {
      ...(previous ?? emptyState),
      deviceId,
      cloudScope,
      installedSources,
      sourceReads: { ...previous?.sourceReads, ...read.sourceReads },
      installedPartial: read.partial || previous?.installedPartial,
      partial: read.partial || previous?.partial,
      installedPlugins: mergeLocalInstalledWithStorePackages(
        codexAndPersonalInstallations(installedSources),
        installedSources.store ?? []
      ),
    }
    cachedStateGeneration = generation
  }
  return {
    items: read.items,
    deviceId: read.deviceId,
    partial: read.partial,
    sourceReads: read.sourceReads,
  }
}

/** Read sources without publishing intermediate cache state into a newer full read. */
async function readDiskInstalledInventory(
  deviceId: string,
  options: { requireComplete?: boolean; skipCloudLinks?: boolean } = {}
) {
  const cloudScope = readStoredPluginCloudScope()
  const generation = nextReadStateGeneration++
  const [personalResult, storeResult, configResult] = await Promise.allSettled([
    readPersonalMarketplacePluginsFromDisk(),
    listWegentStorePluginsFromDisk(options.requireComplete),
    requestLocalExecutor<LocalCodexLocalConfig>('executor.codex_home.config.read').then(config => {
      if (
        !config ||
        [config.enabledPluginKeys, config.disabledPluginKeys].some(
          keys =>
            keys !== undefined &&
            (!Array.isArray(keys) || keys.some(key => typeof key !== 'string'))
        )
      )
        throw new Error('Invalid local plugin configuration')
      return config
    }),
  ])
  if (options.requireComplete) {
    const failed = [personalResult, storeResult, configResult].find(
      result => result.status === 'rejected'
    )
    if (failed?.status === 'rejected') throw failed.reason
  }
  const personal = personalResult.status === 'fulfilled' ? personalResult.value : null
  const config = configResult.status === 'fulfilled' ? configResult.value : null
  let linksFailed = false
  const cloudLinks =
    personal?.marketplacePath && !options.skipCloudLinks
      ? await readLocalPluginCloudLinks(personal.marketplacePath).catch(error => {
          if (options.requireComplete) throw error
          linksFailed = true
          return null
        })
      : null
  if (cloudScope !== readStoredPluginCloudScope()) throw new ExpiredPluginInventoryRequest()
  // Other reads can update the catalog while these disk requests are in flight.
  const previous = readStateMatchesDevice(cachedState, deviceId) ? cachedState : null
  if (
    [personalResult, storeResult, configResult].every(result => result.status === 'rejected') &&
    !previous?.installedSources
  ) {
    throw (personalResult as PromiseRejectedResult).reason
  }
  let personalInstalled =
    previous?.installedSources?.personal ??
    previous?.installedSources?.codex?.filter(plugin =>
      isPersonalMarketplaceId(installedPluginMarketplaceId(plugin) ?? '')
    ) ??
    []
  let partial =
    linksFailed ||
    [personalResult, storeResult, configResult].some(result => result.status === 'rejected')
  let personalComplete =
    Boolean(personal && config) ||
    personal?.plugins.length === 0 ||
    Boolean(config && !(config.enabledPluginKeys?.length || config.disabledPluginKeys?.length))
  try {
    personalInstalled = personalInstalledFromDisk(personal, config, personalInstalled)
  } catch (error) {
    partial = true
    personalComplete = false
    if (options.requireComplete) throw error
    if (storeResult.status === 'rejected' && !previous) throw error
  }
  personalInstalled = applyPluginCloudLinks(personalInstalled, cloudLinks?.links ?? [], {
    authoritative: Boolean(personal?.marketplacePath) && !options.skipCloudLinks,
    retainCachedDeviceId: linksFailed || options.skipCloudLinks ? deviceId : undefined,
    mismatchedAccountPluginNames: cloudLinks?.mismatchedAccountPluginNames,
  })
  const storePlugins =
    storeResult.status === 'fulfilled'
      ? storeResult.value
      : (previous?.installedSources?.store ?? [])
  const sourceReads: LocalPluginInventoryRead['sourceReads'] = {
    personal: { status: personalComplete ? 'fulfilled' : 'rejected', items: personalInstalled },
    store: { status: storeResult.status, items: storePlugins },
  }
  return {
    items: mergeLocalInstalledWithStorePackages(personalInstalled, storePlugins),
    deviceId,
    partial,
    sourceReads,
    generation,
    installedSources: {
      ...(previous?.installedSources?.personal !== undefined
        ? { personal: previous.installedSources.personal }
        : {}),
      ...(personalComplete ? { personal: personalInstalled } : {}),
      store: storePlugins,
    },
  }
}

function filteredMarketplaces(
  marketplaces: CodexPluginMarketplaceEntry[],
  marketplaceId?: string
): CodexPluginMarketplaceEntry[] {
  const normalized = marketplaceId?.trim()
  if (!normalized) return marketplaces
  return marketplaces.filter(marketplace => marketplace.name === normalized)
}

function withInitializedBundledMarketplace(
  marketplaces: CodexPluginMarketplaceEntry[]
): CodexPluginMarketplaceEntry[] {
  const bundled = getInitializedBundledPluginMarketplace()
  if (!bundled || marketplaces.some(marketplace => marketplace.name === bundled.id)) {
    return marketplaces
  }
  return [
    ...marketplaces,
    {
      name: bundled.id,
      path: bundled.path,
      interface: { displayName: bundled.id },
      plugins: [],
    },
  ]
}

async function readPluginDetail(
  marketplace: LocalCodexMarketplace,
  pluginName: string,
  options: PluginDetailReadOptions = {}
): Promise<CodexPluginDetail> {
  const scope = await captureInstalledReadScope()
  const accountEpoch = getPluginMarketplaceAccountEpoch()
  const identity = JSON.stringify([scope, accountEpoch])
  const key = JSON.stringify([
    marketplace.id,
    marketplace.path,
    pluginName,
    options.version ?? null,
  ])
  return pluginDetails.read(
    identity,
    key,
    async previous => {
      const detail = await loadPluginDetail(marketplace, pluginName, previous)
      await verifyInstalledReadCurrent(scope)
      if (accountEpoch !== getPluginMarketplaceAccountEpoch())
        throw new ExpiredPluginInventoryRequest()
      return detail
    },
    options.refresh
  )
}

async function loadPluginDetail(
  marketplace: LocalCodexMarketplace,
  pluginName: string,
  previous?: CodexPluginDetail
): Promise<CodexPluginDetail> {
  const localMarketplace = isLocalMarketplacePath(marketplace.path)
  const response = await codexAppServerRequest<{ plugin: CodexPluginDetail }>('plugin/read', {
    marketplacePath: localMarketplace ? codexMarketplaceManifestSource(marketplace.path) : null,
    remoteMarketplaceName: localMarketplace ? null : marketplace.id,
    pluginName,
  })
  if (!localMarketplace) return response.plugin

  try {
    const manifest = await requestLocalExecutor<{
      connectors?: CodexPluginConnector[]
      configuration?: CodexPluginDetail['configuration']
    }>('executor.plugins.manifest.read', {
      marketplacePath: marketplace.path,
      pluginName,
    })
    const connectors = manifest?.connectors
    return {
      ...response.plugin,
      // The package owns host-specific fields that plugin/read may not preserve.
      ...(Array.isArray(connectors) ? { connectors } : {}),
      configuration: manifest?.configuration
        ? {
            title: manifest.configuration.title ?? null,
            description: manifest.configuration.description ?? null,
            ...(manifest.configuration.errorCode === 'plugin_configuration_invalid'
              ? { errorCode: 'plugin_configuration_invalid' as const }
              : {}),
          }
        : null,
    }
  } catch (error) {
    console.warn('[Wework plugins] failed to read local plugin manifest', {
      marketplaceId: marketplace.id,
      pluginName,
      error: getErrorMessage(error, 'unknown error'),
    })
    return {
      ...response.plugin,
      ...(!response.plugin.connectors && previous?.connectors
        ? { connectors: previous.connectors }
        : {}),
      configuration: {
        title: previous?.configuration?.title ?? null,
        description: previous?.configuration?.description ?? null,
        errorCode: 'plugin_configuration_read_failed',
      },
    }
  }
}

function filterPluginItems(
  items: PluginMarketplaceItem[],
  query?: string
): PluginMarketplaceItem[] {
  return rankMarketplaceSearchResults(items, query ?? '')
}

export function applyPluginCloudLinks(
  installedPlugins: InstalledPlugin[],
  cloudLinks: LocalPluginCloudLink[],
  options: {
    authoritative?: boolean
    retainCachedDeviceId?: string
    mismatchedAccountPluginNames?: ReadonlySet<string>
  } = {}
): InstalledPlugin[] {
  const previous =
    options.retainCachedDeviceId &&
    readStateMatchesDevice(cachedState, options.retainCachedDeviceId)
      ? cachedState.installedPlugins
      : []
  const linksByPluginName = new Map(cloudLinks.map(link => [link.localPluginName, link]))
  return installedPlugins.map(plugin => {
    const sourcePayload = plugin.spec.sourcePayload ?? {}
    const marketplaceName =
      plugin.spec.source.marketplace ||
      (typeof sourcePayload.marketplaceName === 'string' ? sourcePayload.marketplaceName : '') ||
      plugin.spec.source.providerKey
    if (!isPersonalMarketplaceId(marketplaceName)) return plugin
    const pluginName =
      (typeof sourcePayload.pluginName === 'string' && sourcePayload.pluginName.trim()) ||
      plugin.spec.source.pluginKey
    const link = linksByPluginName.get(pluginName)
    const accountMismatch = options.mismatchedAccountPluginNames?.has(pluginName) === true
    const payload = { ...sourcePayload }
    const retained = previous.find(
      item =>
        isPersonalMarketplaceId(installedPluginMarketplaceId(item) ?? '') &&
        item.spec.source.pluginKey === plugin.spec.source.pluginKey
    )?.spec.sourcePayload
    if (options.authoritative !== false || options.retainCachedDeviceId) {
      for (const key of [
        'cloudPluginId',
        'cloudReleaseId',
        'cloudInstalledPluginId',
        'cloudAccountMismatch',
      ]) {
        if (
          !(
            key === 'cloudInstalledPluginId' &&
            link &&
            sourcePayload.cloudPluginId === link.cloudPluginId
          )
        )
          delete payload[key]
        if (!accountMismatch && retained?.[key] !== undefined) payload[key] = retained[key]
      }
    }
    if (accountMismatch) {
      for (const key of ['cloudPluginId', 'cloudReleaseId', 'cloudInstalledPluginId'])
        delete payload[key]
      payload.cloudAccountMismatch = true
    } else if (link || options.mismatchedAccountPluginNames !== undefined)
      delete payload.cloudAccountMismatch
    return {
      ...plugin,
      spec: {
        ...plugin.spec,
        sourcePayload: {
          ...payload,
          ...(link
            ? { cloudPluginId: link.cloudPluginId, cloudReleaseId: link.cloudReleaseId }
            : {}),
        },
      },
    }
  })
}

export function pluginMarketplaceIdentity(pluginName: string, marketplaceName: string): string {
  const plugin = pluginName.trim().toLowerCase()
  const rawMarketplace = marketplaceName.trim().toLowerCase()
  const marketplace = isPersonalMarketplaceId(rawMarketplace)
    ? WEWORK_PERSONAL_MARKETPLACE_ID
    : isWegentCloudMarketplace(rawMarketplace)
      ? INTERNAL_DEVICE_MARKETPLACE_ID
      : rawMarketplace
  return plugin && marketplace ? `${plugin}@${marketplace}` : ''
}

/** UI catalog rows for user-added markets use `${marketplace}:${codexPluginId}`. */
function splitNamespacedCatalogPluginId(
  pluginId: string
): { marketplaceName: string; innerId: string } | null {
  const trimmedId = pluginId.trim()
  const separator = trimmedId.indexOf(':')
  if (separator <= 0 || separator >= trimmedId.length - 1) return null
  const marketplaceName = trimmedId.slice(0, separator).trim()
  const innerId = trimmedId.slice(separator + 1).trim()
  // Marketplace ids are slug-like; skip Windows paths / URLs.
  if (!marketplaceName || !innerId) return null
  if (/[\\/]/.test(marketplaceName) || marketplaceName.includes('://')) return null
  return { marketplaceName, innerId }
}

function denamespacedCatalogPluginId(pluginId: string, marketplaceName: string): string {
  const trimmedMarketplace = marketplaceName.trim()
  if (!trimmedMarketplace) return splitNamespacedCatalogPluginId(pluginId)?.innerId ?? ''
  const split = splitNamespacedCatalogPluginId(pluginId)
  if (!split || split.marketplaceName !== trimmedMarketplace) return ''
  return split.innerId
}

/**
 * Codex treats ids matching `[A-Za-z0-9_-~]+` as remote ChatGPT plugin ids.
 * Bare local plugin names (e.g. `desktop-e2e-plugin`) match and incorrectly
 * require remote-catalog auth during uninstall.
 */
function looksLikeCodexRemotePluginId(pluginId: string): boolean {
  const trimmed = pluginId.trim()
  return trimmed.length > 0 && /^[A-Za-z0-9_~-]+$/.test(trimmed)
}

function isRetriablePluginUninstallCandidateError(message: string): boolean {
  return (
    /not found|not installed|unknown plugin|unexpected plugin id/i.test(message) ||
    /invalid remote plugin id/i.test(message) ||
    // After unrestricted plugin/list syncs openai-curated-remote, Codex may try to
    // resolve the remote catalog while probing a bare/namespaced uninstall id.
    /chatgpt authentication required for remote plugin catalog/i.test(message) ||
    /resolve remote plugin before uninstall/i.test(message)
  )
}

function resolveLocalUninstallIdentity(input: {
  requestedId: string
  pluginName: string
  marketplaceName: string
  remotePluginId: string
  marketplaceItemId: string
  installedId: string
}): { pluginName: string; marketplaceName: string; qualifiedId: string } {
  let marketplaceName = input.marketplaceName.trim()
  let pluginName = input.pluginName.trim()

  for (const candidate of [
    input.requestedId,
    input.marketplaceItemId,
    input.installedId,
    input.remotePluginId,
  ]) {
    const namespaced = splitNamespacedCatalogPluginId(candidate)
    if (namespaced) {
      if (!marketplaceName) marketplaceName = namespaced.marketplaceName
      const at = namespaced.innerId.indexOf('@')
      const innerName = at > 0 ? namespaced.innerId.slice(0, at) : namespaced.innerId
      if (!pluginName || looksLikeCodexRemotePluginId(pluginName) || pluginName.includes(':')) {
        pluginName = innerName
      }
      if (!marketplaceName && at > 0) {
        marketplaceName = namespaced.innerId.slice(at + 1)
      }
      continue
    }
    const at = candidate.trim().indexOf('@')
    if (at <= 0) continue
    if (!pluginName || looksLikeCodexRemotePluginId(pluginName)) {
      pluginName = candidate.trim().slice(0, at)
    }
    if (!marketplaceName) marketplaceName = candidate.trim().slice(at + 1)
  }

  const qualifiedId =
    pluginName && marketplaceName && !pluginName.includes('@')
      ? `${pluginName}@${marketplaceName}`
      : pluginName.includes('@')
        ? pluginName
        : ''
  return { pluginName, marketplaceName, qualifiedId }
}

/**
 * Build uninstall id probes for Codex plugin/uninstall.
 * Local markets must use `name@marketplace`. Bare alphanumeric ids are remote
 * ChatGPT plugin ids and must not be probed for local uninstalls.
 */
function buildPluginUninstallCandidateIds(input: {
  requestedId: string
  pluginName: string
  marketplaceName: string
  remotePluginId: string
  marketplaceItemId: string
  installedId: string
}): string[] {
  const resolved = resolveLocalUninstallIdentity(input)
  const denamespacedRequested = denamespacedCatalogPluginId(
    input.requestedId,
    resolved.marketplaceName
  )
  const denamespacedItem = denamespacedCatalogPluginId(
    input.marketplaceItemId,
    resolved.marketplaceName
  )
  const remoteOpenAi = isOpenAiOfficialMarketplaceId(resolved.marketplaceName)
  const localNativeIds = [
    resolved.qualifiedId,
    denamespacedRequested.includes('@') ? denamespacedRequested : '',
    denamespacedItem.includes('@') ? denamespacedItem : '',
    input.installedId.includes('@') ? input.installedId : '',
    input.requestedId.includes('@') && !input.requestedId.includes(':') ? input.requestedId : '',
    // If denamespaced inner id is bare, rebuild the qualified local id.
    denamespacedRequested && !denamespacedRequested.includes('@') && resolved.marketplaceName
      ? `${denamespacedRequested}@${resolved.marketplaceName}`
      : '',
    denamespacedItem && !denamespacedItem.includes('@') && resolved.marketplaceName
      ? `${denamespacedItem}@${resolved.marketplaceName}`
      : '',
  ]
  const ordered = remoteOpenAi
    ? [
        // Remote OpenAI installs often require the connector-style remotePluginId.
        input.remotePluginId,
        ...localNativeIds,
        input.requestedId,
        input.pluginName,
        input.marketplaceItemId,
        input.installedId,
      ]
    : [
        ...localNativeIds,
        // Keep non-remote-shaped leftovers last; never probe bare remote-shaped
        // local names — they force ChatGPT remote-catalog auth.
        !looksLikeCodexRemotePluginId(input.remotePluginId) ? input.remotePluginId : '',
        !looksLikeCodexRemotePluginId(input.requestedId) && !input.requestedId.includes(':')
          ? input.requestedId
          : '',
      ]
  return Array.from(new Set(ordered.filter(value => Boolean(value && String(value).trim()))))
}

function marketplaceItemInstallIdentity(item: PluginMarketplaceItem): string {
  const marketplaceId =
    typeof item.manifest?.marketplaceId === 'string' ? item.manifest.marketplaceId : ''
  // Cloud Wework listings often omit marketplaceId; treat release-backed rows as wegent
  // so local wegent installs (快速建站 etc.) overlay onto the catalog card immediately.
  const marketplaceName =
    marketplaceId || (item.latestReleaseId != null ? INTERNAL_DEVICE_MARKETPLACE_ID : '')
  return pluginMarketplaceIdentity(item.name, marketplaceName)
}

export function applyInstalledPluginsToMarketplaceItems(
  items: PluginMarketplaceItem[],
  installedPlugins: InstalledPlugin[]
): PluginMarketplaceItem[] {
  const installedByIdentity = new Map<string, InstalledPlugin>()
  const installedByCloudId = new Map<string, InstalledPlugin>()
  const installedByAccountId = new Map<string, InstalledPlugin>()
  for (const plugin of installedPlugins) {
    const marketplace =
      plugin.spec.source.marketplace ||
      plugin.spec.source.providerKey ||
      (typeof plugin.spec.sourcePayload?.marketplaceName === 'string'
        ? plugin.spec.sourcePayload.marketplaceName
        : plugin.metadata.namespace)
    const marketplaceName = typeof marketplace === 'string' ? marketplace : ''
    const identity = pluginMarketplaceIdentity(
      String(plugin.spec.source.pluginKey || plugin.metadata.name || ''),
      marketplaceName
    )
    if (identity) installedByIdentity.set(identity, plugin)
    const cloudId = plugin.spec.pluginId ?? plugin.spec.sourcePayload?.cloudPluginId
    if (cloudId != null) installedByCloudId.set(String(cloudId), plugin)
    const accountId = plugin.spec.sourcePayload?.cloudInstalledPluginId
    if (accountId != null) installedByAccountId.set(String(accountId), plugin)
  }

  return items.map(item => {
    const cloudItem = typeof item.id === 'number' && item.latestReleaseId != null
    const installed =
      (cloudItem
        ? (installedByCloudId.get(String(item.id)) ??
          installedByAccountId.get(String(item.installedPluginId)))
        : undefined) ?? installedByIdentity.get(marketplaceItemInstallIdentity(item))
    if (!installed) {
      const marketplaceId =
        typeof item.manifest?.marketplaceId === 'string' ? item.manifest.marketplaceId : ''
      if (item.installed && isOpenAiOfficialRemoteMarketplaceId(marketplaceId)) {
        return {
          ...item,
          installed: false,
          installedLocally: false,
          installedPluginId: null,
          enabled: false,
        }
      }
      return item
    }
    const id = installedPluginId(installed)
    const installedLocally =
      typeof installed.spec.pluginId !== 'number' ||
      installed.spec.sourcePayload?.localPresent === true
    const installedVersion =
      (typeof installed.spec.sourcePayload?.localVersion === 'string'
        ? installed.spec.sourcePayload.localVersion.trim()
        : '') ||
      installed.spec.version?.trim() ||
      null
    const catalogVersion = (item.version ?? '').trim()
    const localVersionLags = Boolean(
      installedVersion && catalogVersion && installedVersion !== catalogVersion
    )
    if (
      item.installed &&
      item.installedPluginId != null &&
      !installedLocally &&
      item.enabled === installed.spec.enabled &&
      !localVersionLags
    ) {
      return item
    }
    return {
      ...item,
      installed: true,
      installedPluginId:
        item.installedPluginId ??
        (installed.spec.sourcePayload?.cloudInstalledPluginId as string | number | undefined) ??
        (typeof id === 'string' || typeof id === 'number' ? id : null),
      installedLocally: item.installedLocally || installedLocally,
      installedVersion: installedVersion || item.installedVersion || null,
      enabled: installed.spec.enabled,
      updateAvailable: Boolean(item.updateAvailable) || localVersionLags,
      currentDeviceInstallation: item.currentDeviceInstallation,
    }
  })
}

function applyLocalCatalogMembership(
  items: PluginMarketplaceItem[],
  installedPlugins: InstalledPlugin[]
): PluginMarketplaceItem[] {
  return applyInstalledPluginsToMarketplaceItems(
    items.map(item => ({
      ...item,
      installed: false,
      installedLocally: false,
      installedPluginId: null,
      enabled: false,
    })),
    installedPlugins
  )
}

async function readState(
  params: {
    query?: string
    marketplaceId?: string
    mergeAllMarketplaces?: boolean
    marketplaceKinds?: Array<'local'>
    refresh?: boolean
    reuseInstalledInventory?: boolean
  } = {}
): Promise<LocalCodexPluginsState> {
  if (!isDesktopRuntime()) return emptyState
  const cloudScope = readStoredPluginCloudScope()
  const paramsKey = readStateParamsKey(params, cloudScope)
  if (!params.refresh) {
    const fresh = await freshVerifiedReadState()
    if (cloudScope !== readStoredPluginCloudScope()) throw new ExpiredPluginInventoryRequest()
    if (fresh && cachedStateParamsKey === paramsKey)
      return withFilteredMarketplaceItems(fresh, params.query)
  }
  const scope = await captureInstalledReadScope(cloudScope)
  assertInstalledReadCurrent(scope)
  const deviceId = scope.deviceId
  hydrateReadStateCacheFromSession(deviceId)
  if (
    !params.refresh &&
    cachedState &&
    cachedStateParamsKey === paramsKey &&
    Date.now() - cachedStateAt < READ_STATE_FRESH_TTL_MS
  ) {
    return withFilteredMarketplaceItems(cachedState, params.query)
  }

  const existingInflight = !params.refresh ? inflightReadState.get(paramsKey) : undefined
  if (existingInflight) {
    // Stale-while-revalidate: if we already have a snapshot, paint it now while the
    // in-flight plugin/list (~10s) finishes. Callers that need a hard refresh pass
    // refresh: true and wait on the network path below.
    if (!params.refresh && cachedState && cachedStateParamsKey === paramsKey) {
      return withFilteredMarketplaceItems(cachedState, params.query)
    }
    const state = await existingInflight
    assertInstalledReadCurrent(scope)
    return withFilteredMarketplaceItems(state, params.query)
  }

  if (!params.refresh && cachedState && cachedStateParamsKey === paramsKey) {
    const loadPromise = loadReadStateSnapshot(params, paramsKey, scope)
    inflightReadState.set(paramsKey, loadPromise)
    void loadPromise
      .catch(error => {
        console.warn('[Wework] background local Codex plugin refresh failed', error)
      })
      .finally(() => {
        if (inflightReadState.get(paramsKey) === loadPromise) {
          inflightReadState.delete(paramsKey)
        }
      })
    return withFilteredMarketplaceItems(cachedState, params.query)
  }

  const loadPromise = loadReadStateSnapshot(params, paramsKey, scope)
  inflightReadState.set(paramsKey, loadPromise)
  try {
    const state = await loadPromise
    assertInstalledReadCurrent(scope)
    return withFilteredMarketplaceItems(state, params.query)
  } finally {
    if (inflightReadState.get(paramsKey) === loadPromise) {
      inflightReadState.delete(paramsKey)
    }
  }
}

const MAX_SAME_SCOPE_READ_STATE_RETRIES = 3

async function readStateAcrossSameScopeInvalidations(
  params: Parameters<typeof readState>[0]
): Promise<LocalCodexPluginsState> {
  if (!isDesktopRuntime()) return emptyState
  const accountEpoch = getPluginMarketplaceAccountEpoch()
  const cloudScope = readStoredPluginCloudScope()
  const scope = await captureInstalledReadScope(cloudScope)
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readState(params)
    } catch (error) {
      if (
        !(error instanceof ExpiredPluginInventoryRequest) ||
        attempt >= MAX_SAME_SCOPE_READ_STATE_RETRIES
      ) {
        throw error
      }
      const current = await ensureLocalExecutorStarted()
      const knownDeviceId = getKnownLocalExecutorDeviceId()?.trim()
      const currentDeviceId = current.deviceId?.trim() || knownDeviceId || ''
      if (
        accountEpoch !== getPluginMarketplaceAccountEpoch() ||
        cloudScope !== readStoredPluginCloudScope() ||
        current.runtimeInstanceId !== scope.runtimeInstanceId ||
        currentDeviceId !== scope.deviceId ||
        (Boolean(knownDeviceId) && knownDeviceId !== scope.deviceId)
      ) {
        throw error
      }
      const auth = await readInstalledAuthStatus(scope)
      if (auth.sha256 !== scope.account) throw error
    }
  }
}

async function loadReadStateSnapshot(
  params: {
    marketplaceId?: string
    mergeAllMarketplaces?: boolean
    marketplaceKinds?: Array<'local'>
    refresh?: boolean
    reuseInstalledInventory?: boolean
  },
  paramsKey: string,
  scope: AccountInstalledCatalogScope
): Promise<LocalCodexPluginsState> {
  const generation = nextReadStateGeneration++
  const deviceId = scope.deviceId
  const previous =
    readStateMatchesDevice(cachedState, deviceId) && cachedStateParamsKey === paramsKey
      ? cachedState
      : null
  const requestedMarketplaceId = params.mergeAllMarketplaces
    ? ''
    : params.marketplaceId?.trim() || selectedMarketplaceId()
  // Membership comes first. Local marketplace reconciliation shares the app-server
  // with plugin/installed; official discovery is owned only by readRemoteCatalog.
  let installedRead: Awaited<ReturnType<typeof loadInstalledPluginsOnly>> | null = null
  let installedError: unknown
  try {
    installedRead = await loadInstalledPluginsOnly(
      { skipCloudLinks: true, reuseRecent: params.reuseInstalledInventory },
      scope
    )
    // A later disk scan must inherit this read's Codex outcome even while plugin/list waits.
    rememberInstalledReadSnapshot(
      { ...installedRead, installedPartial: installedRead.partial },
      generation,
      installedRead.bundledManifestGeneration
    )
  } catch (error) {
    if (error instanceof ExpiredPluginInventoryRequest) throw error
    installedError = error
  }
  let snapshotBundledManifestGeneration = installedRead
    ? installedRead.bundledManifestGeneration
    : previous
      ? cachedStateBundledManifestGeneration
      : 0
  let partial = !installedRead || installedRead.partial === true
  let catalogFailed = false
  let availableMarketplaces: CodexPluginMarketplaceEntry[]
  let availableMarketplaceItems: PluginMarketplaceItem[]
  let marketplaces: LocalCodexMarketplace[]
  let selectedId = previous?.selectedMarketplaceId ?? requestedMarketplaceId
  try {
    const availableResponse = await codexAppServerRequest<{
      marketplaces: CodexPluginMarketplaceEntry[]
      featuredPluginIds?: string[]
    }>('plugin/list', {
      cwds: null,
      marketplaceKinds: params.marketplaceKinds ?? ['local'],
    })
    availableMarketplaces = withInitializedBundledMarketplace(availableResponse.marketplaces)
    const featuredIds = featuredPluginIdSet(availableResponse.featuredPluginIds)
    const requestedSelectedId = requestedMarketplaceId || availableMarketplaces[0]?.name || ''
    selectedId = availableMarketplaces.some(marketplace => marketplace.name === requestedSelectedId)
      ? requestedSelectedId
      : (availableMarketplaces[0]?.name ?? '')
    const selectedMarketplaces = params.mergeAllMarketplaces
      ? availableMarketplaces
      : filteredMarketplaces(availableMarketplaces, selectedId)
    availableMarketplaceItems = selectedMarketplaces.flatMap(marketplace =>
      marketplace.plugins.map(plugin => toMarketplaceItem(marketplace, plugin, null, featuredIds))
    )
    marketplaces = availableMarketplaces.map(marketplaceInfo)
  } catch (error) {
    partial = true
    catalogFailed = true
    if (!installedRead && !previous) throw installedError ?? error
    availableMarketplaces = []
    availableMarketplaceItems = previous?.marketplaceItems ?? []
    marketplaces = previous?.marketplaces ?? []
    selectedId = previous?.selectedMarketplaceId ?? requestedMarketplaceId
  }
  const personalMarketplace = availableMarketplaces.find(
    marketplace =>
      marketplace.name === WEWORK_PERSONAL_MARKETPLACE_ID &&
      marketplace.path &&
      isLocalMarketplacePath(marketplace.path)
  )
  let linksFailed = false
  const cloudLinks = personalMarketplace?.path
    ? await readLocalPluginCloudLinks(personalMarketplace.path).catch(() => {
        partial = linksFailed = true
        return null
      })
    : null
  await verifyInstalledReadCurrent(scope)
  // Codex owns native marketplace membership; owned personal and store packages
  // come from the independent disk sources in the same live read.
  const installedSources = installedRead?.installedSources ?? previous?.installedSources
  const cloudLinkOptions = {
    authoritative: Boolean(personalMarketplace?.path),
    retainCachedDeviceId: catalogFailed || linksFailed ? deviceId : undefined,
    mismatchedAccountPluginNames: cloudLinks?.mismatchedAccountPluginNames,
  }
  const installedPlugins = mergeLocalInstalledWithStorePackages(
    applyPluginCloudLinks(
      codexAndPersonalInstallations(installedSources),
      cloudLinks?.links ?? [],
      cloudLinkOptions
    ),
    installedSources?.store ?? []
  )
  const sourceReads: LocalPluginInventoryRead['sourceReads'] = {
    ...(installedRead?.sourceReads ?? {
      codex: { status: 'rejected' },
      store: { status: 'rejected' },
    }),
  }
  for (const source of ['codex', 'personal'] as const) {
    const result = sourceReads[source]
    if (result?.items)
      sourceReads[source] = {
        ...result,
        items: applyPluginCloudLinks(result.items, cloudLinks?.links ?? [], cloudLinkOptions),
      }
  }
  const marketplaceItems = applyLocalCatalogMembership(availableMarketplaceItems, installedPlugins)
  const loadedState: CachedPluginsState = {
    cloudScope: scope.cloudScope,
    marketplaceItems,
    installedPlugins,
    marketplaces,
    selectedMarketplaceId: selectedId,
    marketplacePath:
      (catalogFailed ? previous?.marketplacePath : null) ??
      availableMarketplaces.find(marketplace => marketplace.name === selectedId)?.path ??
      selectedId,
    installRegistryPath: '',
    deviceId,
    installedSources,
    catalogPartial: catalogFailed,
    sourceReads,
    installedPartial: !installedRead || installedRead.partial || linksFailed,
    installedReadGeneration: generation,
    ...(partial ? { partial: true } : {}),
  }
  let state: CachedPluginsState = params.marketplaceKinds?.includes('local')
    ? retainOpenAiOfficialCatalog(
        cachedStateParamsKey === paramsKey &&
          readStateMatchesDevice(cachedState, loadedState.deviceId)
          ? cachedState
          : null,
        loadedState,
        {
          retainRemoteInstalled: false,
        }
      )
    : loadedState
  if (
    generation < cachedCatalogGeneration &&
    cachedStateParamsKey === paramsKey &&
    readStateMatchesDevice(cachedState, loadedState.deviceId)
  ) {
    return cachedState
  }
  if (
    generation < cachedStateGeneration &&
    readStateMatchesDevice(cachedState, loadedState.deviceId)
  ) {
    // A membership-only read cannot supersede a successful catalog response.
    const hasNewerInstalledRead = (cachedState.installedReadGeneration ?? 0) > generation
    const installedPartial =
      cachedState.installedPartial || (!hasNewerInstalledRead && state.installedPartial)
    if (hasNewerInstalledRead) {
      snapshotBundledManifestGeneration = cachedStateBundledManifestGeneration
    }
    state = withInstalledReadSnapshot(state, {
      ...cachedState,
      installedPartial,
      installedReadGeneration: Math.max(generation, cachedState.installedReadGeneration ?? 0),
    })
  }
  if (generation >= cachedCatalogGeneration) {
    // Always cache the unfiltered catalog so search queries can reuse it.
    rememberReadStateSnapshot(paramsKey, state, generation, snapshotBundledManifestGeneration)
    rememberSelectedMarketplaceId(selectedId)
  }
  if (generation < cachedCatalogGeneration) return state

  return state
}

function marketplaceEntryFromInstalledPlugin(plugin: InstalledPlugin): CodexPluginMarketplaceEntry {
  const payload =
    plugin.spec.sourcePayload && typeof plugin.spec.sourcePayload === 'object'
      ? (plugin.spec.sourcePayload as Record<string, unknown>)
      : null
  const marketplaceName =
    (typeof payload?.marketplaceName === 'string' && payload.marketplaceName.trim()) ||
    (typeof plugin.metadata.namespace === 'string' && plugin.metadata.namespace.trim()) ||
    (typeof plugin.spec.source.marketplace === 'string' && plugin.spec.source.marketplace.trim()) ||
    plugin.spec.source.providerKey ||
    ''
  const marketplacePath =
    (typeof payload?.marketplacePath === 'string' && payload.marketplacePath.trim()) ||
    marketplaceName
  return {
    name: marketplaceName,
    path: marketplacePath,
    interface: {
      displayName: marketplaceName,
    },
    plugins: [],
  }
}

function pluginNameFromInstalledPlugin(plugin: InstalledPlugin): string {
  const payload =
    plugin.spec.sourcePayload && typeof plugin.spec.sourcePayload === 'object'
      ? (plugin.spec.sourcePayload as Record<string, unknown>)
      : null
  if (typeof payload?.pluginName === 'string' && payload.pluginName.trim()) {
    return payload.pluginName.trim()
  }
  if (plugin.spec.source.pluginKey.trim()) return plugin.spec.source.pluginKey.trim()
  return typeof plugin.metadata.name === 'string' ? plugin.metadata.name.trim() : ''
}

function pluginDetailCacheScope() {
  return {
    deviceId: getKnownLocalExecutorDeviceId()?.trim() ?? '',
    cloudScope: readStoredPluginCloudScope(),
    inventoryGeneration: cachedStateGeneration,
    catalogGeneration: cachedCatalogGeneration,
  }
}

function rememberInstalledPluginDetail(
  detailed: InstalledPlugin,
  scope: ReturnType<typeof pluginDetailCacheScope>,
  componentStates?: InstalledPlugin['spec']['componentStates']
): void {
  if (
    detailed.spec.components.configuration?.errorCode === 'plugin_configuration_read_failed' ||
    !cachedState ||
    scope.cloudScope !== readStoredPluginCloudScope() ||
    cachedState.cloudScope !== scope.cloudScope ||
    !scope.deviceId ||
    scope.deviceId !== getKnownLocalExecutorDeviceId()?.trim() ||
    scope.deviceId !== cachedState.deviceId ||
    scope.inventoryGeneration !== cachedStateGeneration ||
    scope.catalogGeneration !== cachedCatalogGeneration
  )
    return
  const detailedId = String(installedPluginId(detailed) ?? '')
  const detailedKey = detailed.spec.source.pluginKey.trim().toLowerCase()
  const detailedMarketplace =
    (
      (typeof detailed.spec.sourcePayload?.marketplaceName === 'string' &&
        detailed.spec.sourcePayload.marketplaceName.trim()) ||
      detailed.spec.source.marketplace ||
      detailed.spec.source.providerKey ||
      ''
    ).trim() || ''
  let changed = false
  const withDetail = (plugin: InstalledPlugin): InstalledPlugin => {
    if (
      pluginMarketplaceIdentity(
        plugin.spec.source.pluginKey,
        installedPluginMarketplaceId(plugin) ?? ''
      ) !== pluginMarketplaceIdentity(detailedKey, detailedMarketplace)
    )
      return plugin
    const cloudId = linkedCloudPluginId(plugin)
    if (cloudId !== linkedCloudPluginId(detailed)) return plugin
    const installId = linkedCloudInstalledPluginId(plugin)
    if (String(installId) !== String(linkedCloudInstalledPluginId(detailed))) {
      return plugin
    }
    const sameId = detailedId.length > 0 && String(installedPluginId(plugin) ?? '') === detailedId
    const sameKey =
      !sameId &&
      detailedKey.length > 0 &&
      plugin.spec.source.pluginKey.trim().toLowerCase() === detailedKey
    if (!sameId && !sameKey) return plugin
    changed = true
    // Detail expands components and their configuration, never membership or routing.
    return {
      ...plugin,
      spec: {
        ...plugin.spec,
        components: detailed.spec.components,
        interface: detailed.spec.interface ?? plugin.spec.interface,
        description: detailed.spec.description || plugin.spec.description,
        componentStates: componentStates ?? {
          ...plugin.spec.componentStates,
          ...detailed.spec.componentStates,
        },
      },
    }
  }
  const installedPlugins = cachedState.installedPlugins.map(withDetail)
  const marketplaceItems = cachedState.marketplaceItems.map(item => {
    if (item.name.trim().toLowerCase() !== detailedKey) return item
    const itemMarketplace =
      typeof item.manifest?.marketplaceId === 'string' ? item.manifest.marketplaceId.trim() : ''
    if (
      detailedMarketplace &&
      itemMarketplace &&
      itemMarketplace.toLowerCase() !== detailedMarketplace.toLowerCase()
    ) {
      return item
    }
    changed = true
    return {
      ...item,
      components: detailed.spec.components,
      interface: detailed.spec.interface ?? item.interface,
      description: detailed.spec.description || item.description,
    }
  })
  if (!changed) return
  const installedSources = { ...cachedState.installedSources }
  const sourceReads = { ...cachedState.sourceReads }
  for (const source of ['codex', 'store', 'personal'] as const) {
    if (installedSources[source])
      installedSources[source] = installedSources[source].map(withDetail)
    const read = sourceReads[source]
    if (read?.items) sourceReads[source] = { ...read, items: read.items.map(withDetail) }
  }
  cachedState = {
    ...cachedState,
    installedPlugins,
    installedSources,
    sourceReads,
    marketplaceItems,
  }
  cachedStateAt = Date.now()
  if (cachedStateParamsKey) {
    persistReadStateSnapshot(cachedStateParamsKey, cachedState, cachedStateAt)
  }
}

/**
 * Expand one installed membership summary with `plugin/read` (+ local manifest
 * connectors). Does not call `plugin/list` / full marketplace `readState`.
 */
async function readDetailForInstalledPlugin(
  plugin: InstalledPlugin,
  options: PluginDetailReadOptions = {}
): Promise<InstalledPlugin> {
  const scope = pluginDetailCacheScope()
  const marketplace = marketplaceEntryFromInstalledPlugin(plugin)
  const pluginName = pluginNameFromInstalledPlugin(plugin)
  const payload =
    plugin.spec.sourcePayload && typeof plugin.spec.sourcePayload === 'object'
      ? (plugin.spec.sourcePayload as Record<string, unknown>)
      : null
  const id = installedPluginId(plugin) ?? pluginName
  const detail = await readPluginDetail(
    {
      id: marketplace.name,
      name: marketplace.name,
      path: marketplace.path ?? marketplace.name,
    },
    pluginName,
    {
      ...options,
      version: options.version ?? JSON.stringify([plugin.spec.version, plugin.spec.releaseId]),
    }
  )
  const detailed = toInstalledPlugin(
    marketplace,
    {
      id: String(id),
      remotePluginId:
        typeof payload?.remotePluginId === 'string' ? payload.remotePluginId : String(id),
      localVersion: plugin.spec.version ?? null,
      name: pluginName,
      source:
        plugin.spec.manifest && typeof plugin.spec.manifest === 'object'
          ? (plugin.spec.manifest.source as Record<string, unknown> | undefined)
          : undefined,
      installed: true,
      enabled: plugin.spec.enabled,
      installPolicy:
        typeof plugin.spec.manifest?.installPolicy === 'string'
          ? plugin.spec.manifest.installPolicy
          : undefined,
      authPolicy:
        typeof plugin.spec.manifest?.authPolicy === 'string'
          ? plugin.spec.manifest.authPolicy
          : undefined,
      availability:
        typeof plugin.spec.manifest?.availability === 'string'
          ? plugin.spec.manifest.availability
          : undefined,
      interface: plugin.spec.interface ?? null,
      keywords: [],
    },
    detail
  )
  // Detail expansion must not reinterpret a shared personal package as authored source.
  const managedPackage = isWegentManagedStorePlugin(plugin)
  detailed.spec.source = {
    ...plugin.spec.source,
    ...(managedPackage ? { type: 'marketplace' } : {}),
  }
  detailed.spec.origin = managedPackage
    ? 'market'
    : (plugin.spec.origin ?? (plugin.spec.source.type === 'local' ? 'created' : 'market'))
  detailed.spec.sourcePayload = {
    ...detailed.spec.sourcePayload,
    ...payload,
  }
  // Write connector/localAuth stubs back into the durable peek so the next send
  // can skip plugin/read (v1 durable cache always emptied components).
  rememberInstalledPluginDetail(detailed, scope)
  return detailed
}

async function loadInstalledPluginsOnly(
  options: { requireComplete?: boolean; skipCloudLinks?: boolean; reuseRecent?: boolean } = {},
  capturedScope?: AccountInstalledCatalogScope
): Promise<{
  cloudScope: string | null
  installedPlugins: InstalledPlugin[]
  deviceId: string
  partial?: boolean
  installedSources: CachedPluginsState['installedSources']
  sourceReads: LocalPluginInventoryRead['sourceReads']
  bundledManifestGeneration: number
}> {
  const scope = capturedScope ?? (await captureInstalledReadScope())
  assertInstalledReadCurrent(scope)
  const readBundledManifestGeneration = getBundledPluginManifestGeneration()
  const deviceId = scope.deviceId
  const ownsPersonal = isElectronRuntime()
  const registration = ensureBundledPluginMarketplaceRegistered()
  const readDisk = () =>
    ownsPersonal
      ? diskInventoryRequests.get(
          JSON.stringify([
            scope,
            Boolean(options.requireComplete),
            Boolean(options.skipCloudLinks),
            readBundledManifestGeneration,
          ]),
          () => readDiskInstalledInventory(deviceId, options),
          0
        )
      : Promise.resolve(null)
  const [installedResult, diskResult] = await Promise.allSettled([
    registration.then(async () => {
      const response = await requestPluginInstalled(
        scope,
        options.reuseRecent,
        readBundledManifestGeneration
      )
      if (!Array.isArray(response?.marketplaces)) throw new Error('Invalid installed plugins')
      return preferWeworkPersonalInstalled(mergeInstalledPluginSummaries(response.marketplaces, []))
    }),
    registration.then(readDisk, readDisk),
  ])
  await verifyInstalledReadCurrent(scope)
  const failures = [installedResult, diskResult].filter(result => result.status === 'rejected')
  for (const failure of failures) {
    if (
      failure.status === 'rejected' &&
      (options.requireComplete || failure.reason instanceof ExpiredPluginInventoryRequest)
    )
      throw failure.reason
  }
  const previous = readStateMatchesDevice(cachedState, deviceId) ? cachedState : null
  if (failures.length === 2 && !previous?.installedSources)
    throw (failures[0] as PromiseRejectedResult).reason
  const disk = diskResult.status === 'fulfilled' ? diskResult.value : null
  const diskSource = (source: 'personal' | 'store') => {
    const newer =
      disk && cachedStateGeneration > disk.generation ? previous?.sourceReads?.[source] : undefined
    return newer?.status === 'fulfilled'
      ? { ...newer, items: previous?.installedSources?.[source] ?? newer.items }
      : disk?.sourceReads[source]
  }
  const summaries =
    installedResult.status === 'fulfilled'
      ? installedResult.value
      : (previous?.installedSources?.codex ?? [])
  const isPersonal = (plugin: InstalledPlugin) =>
    isPersonalMarketplaceId(installedPluginMarketplaceId(plugin) ?? '')
  const codex = ownsPersonal ? summaries.filter(plugin => !isPersonal(plugin)) : summaries
  const personalRead = ownsPersonal
    ? (diskSource('personal') ?? { status: 'rejected' as const })
    : undefined
  const storeRead = diskSource('store') ?? {
    status: diskResult.status,
    items: previous?.installedSources?.store ?? [],
  }
  const personal =
    personalRead?.status === 'fulfilled'
      ? withPersonalInventoryDetails(
          personalRead.items ?? [],
          installedResult.status === 'fulfilled'
            ? summaries.filter(isPersonal)
            : (previous?.installedSources?.personal ?? [])
        )
      : previous?.installedSources?.personal
  const installedSources = {
    codex,
    ...(personal !== undefined ? { personal } : {}),
    store:
      storeRead.status === 'fulfilled'
        ? (storeRead.items ?? [])
        : (previous?.installedSources?.store ?? []),
  }
  const installedPlugins = mergeLocalInstalledWithStorePackages(
    codexAndPersonalInstallations(installedSources),
    installedSources.store
  )
  const fellBackToPreviousSources =
    installedResult.status !== 'fulfilled' || (ownsPersonal && personalRead?.status !== 'fulfilled')
  const effectiveBundledManifestGeneration = fellBackToPreviousSources
    ? Math.min(readBundledManifestGeneration, previous ? cachedStateBundledManifestGeneration : 0)
    : readBundledManifestGeneration
  return {
    cloudScope: scope.cloudScope,
    installedPlugins,
    deviceId,
    installedSources,
    bundledManifestGeneration: effectiveBundledManifestGeneration,
    sourceReads: {
      codex: { status: installedResult.status, items: codex },
      ...(personalRead ? { personal: { ...personalRead, items: personal ?? [] } } : {}),
      store: storeRead,
    },
    ...(failures.length || disk?.partial ? { partial: true } : {}),
  }
}

async function readRemoteCatalogScope() {
  const status = await ensureLocalExecutorAvailable({ refresh: true })
  const deviceId = status.deviceId?.trim()
  if (!deviceId) throw new Error('Plugin catalog device is unavailable')
  const auth = await getLocalCodexAuthStatus({ startCodex: false })
  if (auth.error || (auth.exists && !auth.catalogScope))
    throw new Error('Could not verify plugin catalog authentication')
  return { deviceId, runtimeInstanceId: status.runtimeInstanceId, authScope: auth.catalogScope }
}

async function fetchRemoteCatalogItems(
  cachedItems: PluginMarketplaceItem[],
  forceRefetch: boolean
): Promise<PluginMarketplaceItem[]> {
  // Codex has no remote-only kind or pagination. The Executor returns list summaries.
  const response = await codexAppServerRequest<{
    marketplaces: CodexPluginMarketplaceEntry[]
    featuredPluginIds?: string[]
    marketplaceLoadErrors?: Array<{ marketplacePath: string; message: string }>
  }>('plugin/list', { cwds: null, forceRefetch })
  if (!Array.isArray(response?.marketplaces)) throw new Error('Invalid remote plugin catalog')
  const official = response.marketplaces.filter(marketplace =>
    isOpenAiOfficialRemoteMarketplaceId(marketplace.name)
  )
  const officialPaths = new Set(
    [
      ...official.map(marketplace => marketplace.path),
      ...cachedItems.map(item => item.manifest.marketplacePath),
    ].flatMap(path => (typeof path === 'string' && path ? [normalizeMarketplaceSource(path)] : []))
  )
  const failedOfficialMarketplace = response.marketplaceLoadErrors?.some(error =>
    officialPaths.has(normalizeMarketplaceSource(error.marketplacePath))
  )
  if (official.length === 0 || failedOfficialMarketplace)
    throw new Error('Incomplete remote plugin catalog')
  const featuredIds = featuredPluginIdSet(response.featuredPluginIds)
  return official.flatMap(marketplace =>
    marketplace.plugins.map(plugin => ({
      ...toMarketplaceItem(marketplace, plugin, null, featuredIds),
      installed: false,
      installedPluginId: null,
      enabled: false,
    }))
  )
}

function readStoredPluginCloudScope(): string | null {
  const connection = readStoredCloudConnection()
  return connection ? JSON.stringify([connection.backendUrl, connection.user.id]) : null
}

const readRemoteCatalog: LocalCodexPluginApi['readRemoteCatalog'] = async options => {
  if (!isDesktopRuntime()) return { deviceId: '' }
  const accountEpoch = getPluginMarketplaceAccountEpoch()
  const cloudScope = readStoredPluginCloudScope()
  const requestAccountIsCurrent = () =>
    getPluginMarketplaceAccountEpoch() === accountEpoch &&
    readStoredPluginCloudScope() === cloudScope
  const identity = await raceWithTimeout(
    readRemoteCatalogScope(),
    30_000,
    () => new Error('Remote plugin catalog identity check timed out')
  )
  const { deviceId, authScope, runtimeInstanceId } = identity
  // Runtime instance identity fences pending work, while the durable entry follows
  // the device and account across a restart.
  const scope = await sha256Hex(
    new Blob([JSON.stringify([deviceId, authScope, options.accountScope])])
  )
  if (!requestAccountIsCurrent() || options.canStart?.() === false)
    throw new Error('Plugin catalog scope changed')
  const snapshot = await openAiRemoteCatalog.read({
    scope,
    requestIdentity: JSON.stringify([scope, runtimeInstanceId, accountEpoch]),
    force: options.forceRefetch,
    isAccountCurrent: requestAccountIsCurrent,
    canStart: options.canStart,
    cacheOnly: options.cacheOnly === true,
    onCached: snapshot => options.onCached(snapshot, deviceId),
    load: async cached => {
      // An automatic cache miss can reuse Codex's directory. An expired snapshot
      // or explicit refresh should fetch the latest official catalog.
      const items = await fetchRemoteCatalogItems(
        cached?.items ?? [],
        options.forceRefetch || cached !== undefined
      )
      const current = await readRemoteCatalogScope()
      if (
        current.deviceId !== deviceId ||
        current.runtimeInstanceId !== runtimeInstanceId ||
        current.authScope !== authScope ||
        !requestAccountIsCurrent()
      )
        throw new RemotePluginCatalogIdentityChanged()
      return items
    },
  })
  return { snapshot, deviceId }
}

export function createLocalCodexPluginApi(): LocalCodexPluginApi {
  const defaultCodexLocalConfig: LocalCodexLocalConfig = {
    codexHome: '',
    configPath: '',
    remoteAppsEnabled: true,
  }
  return {
    async importExternalContent(source) {
      if (!isElectronRuntime()) {
        throw new Error('External content import requires the Wework desktop app')
      }
      await ensureLocalExecutorStarted()
      await ensureBundledPluginMarketplaceRegistered()
      const imported = await requestLocalExecutor<ExternalContentImportResult>(
        'executor.codex_home.import_external_content',
        { source }
      )
      clearLocalCodexPluginsReadStateCache()
      return imported
    },
    codexHomeMigrationStatus() {
      if (isElectronRuntime()) {
        return requestLocalExecutor<LocalCodexHomeMigrationStatus>('executor.codex_home.status')
      }
      return Promise.resolve({
        weworkCodexHome: '',
        nativeCodexHome: '',
        weworkCodexHomeExists: true,
        nativeCodexHomeExists: false,
        shouldPromptMigration: false,
      })
    },
    initializeCodexHome(options) {
      if (isElectronRuntime()) {
        return requestLocalExecutor<LocalCodexHomeMigrationStatus>(
          'executor.codex_home.initialize',
          {
            migrateNativeHome: options.migrateNativeHome,
            remoteAppsEnabled: options.remoteAppsEnabled ?? true,
          }
        )
      }
      return Promise.resolve({
        weworkCodexHome: '',
        nativeCodexHome: '',
        weworkCodexHomeExists: true,
        nativeCodexHomeExists: false,
        shouldPromptMigration: false,
      })
    },
    migrateNativeCodexHome(remoteAppsEnabled = true) {
      return this.initializeCodexHome({
        migrateNativeHome: true,
        remoteAppsEnabled,
      })
    },
    readCodexLocalConfig() {
      if (!isElectronRuntime()) {
        return Promise.resolve(defaultCodexLocalConfig)
      }
      return requestLocalExecutor<LocalCodexLocalConfig>('executor.codex_home.config.read')
    },
    updateCodexLocalConfig(patch) {
      if (!isElectronRuntime()) {
        return Promise.resolve({ ...defaultCodexLocalConfig, ...patch })
      }
      return requestLocalExecutor<LocalCodexLocalConfig>('executor.codex_home.config.update', {
        patch,
      })
    },
    async ensureCreatedPluginInWeworkPersonal(plugin) {
      if (!isElectronRuntime()) {
        throw new Error('Migrating a local plugin requires the Wework desktop app')
      }
      const sourcePayload = plugin.spec.sourcePayload ?? {}
      const pluginName =
        (typeof sourcePayload.pluginName === 'string' && sourcePayload.pluginName.trim()) ||
        plugin.spec.source.pluginKey
      if (!pluginName.trim()) {
        throw new Error('Local plugin name is unavailable')
      }
      let sourceMarketplacePath =
        typeof sourcePayload.marketplacePath === 'string'
          ? sourcePayload.marketplacePath.trim()
          : ''
      if (!sourceMarketplacePath) {
        const marketplaceName =
          (typeof sourcePayload.marketplaceName === 'string' && sourcePayload.marketplaceName) ||
          plugin.spec.source.marketplace ||
          plugin.spec.source.providerKey ||
          ''
        const state = cachedState ?? (await readState())
        const marketplace = state.marketplaces.find(
          item => item.id === marketplaceName || item.name === marketplaceName
        )
        sourceMarketplacePath =
          marketplace && isLocalMarketplacePath(marketplace.path) ? marketplace.path : ''
      }
      if (!sourceMarketplacePath) {
        // Fall back to wework-personal itself when the plugin is already managed.
        sourceMarketplacePath = await resolveWeworkPersonalMarketplacePath()
      }
      try {
        return await ensurePluginInWeworkPersonal({
          sourceMarketplacePath,
          pluginName,
          installAfterMigrate: true,
        })
      } catch (error) {
        throw new Error(getErrorMessage(error, 'Failed to migrate local plugin'), {
          cause: error,
        })
      }
    },
    async packageCreatedPlugin(plugin, requireCurrent) {
      if (!isElectronRuntime()) {
        throw new Error('Packaging a local plugin requires the Wework desktop app')
      }
      requireCurrent?.()
      const source = requireCurrent
        ? installedPersonalPackageSource(plugin)
        : await this.ensureCreatedPluginInWeworkPersonal(plugin)
      let artifact: LocalPluginPackageArtifact | null = null
      try {
        const response = await requestLocalExecutor<LocalPluginPackageArtifact>(
          'executor.plugins.personal.package',
          { marketplacePath: source.marketplacePath, pluginName: source.pluginName }
        )
        artifact = response
        const packaged = validateLocalPluginPackageArtifact(response)
        const bytes = await readElectronLocalFile(packaged.path, {
          expectedSize: packaged.size,
          maxBytes: MAX_PERSONAL_PLUGIN_PACKAGE_BYTES,
        })
        if (bytes.byteLength !== packaged.size) {
          throw new Error('Personal plugin package size did not match Executor metadata')
        }
        const sha256 = await sha256Hex(new Blob([bytes]))
        if (sha256 !== packaged.sha256) {
          throw new Error('Personal plugin package checksum did not match Executor metadata')
        }
        return new File([bytes], packaged.name, {
          type: 'application/zip',
        })
      } catch (error) {
        throw new Error(getErrorMessage(error, 'Failed to package local plugin'), {
          cause: error,
        })
      } finally {
        if (typeof artifact?.cleanupToken === 'string' && artifact.cleanupToken.trim()) {
          try {
            await requestLocalExecutor('executor.plugins.personal.package.cleanup', {
              cleanupToken: artifact.cleanupToken,
            })
          } catch (cleanupError) {
            console.warn('[Wework] Failed to clean up local plugin package artifact', cleanupError)
          }
        }
      }
    },
    async deletePersonalPlugin(pluginName, sourceMarketplacePath) {
      if (!isElectronRuntime()) {
        throw new Error('Deleting a personal plugin requires the Wework desktop app')
      }
      const bundled =
        getInitializedBundledPluginMarketplace() ??
        (await initializeBundledPluginMarketplace().catch(() => null))
      const managedSource =
        bundled?.path ??
        cachedState?.marketplaces.find(item => item.id === WEWORK_PERSONAL_MARKETPLACE_ID)?.path
      const managedMarketplacePath =
        managedSource && isLocalMarketplacePath(managedSource)
          ? normalizeMarketplaceSource(managedSource)
          : null
      const sourcePath =
        sourceMarketplacePath && isLocalMarketplacePath(sourceMarketplacePath)
          ? sourceMarketplacePath.trim()
          : managedMarketplacePath
      if (!sourcePath) {
        throw new Error(`The ${WEWORK_PERSONAL_MARKETPLACE_ID} marketplace is unavailable`)
      }
      const isProtectedSource = (path: string) =>
        Boolean(
          bundled?.path &&
          normalizeMarketplaceSource(path) === normalizeMarketplaceSource(bundled.path) &&
          isBundledPluginIdentity(pluginName.trim(), bundled.id, bundled)
        )
      if (isProtectedSource(sourcePath)) {
        throw new Error('Built-in plugins cannot be deleted')
      }
      if (
        !bundled &&
        managedMarketplacePath &&
        normalizeMarketplaceSource(sourcePath) === managedMarketplacePath
      ) {
        throw new Error('Built-in plugin declaration is unavailable')
      }
      const protectedManagedSource =
        !bundled || Boolean(managedMarketplacePath && isProtectedSource(managedMarketplacePath))
      try {
        if (managedMarketplacePath && !protectedManagedSource) {
          const commit = await requestLocalExecutor<LocalPluginInstallCommitResult>(
            'runtime.codex.plugin.uninstall_local',
            {
              marketplacePath: codexMarketplaceManifestSource(managedMarketplacePath),
              pluginName,
            }
          )
          if (!commit.localCommitted) {
            throw new Error('Plugin did not reach its local uninstall commit')
          }
        }
        const marketplacePaths = new Map<string, string>()
        for (const path of [sourcePath, protectedManagedSource ? null : managedMarketplacePath]) {
          if (path) marketplacePaths.set(normalizeMarketplaceSource(path), path)
        }
        for (const marketplacePath of marketplacePaths.values()) {
          await requestLocalExecutor('executor.plugins.personal.delete', {
            marketplacePath,
            pluginName,
          })
        }
      } catch (error) {
        throw new Error(getErrorMessage(error, 'Failed to delete personal plugin'), {
          cause: error,
        })
      }
      clearLocalCodexPluginsReadStateCache()
    },
    async linkPersonalPluginRelease(plugin, cloudPluginId, cloudReleaseId, scope) {
      if (!isElectronRuntime()) return
      if (scope) requireCurrentPluginSourceScope(scope.isCurrent)
      const connection = readStoredCloudConnection()
      const ensured = scope
        ? installedPersonalPackageSource(plugin)
        : await this.ensureCreatedPluginInWeworkPersonal(plugin)
      try {
        await requestLocalExecutor('executor.plugins.links.link', {
          marketplacePath: ensured.marketplacePath,
          localPluginName: ensured.pluginName,
          cloudPluginId,
          cloudReleaseId,
          ...(connection && {
            accountScope: { backendUrl: connection.backendUrl, userId: connection.user.id },
          }),
          ...(scope && { accountInstall: scope.accountInstall }),
        })
      } catch (error) {
        throw new Error(getErrorMessage(error, 'Failed to link local plugin release'), {
          cause: error,
        })
      }
      // Cloud link lives on disk; drop TTL cache so the next readState reloads links.
      clearLocalCodexPluginsReadStateCache()
    },
    async importMarketplaceCopy(descriptor) {
      if (!isElectronRuntime()) {
        throw new Error('Importing a plugin copy requires the Wework desktop app')
      }
      const currentState = cachedState ?? (await readState())
      const personalMarketplace = currentState.marketplaces.find(
        marketplace => marketplace.id === WEWORK_PERSONAL_MARKETPLACE_ID
      )
      if (!personalMarketplace || !isLocalMarketplacePath(personalMarketplace.path)) {
        throw new Error(`The ${WEWORK_PERSONAL_MARKETPLACE_ID} marketplace is unavailable`)
      }
      const imported = await requestLocalExecutor<LocalPluginCopyImportResult>(
        'executor.plugins.personal.import_copy',
        {
          marketplacePath: personalMarketplace.path,
          ...descriptor,
        }
      )
      clearLocalCodexPluginsReadStateCache()
      try {
        await codexAppServerRequest('plugin/install', {
          marketplacePath: personalMarketplace.path,
          remoteMarketplaceName: null,
          pluginName: imported.pluginName,
        })
      } catch (error) {
        await requestLocalExecutor('executor.plugins.personal.rollback_copy', {
          marketplacePath: personalMarketplace.path,
          pluginName: imported.pluginName,
        }).catch(() => undefined)
        clearLocalCodexPluginsReadStateCache()
        throw new Error(
          `Plugin copy installation failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          { cause: error }
        )
      }
      const nextState = await readState({ marketplaceId: personalMarketplace.id, refresh: true })
      const installed = nextState.installedPlugins.find(
        plugin =>
          plugin.metadata.namespace === personalMarketplace.id &&
          plugin.spec.source.pluginKey === imported.pluginName
      )
      if (!installed) {
        throw new Error('Plugin copy installed but was not returned by App Server')
      }
      return installed
    },
    async previewPluginImport(archivePath) {
      if (!isElectronRuntime()) {
        throw new Error('Importing a plugin package requires the Wework desktop app')
      }
      const marketplacePath = await resolveWeworkPersonalMarketplacePath()
      return requestLocalExecutor<LocalPluginImportPreview>(
        'executor.plugins.import_package.preview',
        {
          archivePath,
          marketplacePath,
        }
      )
    },
    async importPluginPackage(preview, overwrite) {
      const operation = beginOperation('plugin.zip_import')
      try {
        if (!isElectronRuntime()) {
          throw new Error('Importing a plugin package requires the Wework desktop app')
        }
        if (!preview.valid || !preview.name) {
          throw new Error('The selected plugin package did not pass validation')
        }
        const marketplacePath = await resolveWeworkPersonalMarketplacePath()
        const imported = await requestLocalExecutor<LocalPluginPackageImportResult>(
          'executor.plugins.import_package',
          {
            archivePath: preview.archivePath,
            marketplacePath,
            expectedSha256: preview.sha256,
            overwrite,
          }
        )
        clearLocalCodexPluginsReadStateCache()
        try {
          const commit = await requestLocalExecutor<LocalPluginInstallCommitResult>(
            'runtime.codex.plugin.install_local_first',
            {
              marketplacePath: codexMarketplaceManifestSource(marketplacePath),
              pluginName: imported.pluginName,
            }
          )
          if (!commit.localCommitted) {
            throw new Error('Plugin package did not reach its local installation commit')
          }
          resumeBundledPluginUpdates(imported.pluginName)
          await requestLocalExecutor('executor.plugins.import_package.finalize', {
            marketplacePath,
            rollbackId: imported.rollbackId,
          }).catch(error => {
            console.warn('[Wework] failed to clear plugin import backup', error)
          })
          operation.succeed()
          return {
            pluginName: imported.pluginName,
            displayName: imported.displayName,
            version: imported.version,
            marketplacePath,
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const commitMayStillBeRunning =
            /local_plugin_commit_timeout/i.test(message) ||
            /runtime\.codex\.plugin\.install_local_first timed out/i.test(message)
          if (!commitMayStillBeRunning) {
            await requestLocalExecutor('executor.plugins.import_package.rollback', {
              marketplacePath,
              rollbackId: imported.rollbackId,
            }).catch(() => undefined)
          }
          clearLocalCodexPluginsReadStateCache()
          operation.fail(commitMayStillBeRunning ? 'confirm' : 'request')
          throw new Error(`Plugin package installation failed: ${message}`, { cause: error })
        }
      } catch (error) {
        operation.fail('request')
        throw error
      }
    },
    savePluginExample(destinationPath) {
      if (!isElectronRuntime()) {
        throw new Error('Saving the plugin example requires the Wework desktop app')
      }
      return requestLocalExecutor<string>('executor.plugins.example.save', { destinationPath })
    },
    readState(params = {}) {
      // Observe the real call before any awaits; E2E must detect an early read
      // even if the Executor queues it behind package synchronization.
      const finishObservation = params.marketplaceKinds?.includes('local')
        ? beginPluginRefreshDiagnostics('catalog')
        : undefined
      const result = readState({
        query: params.q,
        marketplaceId: params.marketplaceId,
        mergeAllMarketplaces: params.mergeAllMarketplaces,
        marketplaceKinds: params.marketplaceKinds,
        refresh: params.refresh,
        reuseInstalledInventory: params.reuseInstalledInventory,
      })
      if (!finishObservation) return result
      return result.then(
        state => {
          finishObservation()
          return state
        },
        error => {
          finishObservation('failed')
          throw error
        }
      )
    },
    readRemoteCatalog,
    async readMarketplacePluginDetail(marketplace, pluginName, options) {
      if (!isDesktopRuntime()) {
        throw new Error('Reading local plugin detail requires the Wework desktop app')
      }
      const normalizedMarketplaceId = marketplace.id.trim()
      const normalizedPluginName = pluginName.trim()
      if (!normalizedMarketplaceId || !normalizedPluginName) {
        throw new Error('Marketplace id and plugin name are required')
      }
      // The caller owns the inventory source. Never infer local/remote routing
      // from a separate catalog snapshot or wait on plugin/list here.
      const marketplaceMeta = { ...marketplace, id: normalizedMarketplaceId }
      if (
        !isLocalMarketplacePath(marketplace.path) &&
        !isOpenAiOfficialRemoteMarketplaceId(normalizedMarketplaceId)
      ) {
        throw new Error('Local plugin marketplace path is unavailable')
      }
      const scope = pluginDetailCacheScope()
      const detail = await readPluginDetail(marketplaceMeta, normalizedPluginName, options)
      const detailed = toInstalledPlugin(
        {
          name: marketplaceMeta.id,
          path: marketplaceMeta.path,
          interface: { displayName: marketplaceMeta.name },
          plugins: [],
        },
        detail.summary,
        detail
      )
      rememberInstalledPluginDetail(detailed, scope)
      return detailed
    },
    async listInstalledPlugins(options) {
      if (!isDesktopRuntime()) return { items: [] }
      if (!options?.refresh && !options?.requireComplete) {
        const fresh = await freshVerifiedReadState()
        if (fresh && !fresh.partial && fresh.installedPlugins.length > 0)
          return {
            items: fresh.installedPlugins,
            deviceId: fresh.deviceId,
            sourceReads: fresh.sourceReads,
          }
      }
      const scope = await captureInstalledReadScope()
      const mergeParams = { mergeAllMarketplaces: true as const }
      const peeked = peekLocalCodexPluginsReadState(mergeParams) || peekLocalCodexPluginsReadState()
      // Auto-sync / device inventory must bypass peek. Durable snapshots and a
      // fresh readState cache can both lag behind plugin/installed.
      if (!options?.refresh && !options?.requireComplete) {
        // Only trust a non-empty install list while the readState snapshot is still
        // fresh. Durable localStorage can keep installs for days after uninstall.
        const peekedIsFresh =
          Boolean(peeked) &&
          (isLocalCodexPluginsReadStateFresh(mergeParams) || isLocalCodexPluginsReadStateFresh())
        if (peeked && !peeked.partial && peeked.installedPlugins.length > 0 && peekedIsFresh) {
          return {
            items: peeked.installedPlugins,
            deviceId: peeked.deviceId,
            sourceReads: peeked.sourceReads,
          }
        }
      }
      const generation = nextReadStateGeneration++
      const loaded = await loadInstalledPluginsOnly(
        {
          requireComplete: options?.requireComplete,
        },
        scope
      )
      const installedPlugins = loaded.installedPlugins
      // Keep membership in memory only; the durable cache owns catalog data.
      rememberInstalledReadSnapshot(
        { ...loaded, installedPartial: loaded.partial },
        generation,
        loaded.bundledManifestGeneration
      )
      return {
        items: installedPlugins,
        deviceId: loaded.deviceId,
        sourceReads: loaded.sourceReads,
        ...(loaded.partial ? { partial: true } : {}),
      }
    },
    async listSkills(params = {}) {
      if (!isDesktopRuntime()) return []
      const response = catalogRecord(
        await codexAppServerRequest('skills/list', {
          cwds: params.cwds ?? [],
          forceReload: params.forceReload ?? false,
        })
      )
      return decodeCodexComposerSkills(response.data)
    },
    async listApps(params = {}) {
      if (!isDesktopRuntime()) return []
      params.signal?.throwIfAborted()
      const status = await ensureLocalExecutorStarted()
      const auth = await getLocalCodexAuthStatus()
      params.signal?.throwIfAborted()
      return appCatalog.read(
        JSON.stringify([
          status.deviceId,
          status.runtimeInstanceId,
          auth.sha256,
          settingsScopeEpoch,
        ]),
        params
      )
    },
    async listAvailablePlugins(params = {}) {
      const state = await readState({
        query: params.q,
        marketplaceId: params.marketplaceId,
        refresh: params.refresh,
      })
      return { items: state.marketplaceItems }
    },
    selectMarketplace(id) {
      rememberSelectedMarketplaceId(id)
      return readState({ marketplaceId: id })
    },
    rememberMarketplaceSelection(id) {
      rememberSelectedMarketplaceId(id)
    },
    async readInstalledPluginDetail(plugin, options) {
      return readDetailForInstalledPlugin(plugin, options)
    },
    async readInstalledPluginForTrial(id) {
      const findInstalled = (plugins: InstalledPlugin[]) =>
        plugins.find(plugin => matchesInstalledPluginTrialLookup(plugin, id))

      // Prefer membership-only sources. Chat/composer must never wait on
      // plugin/list (~10s) just to resolve connector localAuth for one plugin.
      const peeked =
        peekLocalCodexPluginsReadState({ mergeAllMarketplaces: true }) ||
        peekLocalCodexPluginsReadState()
      let installed: InstalledPlugin | null = null
      let installedManifestGeneration = 0
      if (cachedState) {
        installed = findInstalled(cachedState.installedPlugins) ?? null
        installedManifestGeneration = cachedStateBundledManifestGeneration
      }
      if (!installed && peeked) {
        installed = findInstalled(peeked.installedPlugins) ?? null
        installedManifestGeneration = 0
      }
      if (!installed) {
        const loaded = await loadInstalledPluginsOnly()
        installed = findInstalled(loaded.installedPlugins) ?? null
        installedManifestGeneration = loaded.bundledManifestGeneration
      }
      if (!installed) throw new Error('Codex plugin is not installed')
      if (installedPluginMarketplaceId(installed) === WEWORK_PERSONAL_MARKETPLACE_ID) {
        const marketplace =
          getInitializedBundledPluginMarketplace() ?? (await initializeBundledPluginMarketplace())
        const name = installed.spec.source.pluginKey
        if (marketplace.defaultPluginNames?.includes(name)) {
          const updated = await ensureBundledPluginInstalled(name)
          const currentPluginGeneration = getBundledPluginManifestGeneration?.(name) ?? 0
          if (updated !== false || currentPluginGeneration > installedManifestGeneration) {
            clearLocalCodexPluginsReadStateCache()
            installed = findInstalled((await loadInstalledPluginsOnly()).installedPlugins) ?? null
            if (!installed) throw new Error('Updated bundled plugin was not returned by app-server')
          }
        }
      }
      return readDetailForInstalledPlugin(installed)
    },
    async listConfiguredMarketplaces() {
      const accountEpoch = getPluginMarketplaceAccountEpoch()
      const scope = await ensureLocalExecutorStarted()
      const configured = await requestLocalExecutor<Omit<ConfiguredCodexMarketplace, 'name'>[]>(
        'runtime.codex.marketplace.list_configured',
        {}
      )
      const current = await ensureLocalExecutorStarted()
      if (
        accountEpoch !== getPluginMarketplaceAccountEpoch() ||
        current.deviceId !== scope.deviceId ||
        current.runtimeInstanceId !== scope.runtimeInstanceId
      )
        throw new ExpiredPluginInventoryRequest()
      if (!Array.isArray(configured)) throw new Error('Invalid configured marketplaces')
      const names = new Map(cachedState?.marketplaces.map(market => [market.id, market.name]))
      return configured.map(source => ({ ...source, name: names.get(source.id) ?? source.id }))
    },
    async checkGitMarketplaceVersions(id, sourceRevision) {
      const executor = await ensureLocalExecutorStarted()
      const result = await requestLocalExecutor<{ versions: CodexMarketplacePluginVersion[] }>(
        'runtime.codex.marketplace.check_updates',
        { marketplaceName: id, sourceRevision }
      )
      if ((await ensureLocalExecutorStarted()).runtimeInstanceId !== executor.runtimeInstanceId)
        throw new ExpiredPluginInventoryRequest()
      if (!Array.isArray(result.versions)) throw new Error('Invalid marketplace versions')
      return result.versions
    },
    async deleteMarketplace(id, sourceRevision, installationsRevision, confirmedPluginIds) {
      try {
        await codexAppServerRequest('marketplace/remove', {
          marketplaceName: id,
          sourceRevision,
          installationsRevision,
          confirmedPluginIds,
        })
        try {
          if (selectedMarketplaceId() === id) rememberSelectedMarketplaceId('')
        } catch {
          console.warn('[Wework plugins] Failed to clear removed marketplace selection')
        }
      } finally {
        clearLocalCodexPluginsReadStateCache()
      }
    },
    async upsertMarketplace(data) {
      const source = normalizeMarketplaceSource(data.path)
      if (data.id && data.id !== '') {
        const currentState = cachedState ?? (await readState())
        const existing = currentState.marketplaces.find(marketplace => marketplace.id === data.id)
        if (existing?.path === source) return currentState

        await codexAppServerRequest('marketplace/remove', {
          marketplaceName: data.id,
        })
      }
      const response = await codexAppServerRequest<{
        marketplaceName: string
        installedRoot: string
      }>('marketplace/add', {
        source,
        refName: null,
        sparsePaths: null,
      })
      rememberSelectedMarketplaceId(response.marketplaceName)
      clearLocalCodexPluginsReadStateCache()
      return readStateAcrossSameScopeInvalidations({
        marketplaceId: response.marketplaceName,
        refresh: true,
      })
    },
    async installPersonalPluginSource(item, isCurrent, onLocalCommit) {
      const source = await resolvePersonalPluginSource(item, isCurrent)
      requireCurrentPluginSourceScope(isCurrent)
      const commit = await requestLocalExecutor<LocalPluginInstallCommitResult>(
        'runtime.codex.plugin.install_local_first',
        {
          marketplacePath: codexMarketplaceManifestSource(source.marketplacePath),
          pluginName: source.pluginName,
        }
      )
      if (!commit.localCommitted)
        throw new Error('Personal plugin source installation did not commit')
      onLocalCommit?.(source)
      requireCurrentPluginSourceScope(isCurrent)
      resumeBundledPluginUpdates(source.pluginName)
      clearLocalCodexPluginsReadStateCache()
      const state = await loadInstalledPluginsOnly({ requireComplete: true })
      requireCurrentPluginSourceScope(isCurrent)
      const installed = state.installedPlugins.find(
        plugin =>
          plugin.spec.source.type === 'local' &&
          !isWegentManagedStorePlugin(plugin) &&
          plugin.spec.source.pluginKey === source.pluginName &&
          linkedCloudPluginId(plugin) === source.cloudPluginId &&
          [source.marketplacePath, source.selectedMarketplacePath].includes(
            normalizeMarketplaceSource(String(plugin.spec.sourcePayload?.marketplacePath || ''))
          )
      )
      if (!installed)
        throw new Error('Installed personal plugin source identity could not be confirmed')
      const detail = await readDetailForInstalledPlugin(installed)
      requireCurrentPluginSourceScope(isCurrent)
      return detail
    },
    async installAvailablePlugin(item, onLocalCommit) {
      // Install the selected shared-catalog entry. A scoped readState cache may
      // omit remote rows even though remote discovery already painted this item.
      const pluginId = item.id
      const itemMarketplaceId =
        typeof item.manifest?.marketplaceId === 'string' ? item.manifest.marketplaceId.trim() : ''
      if (!itemMarketplaceId) throw new Error('Codex plugin marketplace is missing')
      if (!item.name.trim()) throw new Error('Codex plugin name is missing')
      const marketplace: LocalCodexMarketplace = {
        id: itemMarketplaceId,
        name: itemMarketplaceId,
        path:
          (typeof item.manifest?.marketplacePath === 'string' &&
            item.manifest.marketplacePath.trim()) ||
          itemMarketplaceId,
      }
      const localMarketplace = isLocalMarketplacePath(marketplace.path)
      const marketplacePath =
        localMarketplace && isPersonalMarketplaceId(marketplace.id)
          ? codexMarketplaceManifestSource(marketplace.path)
          : marketplace.path
      const installNames = localMarketplace
        ? [pluginInstallName(item, true)]
        : await resolveRemoteInstallPluginNames(marketplace, item)
      let installError: unknown = null
      let installResult: unknown
      let acceptedPluginName = ''
      for (let index = 0; index < installNames.length; index += 1) {
        const pluginName = installNames[index]
        try {
          installResult = await codexAppServerRequest('plugin/install', {
            marketplacePath: localMarketplace ? marketplacePath : null,
            remoteMarketplaceName: localMarketplace ? null : marketplace.id,
            pluginName,
          })
          installError = null
          acceptedPluginName = pluginName
          break
        } catch (error) {
          installError = error
          const message = error instanceof Error ? error.message : String(error)
          const hasMore = index < installNames.length - 1
          if (!hasMore || !isRetriablePluginInstallCandidateError(message)) {
            throw error
          }
        }
      }
      if (installError) throw installError
      if (localMarketplace && isPersonalMarketplaceId(marketplace.id))
        onLocalCommit?.({
          pluginName: acceptedPluginName,
          marketplacePath: normalizeMarketplaceSource(marketplace.path),
        })
      if (marketplace.id === WEWORK_PERSONAL_MARKETPLACE_ID) {
        resumeBundledPluginUpdates(acceptedPluginName)
      }
      clearLocalCodexPluginsReadStateCache()
      if (!localMarketplace) {
        return remotePluginInstallation(
          {
            ...item,
            remotePluginId: isCodexRemoteInstallPluginName(acceptedPluginName, item.name)
              ? acceptedPluginName
              : item.remotePluginId,
          },
          installResult
        )
      }
      // Local package installation still verifies its on-device membership.
      const state = await loadInstalledPluginsOnly({ requireComplete: true })
      const installed = state.installedPlugins.find(plugin => {
        if (String(installedPluginId(plugin)) === String(pluginId)) return true
        const marketplaceName =
          typeof plugin.spec.sourcePayload?.marketplaceName === 'string'
            ? plugin.spec.sourcePayload.marketplaceName
            : typeof plugin.metadata.namespace === 'string'
              ? plugin.metadata.namespace
              : plugin.spec.source.marketplace || plugin.spec.source.providerKey
        const expectedMarketplaceName =
          typeof item.manifest?.marketplaceId === 'string'
            ? item.manifest.marketplaceId
            : marketplace.id
        return (
          plugin.spec.source.pluginKey === item.name &&
          (marketplaceName === expectedMarketplaceName ||
            (isPersonalMarketplaceId(marketplaceName) &&
              isPersonalMarketplaceId(expectedMarketplaceName)))
        )
      })
      if (!installed) throw new Error('Codex plugin installed but not returned by app-server')
      const detail = await readPluginDetail(marketplace, item.name)
      return {
        ...installed,
        spec: {
          ...installed.spec,
          components: pluginComponents(detail),
        },
      }
    },
    async updateInstalledPlugin(id, data) {
      let deviceId = getKnownLocalExecutorDeviceId()?.trim() ?? ''
      resetInMemoryReadStateForDevice(deviceId)
      let epoch = settingsScopeEpoch
      const operation = beginPluginSettingsRequest(
        'native-local',
        id,
        data,
        () =>
          Boolean(deviceId) &&
          deviceId === getKnownLocalExecutorDeviceId()?.trim() &&
          epoch === settingsScopeEpoch
      )
      const assertCurrent = () => {
        if (!operation.isCurrent()) throw new ExpiredPluginSettingsRequest()
      }
      try {
        const currentState = cachedState ?? (await readState())
        if (!deviceId) {
          deviceId = currentState.deviceId
          epoch = settingsScopeEpoch
        }
        assertCurrent()
        const plugin = currentState.installedPlugins.find(
          plugin => String(installedPluginId(plugin)) === String(id)
        )
        if (!plugin) throw new Error('Codex plugin is not installed')
        const enabled = operation.currentUpdate().enabled
        if (enabled !== undefined) {
          await writeCodexPluginEnabledConfig(installedPluginConfigId(plugin, id), enabled)
        }
        const componentRequest = operation.currentUpdate().componentStates
        const componentKeys = Object.keys(componentRequest ?? {})
        const componentResults = componentRequest
          ? await Promise.allSettled(
              Object.entries(componentRequest).map(async ([componentKey, enabled]) => {
                const skillName = componentKey.startsWith('skill:')
                  ? componentKey.slice('skill:'.length)
                  : componentKey
                const skill = plugin.spec.components.skills.find(skill => skill.name === skillName)
                const result = await codexAppServerRequest<{ effectiveEnabled: boolean }>(
                  'skills/config/write',
                  {
                    path: skill?.path ?? null,
                    name: skill?.path ? null : skillName,
                    enabled,
                  }
                )
                if (
                  typeof result?.effectiveEnabled !== 'boolean' ||
                  result.effectiveEnabled !== enabled
                ) {
                  throw new Error('Codex did not apply the requested skill setting')
                }
                return [componentKey, result.effectiveEnabled] as const
              })
            )
          : undefined
        assertCurrent()
        const retainedComponentStates = cachedState?.installedPlugins.find(
          candidate => String(installedPluginId(candidate)) === String(id)
        )?.spec.componentStates
        invalidateReadState(deviceId)
        const currentComponents = operation.currentUpdate().componentStates ?? {}
        const failedWrite = componentResults?.find(
          (result, index) =>
            result.status === 'rejected' && Object.hasOwn(currentComponents, componentKeys[index])
        )
        if (failedWrite?.status === 'rejected') {
          try {
            const state = await readState({ refresh: true })
            assertCurrent()
            const installed = state.installedPlugins.find(
              plugin => String(installedPluginId(plugin)) === String(id)
            )
            if (installed) await readDetailForInstalledPlugin(installed)
          } catch (error) {
            assertCurrent()
            invalidateReadState(deviceId)
            console.warn(
              '[Wework] Failed to reconcile Codex plugin settings after a write failure',
              {
                errorType: error instanceof Error ? error.name : 'Unknown',
              }
            )
          }
          throw failedWrite.reason
        }
        const state = await readState({ refresh: true })
        assertCurrent()
        const installed = state.installedPlugins.find(
          plugin => String(installedPluginId(plugin)) === String(id)
        )
        if (!installed) throw new Error('Updated Codex plugin was not returned by app-server')
        if (!componentResults) return installed
        const componentStates = Object.fromEntries(
          componentResults.flatMap(result =>
            result.status === 'fulfilled' &&
            Object.hasOwn(operation.currentUpdate().componentStates ?? {}, result.value[0])
              ? [result.value]
              : []
          )
        )
        const latest = cachedState?.installedPlugins.find(
          candidate => String(installedPluginId(candidate)) === String(id)
        )
        const updated = {
          ...installed,
          spec: {
            ...installed.spec,
            componentStates: {
              ...plugin.spec.componentStates,
              ...retainedComponentStates,
              ...installed.spec.componentStates,
              ...latest?.spec.componentStates,
              ...componentStates,
            },
          },
        }
        rememberInstalledPluginDetail(
          updated,
          pluginDetailCacheScope(),
          updated.spec.componentStates
        )
        return updated
      } finally {
        operation.finish()
      }
    },
    async uninstallInstalledPlugin(id) {
      const requestedId = String(id)
      const localPersonalSuffix = `@${WEWORK_PERSONAL_MARKETPLACE_ID}`
      if (requestedId.endsWith(localPersonalSuffix)) {
        const pluginName = requestedId.slice(0, -localPersonalSuffix.length)
        if (pluginName) {
          await uninstallWeworkPersonalPluginLocally(pluginName)
          return
        }
      }
      const currentState = cachedState ?? (await readState({ mergeAllMarketplaces: true }))
      const marketplaceItem = currentState.marketplaceItems.find(
        item =>
          String(item.id) === requestedId ||
          String(item.installedPluginId ?? '') === requestedId ||
          String(item.remotePluginId ?? '') === requestedId
      )
      const installed =
        currentState.installedPlugins.find(
          plugin => String(installedPluginId(plugin)) === requestedId
        ) ||
        (marketplaceItem
          ? currentState.installedPlugins.find(plugin => {
              const marketplaceName =
                plugin.spec.source.marketplace ||
                plugin.spec.source.providerKey ||
                (typeof plugin.spec.sourcePayload?.marketplaceName === 'string'
                  ? plugin.spec.sourcePayload.marketplaceName
                  : plugin.metadata.namespace)
              return (
                plugin.spec.source.pluginKey === marketplaceItem.name &&
                pluginMarketplaceIdentity(
                  marketplaceItem.name,
                  typeof marketplaceName === 'string' ? marketplaceName : ''
                ) ===
                  pluginMarketplaceIdentity(
                    marketplaceItem.name,
                    typeof marketplaceItem.manifest?.marketplaceId === 'string'
                      ? marketplaceItem.manifest.marketplaceId
                      : ''
                  )
              )
            })
          : undefined)
      const payload =
        installed?.spec.sourcePayload && typeof installed.spec.sourcePayload === 'object'
          ? (installed.spec.sourcePayload as Record<string, unknown>)
          : {}
      const marketplace =
        installed?.spec.source.marketplace ||
        installed?.spec.source.providerKey ||
        (typeof payload.marketplaceName === 'string' ? payload.marketplaceName : '') ||
        installed?.metadata.namespace ||
        (typeof marketplaceItem?.manifest?.marketplaceId === 'string'
          ? marketplaceItem.manifest.marketplaceId
          : '')
      const marketplaceName = typeof marketplace === 'string' ? marketplace : ''
      const pluginName =
        installed?.spec.source.pluginKey ||
        marketplaceItem?.name ||
        requestedId.split('@')[0] ||
        requestedId
      if (marketplaceName === WEWORK_PERSONAL_MARKETPLACE_ID) {
        await uninstallWeworkPersonalPluginLocally(String(pluginName))
        return
      }
      const remotePluginId =
        (typeof payload.remotePluginId === 'string' && payload.remotePluginId.trim()) ||
        (typeof installed?.spec.source.catalogItemId === 'string' &&
          installed.spec.source.catalogItemId.trim()) ||
        (typeof marketplaceItem?.remotePluginId === 'string' &&
          marketplaceItem.remotePluginId.trim()) ||
        ''
      const installedId = installed ? installedPluginId(installed) : null
      const pluginIds = [
        ...buildPluginUninstallCandidateIds({
          requestedId,
          pluginName: String(pluginName),
          marketplaceName,
          remotePluginId,
          marketplaceItemId: marketplaceItem ? String(marketplaceItem.id) : '',
          installedId:
            typeof installedId === 'string' || typeof installedId === 'number'
              ? String(installedId)
              : '',
        }),
        ...(isPersonalMarketplaceId(marketplaceName)
          ? [
              `${pluginName}@${CODEX_PERSONAL_MARKETPLACE_ID}`,
              `${pluginName}@${WEWORK_PERSONAL_MARKETPLACE_ID}`,
            ]
          : []),
      ].filter((value, index, all) => value && all.indexOf(value) === index)
      let uninstallAccepted = false
      let lastUninstallError: unknown = null
      for (const pluginId of pluginIds) {
        try {
          await codexAppServerRequest('plugin/uninstall', { pluginId })
          uninstallAccepted = true
          clearLocalCodexPluginsReadStateCache()
        } catch (error) {
          lastUninstallError = error
          if (
            isRetriablePluginUninstallCandidateError(
              getErrorMessage(error, 'Plugin uninstall failed')
            )
          ) {
            continue
          }
          if (!uninstallAccepted) throw error
          // A previous candidate already uninstalled; alias cleanup must not look
          // like a hard fail.
          throw new LocalPluginUninstallCleanupError(
            getErrorMessage(error, 'Failed to uninstall plugin alias'),
            { cause: error }
          )
        }
      }
      if (!uninstallAccepted) {
        throw lastUninstallError instanceof Error
          ? lastUninstallError
          : new Error(
              getErrorMessage(lastUninstallError, 'Plugin uninstall failed') ||
                `Failed to uninstall plugin; tried ids: ${pluginIds.join(', ')}`
            )
      }
      const after = await loadInstalledPluginsOnly({ requireComplete: true })
      const stillInstalled = after.installedPlugins.some(plugin => {
        if (plugin.spec.installState !== 'installed') return false
        const marketplace =
          plugin.spec.source.marketplace ||
          plugin.spec.source.providerKey ||
          (typeof plugin.spec.sourcePayload?.marketplaceName === 'string'
            ? plugin.spec.sourcePayload.marketplaceName
            : plugin.metadata.namespace)
        return (
          plugin.spec.source.pluginKey === pluginName &&
          (!marketplaceName ||
            pluginMarketplaceIdentity(pluginName, String(marketplace || '')) ===
              pluginMarketplaceIdentity(pluginName, marketplaceName))
        )
      })
      if (stillInstalled) {
        throw new Error(
          `Plugin "${pluginName}" is still installed after uninstall; tried ids: ${pluginIds.join(', ')}`
        )
      }
    },
  }
}

function localMarketplaceSource(marketplace: CodexPluginMarketplaceEntry) {
  return sharedLocalMarketplaceSource(marketplace, key => i18n.t(key))
}
function toInstalledPlugin(
  marketplace: CodexPluginMarketplaceEntry,
  plugin: CodexPluginSummary,
  detail?: CodexPluginDetail | null
): InstalledPlugin {
  return sharedToInstalledPlugin(marketplace, plugin, detail, key => i18n.t(key))
}
function mergeInstalledPluginSummaries(
  installed: CodexPluginMarketplaceEntry[],
  available: CodexPluginMarketplaceEntry[]
): InstalledPlugin[] {
  return sharedMergeInstalledPluginSummaries(installed, available, key => i18n.t(key))
}
function toWegentStoreInstalledPlugin(
  plugin: WegentStorePluginSummary,
  storePath: string
): InstalledPlugin {
  return sharedToWegentStoreInstalledPlugin(plugin, storePath, key => i18n.t(key))
}
