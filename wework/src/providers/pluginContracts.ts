import type { CustomMcpService } from './mcpContracts'
import i18n from '@/i18n'
import type { LocalPluginInventoryRead } from '@/features/plugins/pluginInventorySources'
import type {
  DeviceInfo,
  InstalledPlugin,
  InstalledPluginComponents,
  InstalledPluginListResponse,
  InstalledPluginUpdateRequest,
  LocalDeviceApp,
  LocalDeviceSkill,
  PluginCopyResponse,
  PluginMarketplaceItem,
  PluginMarketplaceListResponse,
} from '@/types/api'

export interface RuntimeLocalMarketplace {
  id: string
  name: string
  path: string
}

export interface RuntimeLocalPluginsState {
  partial?: boolean
  sourceReads?: LocalPluginInventoryRead['sourceReads']
  marketplaceItems: PluginMarketplaceItem[]
  installedPlugins: InstalledPlugin[]
  marketplaces: RuntimeLocalMarketplace[]
  selectedMarketplaceId: string
  marketplacePath: string
  installRegistryPath: string
  deviceId: string
}

export interface RuntimeHomeMigrationStatus {
  managedHome: string
  nativeHome: string
  managedHomeExists: boolean
  nativeHomeExists: boolean
  shouldPromptMigration: boolean
}

export type ExternalContentSource = string

export interface ExternalContentImportOption {
  readonly id: ExternalContentSource
  readonly name: string
  readonly supportsAccountSignIn?: boolean
}

export interface ExternalContentImportResult {
  source: ExternalContentSource
  sourcePath: string
  destinationPath: string
  importedEntries: string[]
}

export interface RuntimeLocalPluginConfig {
  runtimeHome: string
  configPath: string
  remoteAppsEnabled: boolean
  enabledPluginKeys?: string[]
  disabledPluginKeys?: string[]
}

export interface RuntimeLocalPluginConfigPatch {
  remoteAppsEnabled?: boolean
}

export interface RuntimeMarketplacePluginVersion {
  pluginName: string
  installedVersion: string | null
  version: string | null
}

export interface ConfiguredRuntimeMarketplace extends Pick<RuntimeLocalMarketplace, 'id' | 'name'> {
  sourceType: 'git' | 'local'
  gitRef: string | null
  sourceRevision: string
  installationsRevision: string | null
  installed: { id: string; name: string; version: string | null }[] | null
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

export interface PluginDetailReadOptions {
  version?: string
  refresh?: boolean
}

export interface RemotePluginCatalogSnapshot {
  items: PluginMarketplaceItem[]
  fetchedAt: number
}

export interface RuntimeLocalPluginApi {
  importExternalContent(source: ExternalContentSource): Promise<ExternalContentImportResult>
  readLocalConfig(): Promise<RuntimeLocalPluginConfig>
  updateLocalConfig(patch: RuntimeLocalPluginConfigPatch): Promise<RuntimeLocalPluginConfig>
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
    reuseInstalledInventory?: boolean
  }): Promise<RuntimeLocalPluginsState>
  readMarketplacePluginDetail(
    marketplace: RuntimeLocalMarketplace,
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
  selectMarketplace(id: string): Promise<RuntimeLocalPluginsState>
  rememberMarketplaceSelection(id: string): void
  readInstalledPluginForTrial(id: string | number): Promise<InstalledPlugin>
  readInstalledPluginDetail(
    plugin: InstalledPlugin,
    options?: PluginDetailReadOptions
  ): Promise<InstalledPlugin>
  listConfiguredMarketplaces(): Promise<ConfiguredRuntimeMarketplace[]>
  checkGitMarketplaceVersions(
    id: string,
    sourceRevision: string
  ): Promise<RuntimeMarketplacePluginVersion[]>
  deleteMarketplace(
    id: string,
    sourceRevision: string,
    installationsRevision: string,
    confirmedPluginIds: string[]
  ): Promise<void>
  upsertMarketplace(data: { id?: string; path: string }): Promise<RuntimeLocalPluginsState>
  installAvailablePlugin(
    item: PluginMarketplaceItem,
    onLocalCommit?: (source: LocalPluginInstallSource) => void
  ): Promise<InstalledPlugin>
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

export type ProjectDevicePluginApi = Pick<
  RuntimeLocalPluginApi,
  'readState' | 'installAvailablePlugin'
> & {
  /** Concurrent reads must separate different runtime instances of the same device. */
  getCacheScope(): string | number
  /** A remote write remains bound to the exact device and skill returned by this read. */
  readRemoteSkills?(): Promise<{
    skills: StandaloneSkill[]
    errors: Array<{ message: string }>
    setEnabled(skill: StandaloneSkill, enabled: boolean): Promise<void>
  }>
  /** Live device inventory without marketplace discovery or account rows. */
  readInstalledPlugins(): Promise<{
    items: InstalledPlugin[]
    partial?: boolean
    /** The same runtime and membership snapshot must still own these plugin objects. */
    isCurrent(): boolean
  }>
  /** Only native installations from this device's current inventory are writable. */
  setPluginEnabled(plugin: InstalledPlugin, enabled: boolean): Promise<void>
  observeDevice?: (device: DeviceInfo | null) => void
  invalidate?: () => void
  checkSupport?: () => Promise<void>
}

export class ProjectPluginsUnsupportedError extends Error {
  constructor() {
    super(i18n.t('common:workbench.project_plugins_upgrade_required'))
    this.name = 'ProjectPluginsUnsupportedError'
  }
}

export type ProjectPluginRequest = <T>(
  method: string,
  params?: Record<string, unknown>
) => Promise<T>

export interface RuntimeHomeInitializationSnapshot {
  status: RuntimeHomeMigrationStatus | null
  checked: boolean
  checking: boolean
  isInitializing: boolean
  error: { cause: unknown } | null
}

export interface RuntimeHomeInitializationSource {
  getSnapshot(): RuntimeHomeInitializationSnapshot
  refreshStatus(): Promise<void>
  subscribe(listener: () => void): () => void
  initialize(migrateNativeHome: boolean): Promise<void>
}

export interface RuntimePluginConnectorAuth {
  errorKey(error: unknown): string
  readAuthorizationApps(
    listApps: RuntimeLocalPluginApi['listApps'],
    forceRefetch?: boolean
  ): Promise<LocalDeviceApp[]>
  resolveConnectorApp(
    apps: LocalDeviceApp[],
    connector: NonNullable<InstalledPluginComponents['connectors']>[number],
    declaredApps?: InstalledPluginComponents['apps']
  ): LocalDeviceApp | null
  appAuthorizationUrl(app: LocalDeviceApp): string | null
}

export interface StandaloneSkill {
  name: string
  description: string
  path: string
  scope: string
  enabled: boolean
  pluginId?: string | null
}

export interface RuntimeSkillInventory {
  list(
    projectPath?: string,
    forceReload?: boolean
  ): Promise<{ skills: StandaloneSkill[]; errors: Array<{ message: string }> }>
  setEnabled(path: string, enabled: boolean): Promise<void>
  readHome(): Promise<string>
}

export type {
  CustomMcpConfig,
  CustomMcpList,
  CustomMcpEdit,
  CustomMcpService,
} from './mcpContracts'

export interface RuntimeProviderPluginService {
  readonly customMcp: CustomMcpService
  readonly skillInventory: RuntimeSkillInventory
  readonly externalImportSources: readonly ExternalContentImportOption[]
  createLocalPluginApi(): RuntimeLocalPluginApi
  createLocalProjectDevicePluginApi(deviceId?: string): ProjectDevicePluginApi
  createRemoteProjectDevicePluginApi(
    deviceId: string,
    request: ProjectPluginRequest
  ): ProjectDevicePluginApi
  writeDevicePluginEnabled(
    pluginId: string,
    enabled: boolean,
    request: ProjectPluginRequest
  ): Promise<unknown>
  createHomeInitializationSource(skip: boolean): RuntimeHomeInitializationSource
  clearReadStateCache(): void
  peekReadState(params?: {
    marketplaceId?: string
    mergeAllMarketplaces?: boolean
    marketplaceKinds?: Array<'local'>
  }): RuntimeLocalPluginsState | null
  peekInstalledInventory(): LocalPluginInventoryRead | null
  listLocalInstalledPluginsFromDisk(): Promise<InstalledPlugin[]>
  readLocalInstalledInventoryFromDisk(): Promise<LocalPluginInventoryRead>
  readPluginReconciliationInventory(): Promise<InstalledPlugin[]>
  listPersonalMarketplacePluginsFromDisk(
    requireComplete?: boolean
  ): Promise<PluginMarketplaceItem[]>
  applyInstalledPluginsToMarketplaceItems(
    items: PluginMarketplaceItem[],
    installed: InstalledPlugin[]
  ): PluginMarketplaceItem[]
  pluginMarketplaceIdentity(pluginName: string, marketplaceName: string): string
  normalizeMarketplaceSource(source: string): string
  isExpiredInventoryRequestError(error: unknown): boolean
  isRemoteCatalogIdentityChangedError(error: unknown): boolean
  isRemoteCatalogStorageError(error: unknown): boolean
  isOfficialRemoteMarketplaceItem(item: PluginMarketplaceItem): boolean
  hasRemoteCatalogSnapshotOrRefresh(): Promise<boolean>
  clearRemoteCatalog(): void
  reconcileRemoteInstallations(
    previous: InstalledPlugin[],
    incoming: InstalledPlugin[]
  ): InstalledPlugin[]
  connectorAuth: RuntimePluginConnectorAuth
}
