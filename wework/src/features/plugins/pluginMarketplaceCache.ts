import type {
  InstalledPlugin,
  InstalledPluginComponents,
  LocalDeviceApp,
  PluginInterface,
  PluginMarketplaceItem,
} from '@/types/api'
import type { InstalledPluginItem } from '@/components/plugins/PluginManagementRows'
import { slimPluginComponentsForCache } from '@/features/plugins/slimPluginComponents'
import { slimPluginManifestForCache } from '@/features/plugins/slimPluginManifest'
import { decompressFromUTF16 } from 'lz-string'
import {
  encodeMarketplaceCatalog,
  decodeMarketplaceCatalog,
  resetMarketplaceCatalogEncoding,
  type CachedCatalog,
} from './pluginMarketplaceCatalogCache'
import {
  advancePluginInventoryMutationVersion,
  advancePluginMarketplaceAccountEpoch,
  getPluginInventoryMutationVersion,
  getPluginMarketplaceAccountEpoch,
  registerRemoteCatalogAccountInvalidator,
} from './pluginCatalogEpoch'
import { resolveRuntimeProviderExtension, type RemotePluginCatalogSnapshot } from '@/providers'

const getPluginService = () => resolveRuntimeProviderExtension('plugins')

export { getPluginInventoryMutationVersion, getPluginMarketplaceAccountEpoch }
import {
  inventoryIdentity,
  indexLocalPluginSources,
  localPluginSourceItems,
  type LocalInstalledSources,
  type LocalInstalledSourceStatus,
} from './pluginInventorySources'

export interface PluginMarketplaceCacheSnapshot {
  /** Confirmed mutations invalidate reads started before this revision. */
  mutationRevision?: number
  cacheKey: string
  marketplaceItems: PluginMarketplaceItem[]
  /** Full domain records; presentation fields are derived by each consumer. */
  installedPlugins: InstalledPlugin[]
  /** Source membership references the canonical records instead of duplicating them. */
  localInstalledSources?: LocalInstalledSources
  localInstalledSourceStatus?: LocalInstalledSourceStatus
  /** A complete installed-only refresh succeeded, including an empty inventory. */
  installedPluginsFetchedAt?: number
  /** Identifies the verified remote directory projected into the live inventory. */
  openAiCatalogFetchedAt?: number
  /** App authorization is separate from package installation and enablement. */
  apps?: LocalDeviceApp[]
  connectorApps?: LocalDeviceApp[]
  appsFetchedAt?: number
  connectorAppsFetchedAt?: number
  marketplaces: Array<{
    key: string
    id: string
    name: string
    kind: 'local' | 'cloud'
    path?: string
  }>
  selectedMarketplaceKey: string
  deviceId: string
  fetchedAt: number
  /**
   * True when durable storage had to drop inlined data-URL logos to fit quota.
   * Callers must revalidate from the network and not prefer the warm snapshot's
   * empty logo fields over a fresh catalog response.
   */
  logosStripped?: boolean
}

/** Canonical renderer inventory. Older marketplace snapshots are rebuildable and not migrated. */
const STORAGE_KEY = 'wework.plugins.inventory.v2'
const LEGACY_STORAGE_KEYS = [
  'wework.plugins.inventory.v1',
  'wework.plugins.marketplaceCache.v2',
  'wework.plugins.marketplaceCache.v1',
] as const
/** Keep a warm catalog / installed strip across app restarts. */
const DURABLE_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** Never let one inlined package logo consume a material share of WebView storage. */
const MAX_PERSISTED_LOGO_CHARS = 4096
const COMPRESSED_STORAGE_PREFIX = 'lz:'

interface PersistedMarketplaceCacheStore {
  entries: Record<string, PluginMarketplaceCacheSnapshot>
}
type StoredSnapshot =
  | PluginMarketplaceCacheSnapshot
  | (Omit<PluginMarketplaceCacheSnapshot, 'marketplaceItems'> & CachedCatalog)

let snapshot: PluginMarketplaceCacheSnapshot | null = null
let scopeRevision = 0

function adoptSnapshot(next: PluginMarketplaceCacheSnapshot | null): void {
  if (!next || snapshot?.cacheKey !== next.cacheKey || snapshot?.deviceId !== next.deviceId)
    scopeRevision += 1
  snapshot = next
}

/** A settings mutation belongs to the inventory scope, including across page navigation. */
export function capturePluginMarketplaceScope(cacheKey: string, deviceId: string) {
  const revision = scopeRevision
  return () =>
    revision === scopeRevision && snapshot?.cacheKey === cacheKey && snapshot.deviceId === deviceId
}
type MarketplaceCacheListener = (next: PluginMarketplaceCacheSnapshot | null) => void
const listeners = new Set<MarketplaceCacheListener>()
const PERSIST_DEBOUNCE_MS = 300
let pendingPersist: PluginMarketplaceCacheSnapshot | null = null
let persistTimeoutId: number | null = null
let lastPersistedSignature = ''
let persistFlushBound = false

export function pluginMarketplaceCacheKey(
  cloudApiBaseUrl?: string | null,
  cloudToken?: string | null
): string {
  const tokenHint = cloudToken ? cloudToken.slice(-12) : 'anon'
  return `${cloudApiBaseUrl || ''}|${tokenHint}`
}

export function splitPluginMarketplaceCacheKey(cacheKey: string): {
  apiBase: string
  tokenHint: string
} {
  const separator = cacheKey.lastIndexOf('|')
  if (separator < 0) return { apiBase: cacheKey, tokenHint: 'anon' }
  return {
    apiBase: cacheKey.slice(0, separator),
    tokenHint: cacheKey.slice(separator + 1) || 'anon',
  }
}

function slimLogoField(value?: string | null): string | null | undefined {
  if (typeof value !== 'string') return value
  if (value.startsWith('data:') && value.length > MAX_PERSISTED_LOGO_CHARS) return null
  return value
}

function slimInterface(interfaceData?: PluginInterface | null): PluginInterface | null {
  if (!interfaceData) return null
  return {
    defaultPrompt: interfaceData.defaultPrompt,
    displayName: interfaceData.displayName ?? null,
    shortDescription: interfaceData.shortDescription ?? null,
    developerName: interfaceData.developerName ?? null,
    category: interfaceData.category ?? null,
    capabilities: interfaceData.capabilities,
    websiteUrl: interfaceData.websiteUrl ?? null,
    privacyPolicyUrl: interfaceData.privacyPolicyUrl ?? null,
    termsOfServiceUrl: interfaceData.termsOfServiceUrl ?? null,
    logo: slimLogoField(interfaceData.logo),
    logoDark: slimLogoField(interfaceData.logoDark),
    composerIcon: slimLogoField(interfaceData.composerIcon),
    brandColor: interfaceData.brandColor ?? null,
  }
}

function hasOversizedLogo(interfaceData?: PluginInterface | null): boolean {
  if (!interfaceData) return false
  return [interfaceData.logo, interfaceData.logoDark, interfaceData.composerIcon].some(
    value =>
      typeof value === 'string' &&
      value.startsWith('data:') &&
      value.length > MAX_PERSISTED_LOGO_CHARS
  )
}

function persistableComponents(components: InstalledPluginComponents): InstalledPluginComponents {
  // Preserve invocation and presentation metadata across restart. Runtime MCP
  // server configuration remains outside durable browser storage.
  return {
    ...slimPluginComponentsForCache(components),
    skills: components.skills,
    commands: components.commands,
    templates: components.templates,
    apps: components.apps,
    agents: components.agents,
    hooks: components.hooks,
    lsps: components.lsps,
    monitors: components.monitors,
    bins: components.bins,
    mcps: components.mcps.map(mcp => ({ name: mcp.name, server: {} })),
  }
}

function slimMarketplaceItem(item: PluginMarketplaceItem): PluginMarketplaceItem {
  return {
    ...item,
    interface: slimInterface(item.interface),
    components: persistableComponents(item.components),
    manifest: slimPluginManifestForCache(item.manifest),
  }
}

function toPersistedSnapshot(
  next: PluginMarketplaceCacheSnapshot,
  slimItems = true
): PluginMarketplaceCacheSnapshot {
  const pluginService = next.openAiCatalogFetchedAt == null ? null : getPluginService()
  const marketplaceItems =
    pluginService == null
      ? next.marketplaceItems
      : next.marketplaceItems.filter(item => !pluginService.isOfficialRemoteMarketplaceItem(item))
  const logosStripped =
    next.logosStripped === true ||
    marketplaceItems.some(item => hasOversizedLogo(item.interface)) ||
    next.installedPlugins.some(plugin => hasOversizedLogo(plugin.spec.interface))
  return {
    ...next,
    logosStripped,
    openAiCatalogFetchedAt: undefined,
    marketplaceItems: slimItems ? marketplaceItems.map(slimMarketplaceItem) : marketplaceItems,
    installedPlugins: next.installedPlugins.map(plugin => ({
      ...plugin,
      spec: {
        ...plugin.spec,
        interface: slimInterface(plugin.spec.interface),
        components: persistableComponents(plugin.spec.components),
      },
    })),
  }
}

let forgotLegacyCache = false

function forgetLegacyMarketplaceCache(): void {
  if (forgotLegacyCache || typeof window === 'undefined') return
  forgotLegacyCache = true
  try {
    for (const key of LEGACY_STORAGE_KEYS) window.localStorage.removeItem(key)
  } catch {
    // Ignore storage failures. Live inventory loading remains authoritative.
  }
}

function readPersistedStore(): PersistedMarketplaceCacheStore {
  if (typeof window === 'undefined') return { entries: {} }
  forgetLegacyMarketplaceCache()
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return { entries: {} }
    const json = raw.startsWith(COMPRESSED_STORAGE_PREFIX)
      ? decompressFromUTF16(raw.slice(COMPRESSED_STORAGE_PREFIX.length))
      : raw
    if (!json) return { entries: {} }
    const parsed = JSON.parse(json) as { entries: Record<string, StoredSnapshot> }
    if (!parsed || typeof parsed !== 'object' || !parsed.entries) return { entries: {} }
    const compacted = {
      entries: Object.fromEntries(
        Object.entries(parsed.entries).map(([key, entry]) => {
          if (typeof entry.marketplaceItems === 'string' && 'marketplaceState' in entry) {
            const { marketplaceState, ...document } = entry
            const restored = toPersistedSnapshot({
              ...document,
              marketplaceItems: decodeMarketplaceCatalog({
                marketplaceItems: entry.marketplaceItems,
                marketplaceState,
              }),
            })
            encodeMarketplaceCatalog(restored.marketplaceItems, slimMarketplaceItem)
            return [key, restored]
          }
          if (!Array.isArray(entry.marketplaceItems))
            throw new Error('Invalid plugin directory cache')
          return [key, toPersistedSnapshot({ ...entry, marketplaceItems: entry.marketplaceItems })]
        })
      ),
    }
    const legacy = Object.values(parsed.entries).some(entry =>
      Array.isArray(entry.marketplaceItems)
    )
    const compactedRaw = legacy ? JSON.stringify(compacted) : raw
    if (compactedRaw.length < raw.length) {
      // Early inventory builds could persist complete plugin details and large
      // data-URL logos. Rewrite the current format without importing legacy keys.
      try {
        window.localStorage.setItem(STORAGE_KEY, compactedRaw)
      } catch {
        // The compact in-memory value is still usable for this session.
      }
    }
    return compacted
  } catch {
    return { entries: {} }
  }
}

function isQuotaExceededError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const name = 'name' in error ? String(error.name) : ''
  const code = 'code' in error ? Number(error.code) : NaN
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || code === 22
}

function writePersistedStore(store: PersistedMarketplaceCacheStore, compact = false): void {
  if (typeof window === 'undefined') return
  const entries = Object.fromEntries(
    Object.entries(store.entries).map(([key, entry]) => {
      const catalog = encodeMarketplaceCatalog(entry.marketplaceItems, slimMarketplaceItem, compact)
      return [
        key,
        {
          ...entry,
          marketplaceItems: catalog.marketplaceItems,
          marketplaceState: catalog.marketplaceState,
        },
      ]
    })
  )
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ entries }))
}

function isUsableSnapshot(
  entry: PluginMarketplaceCacheSnapshot | null | undefined,
  cacheKey?: string
): entry is PluginMarketplaceCacheSnapshot {
  if (!entry) return false
  if (cacheKey && entry.cacheKey !== cacheKey) return false
  if (typeof entry.fetchedAt !== 'number') return false
  if (Date.now() - entry.fetchedAt > DURABLE_TTL_MS) return false
  return Array.isArray(entry.installedPlugins) && Array.isArray(entry.marketplaceItems)
}

function readPersistedSnapshot(cacheKey: string): PluginMarketplaceCacheSnapshot | null {
  const store = readPersistedStore()
  const entry = store.entries[cacheKey]
  if (!isUsableSnapshot(entry, cacheKey)) return null
  if (
    splitPluginMarketplaceCacheKey(cacheKey).tokenHint !== 'anon' &&
    Object.keys(store.entries).length > 1
  ) {
    try {
      // Only the active authenticated account can paint the next app launch.
      // Keeping several full catalogs consumed the quota needed by the canonical
      // local/OpenAI cache and made every background return wait on plugin/list.
      writePersistedStore({ entries: { [cacheKey]: entry } })
    } catch {
      // The exact snapshot is still usable in memory.
    }
  }
  return entry
}

function trimPersistedEntries(store: PersistedMarketplaceCacheStore): void {
  const keys = Object.keys(store.entries)
  if (keys.length <= 4) return
  const sorted = keys
    .map(key => ({ key, fetchedAt: store.entries[key]?.fetchedAt ?? 0 }))
    .sort((left, right) => right.fetchedAt - left.fetchedAt)
  for (const stale of sorted.slice(4)) {
    delete store.entries[stale.key]
  }
}

function snapshotPersistSignature(next: PluginMarketplaceCacheSnapshot): string {
  const catalog = encodeMarketplaceCatalog(next.marketplaceItems, slimMarketplaceItem)
  return [
    next.cacheKey,
    next.deviceId,
    next.selectedMarketplaceKey,
    next.marketplaces.map(entry => `${entry.key}:${entry.id}:${entry.path ?? ''}`).join(','),
    String(catalog.revision),
    JSON.stringify(catalog.marketplaceState),
    JSON.stringify(next.installedPlugins),
    JSON.stringify(next.localInstalledSources ?? {}),
    JSON.stringify(next.localInstalledSourceStatus ?? {}),
    String(Boolean(next.installedPluginsFetchedAt)),
    JSON.stringify(next.apps ?? []),
    JSON.stringify(next.connectorApps ?? []),
  ].join('|')
}

function persistSnapshot(persisted: PluginMarketplaceCacheSnapshot): boolean {
  if (typeof window === 'undefined') return false
  const previousRaw = window.localStorage.getItem(STORAGE_KEY)
  const store =
    splitPluginMarketplaceCacheKey(persisted.cacheKey).tokenHint === 'anon'
      ? readPersistedStore()
      : { entries: {} }
  store.entries[persisted.cacheKey] = persisted
  trimPersistedEntries(store)

  try {
    writePersistedStore(store)
  } catch (error) {
    if (!isQuotaExceededError(error)) {
      console.warn('[Wework] Failed to persist plugin marketplace cache.', error)
      return false
    }
    try {
      // Account switches can leave several otherwise valid snapshots. Under quota
      // pressure, the active account is the only one needed for the next paint.
      writePersistedStore({ entries: { [persisted.cacheKey]: persisted } }, true)
      console.warn(
        '[Wework] Plugin marketplace cache exceeded storage quota; kept the active account only.'
      )
    } catch {
      try {
        // The directory is already compressed independently of installation state.
        // Release only this key when WebKit counts the replaced value against quota.
        window.localStorage.removeItem(STORAGE_KEY)
        writePersistedStore({ entries: { [persisted.cacheKey]: persisted } }, true)
      } catch (retryError) {
        if (previousRaw) {
          try {
            window.localStorage.setItem(STORAGE_KEY, previousRaw)
          } catch {
            // The full-fidelity snapshot remains in memory for this WebView.
          }
        }
        console.warn('[Wework] Failed to persist plugin marketplace cache.', retryError)
        return false
      }
    }
  }
  return true
}

function clearPersistTimer(): void {
  if (persistTimeoutId === null) return
  window.clearTimeout(persistTimeoutId)
  persistTimeoutId = null
}

function persistIfChanged(next: PluginMarketplaceCacheSnapshot): void {
  const persisted = toPersistedSnapshot(next, false)
  const signature = snapshotPersistSignature(persisted)
  if (signature === lastPersistedSignature) return
  if (persistSnapshot(persisted)) lastPersistedSignature = signature
}

function schedulePersistSnapshot(next: PluginMarketplaceCacheSnapshot): void {
  pendingPersist = next
  if (typeof window === 'undefined') {
    persistIfChanged(next)
    pendingPersist = null
    return
  }
  bindPersistFlush()
  clearPersistTimer()
  persistTimeoutId = window.setTimeout(() => {
    persistTimeoutId = null
    if (!pendingPersist) return
    persistIfChanged(pendingPersist)
    pendingPersist = null
  }, PERSIST_DEBOUNCE_MS)
}

function bindPersistFlush(): void {
  if (persistFlushBound || typeof window === 'undefined') return
  persistFlushBound = true
  window.addEventListener('pagehide', flushPluginMarketplaceCachePersist)
  window.addEventListener('beforeunload', flushPluginMarketplaceCachePersist)
}

export function flushPluginMarketplaceCachePersist(): void {
  clearPersistTimer()
  if (!pendingPersist) return
  persistIfChanged(pendingPersist)
  pendingPersist = null
}

/**
 * Resolve a warm marketplace snapshot by exact cache key only. Do not reuse an
 * authenticated in-memory/disk entry under `anon` — token clear / account switch
 * must miss so callers clear prior-account catalog and installs.
 */
export function getPluginMarketplaceCache(cacheKey: string): PluginMarketplaceCacheSnapshot | null {
  if (snapshot?.cacheKey === cacheKey) return snapshot

  const exact = readPersistedSnapshot(cacheKey)
  if (exact) {
    adoptSnapshot(exact)
    return snapshot
  }

  return null
}

/** Read-only diagnostics omit account keys, tokens and MCP configuration. */
export function getPluginInventoryDiagnostics() {
  return {
    deviceId: snapshot?.deviceId ?? null,
    mutationRevision: snapshot?.mutationRevision ?? 0,
    localInstalledSources: snapshot?.localInstalledSources ?? {},
    localInstalledSourceStatus: snapshot?.localInstalledSourceStatus ?? {},
    installedPlugins: (snapshot?.installedPlugins ?? []).map(plugin => ({
      inventoryId: inventoryIdentity(plugin),
      pluginKey: plugin.spec.source.pluginKey,
      enabled: plugin.spec.enabled,
      componentStates: plugin.spec.componentStates ?? {},
      installState: plugin.spec.installState,
    })),
  }
}

export function setPluginMarketplaceCache(
  next: PluginMarketplaceCacheSnapshot,
  options?: { persistImmediately?: boolean; mutation?: boolean; remoteCatalog?: boolean }
): void {
  if (options?.mutation) advancePluginInventoryMutationVersion()
  // Catalog refreshes do not own app authorization. Preserve that source only
  // within the same account and device; explicit empty arrays clear it.
  const previous = getPluginMarketplaceCache(next.cacheKey)
  const sameDevice = previous?.deviceId === next.deviceId
  if (sameDevice && previous && !options?.mutation) {
    const pluginService = getPluginService()
    const installedPlugins = pluginService.reconcileRemoteInstallations(
      previous.installedPlugins,
      next.installedPlugins
    )
    if (installedPlugins !== next.installedPlugins) {
      next = {
        ...next,
        installedPlugins,
        marketplaceItems: pluginService.applyInstalledPluginsToMarketplaceItems(
          next.marketplaceItems,
          installedPlugins
        ),
      }
    }
  }
  // Local/catalog readers never own the remote slice. Overlay current membership
  // on the retained metadata so late reads cannot undo remote refreshes or installs.
  if (sameDevice && previous?.openAiCatalogFetchedAt != null && !options?.remoteCatalog) {
    const pluginService = getPluginService()
    next = {
      ...next,
      marketplaceItems: [
        ...next.marketplaceItems.filter(
          item => !pluginService.isOfficialRemoteMarketplaceItem(item)
        ),
        ...pluginService.applyInstalledPluginsToMarketplaceItems(
          previous.marketplaceItems.filter(item =>
            pluginService.isOfficialRemoteMarketplaceItem(item)
          ),
          next.installedPlugins
        ),
      ],
    }
  }
  next = {
    ...next,
    localInstalledSources:
      next.localInstalledSources ??
      (sameDevice && previous?.localInstalledSources
        ? indexLocalPluginSources(
            next.installedPlugins,
            localPluginSourceItems(previous),
            next.deviceId
          )
        : undefined),
    localInstalledSourceStatus:
      next.localInstalledSourceStatus ??
      (sameDevice ? previous?.localInstalledSourceStatus : undefined),
    mutationRevision: (previous?.mutationRevision ?? 0) + (options?.mutation ? 1 : 0),
    apps: next.apps ?? (sameDevice ? previous?.apps : undefined) ?? [],
    connectorApps: next.connectorApps ?? (sameDevice ? previous?.connectorApps : undefined) ?? [],
    appsFetchedAt: next.appsFetchedAt ?? (sameDevice ? previous?.appsFetchedAt : undefined),
    installedPluginsFetchedAt:
      next.installedPluginsFetchedAt ??
      (sameDevice ? previous?.installedPluginsFetchedAt : undefined),
    openAiCatalogFetchedAt: options?.remoteCatalog
      ? next.openAiCatalogFetchedAt
      : sameDevice
        ? previous?.openAiCatalogFetchedAt
        : undefined,
    connectorAppsFetchedAt:
      next.connectorAppsFetchedAt ?? (sameDevice ? previous?.connectorAppsFetchedAt : undefined),
  }
  if (next.localInstalledSources) {
    const present = new Set(next.installedPlugins.map(inventoryIdentity))
    next.localInstalledSources = Object.fromEntries(
      Object.entries(next.localInstalledSources).map(([source, ids]) => [
        source,
        Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && present.has(id)) : [],
      ])
    )
  }
  adoptSnapshot({ ...next, logosStripped: false })
  if (options?.persistImmediately) {
    clearPersistTimer()
    pendingPersist = null
    persistIfChanged(next)
  } else {
    schedulePersistSnapshot(next)
  }
  for (const listener of listeners) listener(snapshot)
}

export function projectOpenAiRemoteCatalog(
  cacheKey: string,
  deviceId: string,
  catalog: RemotePluginCatalogSnapshot | undefined
): void {
  const previous = getPluginMarketplaceCache(cacheKey)
  const current =
    previous && (!previous.deviceId || previous.deviceId === deviceId) ? previous : null
  if (!catalog && current?.openAiCatalogFetchedAt == null) return
  const installedPlugins = current?.installedPlugins ?? []
  const pluginService = getPluginService()
  setPluginMarketplaceCache(
    {
      ...current,
      cacheKey,
      deviceId,
      marketplaceItems: [
        ...(current?.marketplaceItems ?? []).filter(
          item => !pluginService.isOfficialRemoteMarketplaceItem(item)
        ),
        ...pluginService.applyInstalledPluginsToMarketplaceItems(
          catalog?.items ?? [],
          installedPlugins
        ),
      ],
      installedPlugins,
      marketplaces: current?.marketplaces ?? [],
      selectedMarketplaceKey: current?.selectedMarketplaceKey ?? '',
      fetchedAt: current?.fetchedAt ?? Date.now(),
      openAiCatalogFetchedAt: catalog?.fetchedAt,
    },
    { remoteCatalog: true }
  )
}

export function detachOpenAiRemoteCatalog(cacheKey: string): boolean {
  if (snapshot?.cacheKey !== cacheKey || snapshot.openAiCatalogFetchedAt == null) return false
  projectOpenAiRemoteCatalog(cacheKey, snapshot.deviceId, undefined)
  return true
}

export function invalidateOpenAiRemoteCatalogAccount(): void {
  advancePluginMarketplaceAccountEpoch()
  getPluginService().clearRemoteCatalog()
  if (snapshot && detachOpenAiRemoteCatalog(snapshot.cacheKey)) return
  for (const listener of listeners) listener(snapshot)
}

registerRemoteCatalogAccountInvalidator(invalidateOpenAiRemoteCatalogAccount)

export interface PluginInventoryUninstallIdentity {
  installedIds: Array<string | number | null | undefined>
  marketplaceItemIds: Array<string | number | null | undefined>
  pluginKeys: Array<string | null | undefined>
  marketplaceId?: string | null
}

function normalizedMarketplaceIdentity(value: string | null | undefined): string {
  return (value ?? '').trim()
}

function normalizedInventoryIdentities(
  values: Array<string | number | null | undefined>
): Set<string> {
  return new Set(
    values
      .map(value =>
        String(value ?? '')
          .trim()
          .toLowerCase()
      )
      .filter(Boolean)
  )
}

function intersects(left: Set<string>, right: Set<string>): boolean {
  for (const value of left) {
    if (right.has(value)) return true
  }
  return false
}

/** Commit one uninstall to the canonical renderer inventory before background revalidation. */
export function removePluginMarketplaceInstallation(
  cacheKey: string,
  identity: PluginInventoryUninstallIdentity
): PluginMarketplaceCacheSnapshot | null {
  const current = getPluginMarketplaceCache(cacheKey)
  if (!current) return null

  const installedIds = normalizedInventoryIdentities(identity.installedIds)
  const marketplaceItemIds = normalizedInventoryIdentities(identity.marketplaceItemIds)
  const pluginKeys = normalizedInventoryIdentities(identity.pluginKeys)
  const marketplaceId = normalizedMarketplaceIdentity(identity.marketplaceId)
  const installedPlugins = current.installedPlugins.filter(item => {
    const labels = item.metadata.labels
    const labelId =
      labels && typeof labels === 'object' ? (labels as Record<string, unknown>).id : null
    const payload = item.spec.sourcePayload
    const itemInstalledIds = normalizedInventoryIdentities([
      labelId as string | number | null,
      payload?.cloudInstalledPluginId as string | number | null,
    ])
    const itemCatalogIds = normalizedInventoryIdentities([
      item.spec.pluginId,
      payload?.cloudPluginId as string | number | null,
      payload?.remotePluginId as string | number | null,
    ])
    const itemKeys = normalizedInventoryIdentities([
      item.spec.source.pluginKey,
      typeof item.metadata.name === 'string' ? item.metadata.name : null,
      item.spec.displayName,
    ])
    const itemMarketplaceId = normalizedMarketplaceIdentity(
      item.spec.source.marketplace ||
        (typeof item.spec.sourcePayload?.marketplaceName === 'string'
          ? item.spec.sourcePayload.marketplaceName
          : null) ||
        item.spec.source.providerKey ||
        (typeof item.metadata.namespace === 'string' ? item.metadata.namespace : null)
    )
    const keyMatches =
      itemCatalogIds.size === 0 &&
      intersects(itemKeys, pluginKeys) &&
      (!marketplaceId || itemMarketplaceId === marketplaceId)
    return (
      !intersects(itemInstalledIds, installedIds) &&
      !intersects(itemCatalogIds, marketplaceItemIds) &&
      !keyMatches
    )
  })
  const marketplaceItems = current.marketplaceItems.map(item => {
    const itemInstalledIds = normalizedInventoryIdentities([item.installedPluginId])
    const itemCatalogIds = normalizedInventoryIdentities([item.id, item.remotePluginId])
    if (
      !intersects(itemInstalledIds, installedIds) &&
      !intersects(itemCatalogIds, marketplaceItemIds)
    ) {
      return item
    }
    return {
      ...item,
      installed: false,
      installedLocally: false,
      installedPluginId: null,
      installedVersion: null,
      enabled: false,
      updateAvailable: false,
      currentDeviceInstallation: null,
    }
  })
  const next = {
    ...current,
    installedPlugins,
    marketplaceItems,
    fetchedAt: Date.now(),
  }
  setPluginMarketplaceCache(next, { persistImmediately: true, mutation: true })
  return next
}

export function clearPluginMarketplaceCache(): void {
  advancePluginMarketplaceAccountEpoch()
  advancePluginInventoryMutationVersion()
  getPluginService().clearRemoteCatalog()
  clearPersistTimer()
  pendingPersist = null
  lastPersistedSignature = ''
  resetMarketplaceCatalogEncoding()
  adoptSnapshot(null)
  forgotLegacyCache = false
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(STORAGE_KEY)
      for (const key of LEGACY_STORAGE_KEYS) window.localStorage.removeItem(key)
    } catch {
      // Ignore storage failures during logout / reset.
    }
  }
  for (const listener of listeners) listener(null)
}

/** All views subscribe to the same domain inventory, including empty snapshots. */
export function subscribePluginMarketplaceCache(listener: MarketplaceCacheListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Observe confirmed writes without invalidating remote views on ordinary catalog reads. */
export function subscribePluginInventoryMutations(cacheKey: string, invalidate: () => void) {
  let revision = snapshot?.cacheKey === cacheKey ? (snapshot.mutationRevision ?? 0) : 0
  return subscribePluginMarketplaceCache(next => {
    if (next?.cacheKey !== cacheKey) {
      revision = 0
      return
    }
    const current = next.mutationRevision ?? 0
    const changed = current > revision
    revision = current
    if (changed) invalidate()
  })
}

/** Test helper: drop memory without clearing durable storage. */
export function resetPluginMarketplaceCacheMemory(): void {
  advancePluginInventoryMutationVersion()
  flushPluginMarketplaceCachePersist()
  adoptSnapshot(null)
}

function pluginComponentsSignature(components: PluginMarketplaceItem['components']): string {
  return JSON.stringify(persistableComponents(components))
}

export function marketplaceItemsSignature(items: PluginMarketplaceItem[]): string {
  return items
    .map(item =>
      [
        item.id,
        item.name ?? '',
        item.displayName ?? '',
        item.version ?? '',
        item.installed ? '1' : '0',
        item.installedLocally ? '1' : '0',
        item.installedVersion ?? '',
        item.installedPluginId ?? '',
        item.accountInstalled,
        item.updateAvailable ? '1' : '0',
        item.enabled ? '1' : '0',
        item.grantUserCount ?? 0,
        item.grantNamespaceCount ?? 0,
        item.accessRole ?? '',
        item.allowCopy ? '1' : '0',
        item.latestReleaseId ?? '',
        item.interface?.logo ?? '',
        item.interface?.displayName ?? '',
        item.currentDeviceInstallation?.state ?? '',
        item.currentDeviceInstallation?.errorMessage ?? '',
        item.currentDeviceInstallation?.actualReleaseId ?? '',
        // Codex remote lock state — must invalidate SWR equality when admin/plan
        // availability changes after a durable peek painted the unlocked card.
        typeof item.manifest?.availability === 'string' ? item.manifest.availability : '',
        typeof item.manifest?.disabledReason === 'string' ? item.manifest.disabledReason : '',
        typeof item.manifest?.installPolicy === 'string' ? item.manifest.installPolicy : '',
        item.localPersonalSource?.marketplacePath ?? '',
        item.sharedVersion ?? '',
        item.localPersonalSource?.pluginName ?? '',
        pluginComponentsSignature(item.components),
      ].join(':')
    )
    .join('|')
}

export function installedPluginsSignature(items: InstalledPluginItem[]): string {
  return items
    .map(item =>
      [
        item.id,
        item.name,
        item.version ?? '',
        item.enabled ? '1' : '0',
        item.updateAvailable ? '1' : '0',
        item.origin,
        item.sourceLabel,
        item.distribution,
        item.raw.spec.installState,
        item.raw.spec.updatePolicy,
        JSON.stringify(item.raw.spec.interface),
        JSON.stringify(item.raw.spec.componentStates),
        item.raw.spec.sourcePayload?.localPresent,
        item.raw.spec.sourcePayload?.cloudPluginId,
        JSON.stringify(item.raw.status.devices),
        pluginComponentsSignature(item.raw.spec.components),
      ].join(':')
    )
    .join('|')
}

export function sameMarketplaceItems(
  left: PluginMarketplaceItem[],
  right: PluginMarketplaceItem[]
): boolean {
  return left === right || marketplaceItemsSignature(left) === marketplaceItemsSignature(right)
}

export function sameInstalledPlugins(
  left: InstalledPluginItem[],
  right: InstalledPluginItem[]
): boolean {
  return left === right || installedPluginsSignature(left) === installedPluginsSignature(right)
}
