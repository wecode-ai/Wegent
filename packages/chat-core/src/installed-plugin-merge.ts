import type { InstalledPlugin } from './installed-plugin-types'
import { isPersonalMarketplaceId } from './personal-plugin-identity'
import {
  isOpenAiOfficialMarketplaceId,
  isInternalDeviceMarketplaceId,
} from './plugin-marketplace-identity'
import { isWegentCloudMarketplaceId as isWegentCloudMarketplace } from './plugin-marketplace-identity'

export function localPluginId(item: InstalledPlugin): string | null {
  const payload = item.spec.sourcePayload
  const value =
    payload && typeof payload === 'object' ? (payload as Record<string, unknown>).localId : null
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  const labels = item.metadata.labels
  const labelId =
    labels && typeof labels === 'object' ? (labels as Record<string, unknown>).id : null
  return typeof labelId === 'string' || typeof labelId === 'number' ? String(labelId) : null
}

function pluginKey(item: InstalledPlugin): string {
  return String(item.spec.source.pluginKey || item.metadata.name || '')
    .trim()
    .toLowerCase()
}

function marketplaceKey(item: InstalledPlugin): string {
  const payload =
    item.spec.sourcePayload && typeof item.spec.sourcePayload === 'object'
      ? item.spec.sourcePayload
      : {}
  const candidates = [
    item.spec.source.marketplace,
    item.spec.source.providerKey,
    payload.marketplaceName,
    item.metadata.namespace,
  ]
  const marketplace = candidates.find(value => typeof value === 'string' && value.trim())
  if (typeof marketplace !== 'string') return ''
  const normalized = marketplace.trim().toLowerCase()
  return isWegentCloudMarketplace(normalized) ? 'wegent' : normalized
}

export function pluginIdentity(item: InstalledPlugin): string {
  const plugin = pluginKey(item)
  const marketplace = marketplaceKey(item)
  return plugin && marketplace ? `${plugin}@${marketplace}` : ''
}

/** Device ZIP dirs look like `267250-wegent-wegent-sites-0.1.6`. */
export function storeDirMatchesPluginKey(dirName: string, pluginKeyValue: string): boolean {
  const haystack = dirName.trim().toLowerCase()
  const needle = pluginKeyValue.trim().toLowerCase()
  if (!haystack || !needle || haystack === needle) return false
  return haystack.includes(`-${needle}-`) || haystack.endsWith(`-${needle}`)
}

export function linkedCloudPluginId(item: InstalledPlugin): number | null {
  const value = item.spec.sourcePayload?.cloudPluginId
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function linkedCloudInstalledPluginId(item: InstalledPlugin): string | number | null {
  const value = item.spec.sourcePayload?.cloudInstalledPluginId
  return typeof value === 'string' || typeof value === 'number' ? value : null
}

function childMap<K, V, T>(parent: Map<K, Map<V, T>>, key: K): Map<V, T> {
  const existing = parent.get(key)
  if (existing) return existing
  const child = new Map<V, T>()
  parent.set(key, child)
  return child
}

type StoreMatch = { first: number }
type CloudBindings = Map<number | null, Map<string | null, StoreMatch>>

function storeAddresses(item: InstalledPlugin, side: 'local' | 'store') {
  const addresses: [market: string | null, key: string][] = []
  const market = marketplaceKey(item)
  const name = market && pluginKey(item)
  if (name) addresses.push([market, 'name:' + name])
  const id = localPluginId(item)
  if (id) {
    // IDs can match when either marketplace is missing. A store without a
    // marketplace reads the all-markets (null) entry for this ID.
    const scopes = side === 'local' ? [market, null] : market ? [market, ''] : [null]
    for (const scope of scopes) addresses.push([scope, 'id:' + id])
  }
  return addresses
}

// Index each local constraint once. A store package probes a bounded set of
// exact and unbound keys, even when many installations share the same name.
function indexStorePackages(localItems: InstalledPlugin[], storePackages: InstalledPlugin[]) {
  const markets = new Map<string | null, Map<string, CloudBindings>>()
  function add(item: InstalledPlugin) {
    const plugin = linkedCloudPluginId(item)
    const install = linkedCloudInstalledPluginId(item)
    const binding = install === null ? null : String(install)
    return storeAddresses(item, 'local').map(([market, key]) => {
      const entries = childMap(markets, market)
      const installs = childMap(childMap(entries, key), plugin)
      const match = installs.get(binding) ?? { first: Infinity }
      installs.set(binding, match)
      return match
    })
  }

  const matches = localItems.map(add)
  const extra = storePackages.filter((store, position) => {
    const addresses = storeAddresses(store, 'store')
    if (!addresses.length) return false
    const cloudId = linkedCloudPluginId(store)
    const installId = String(linkedCloudInstalledPluginId(store))
    let matched = false
    for (const [market, key] of addresses) {
      const plugins = markets.get(market)?.get(key)
      if (!plugins) continue
      for (const id of cloudId === null ? [null] : [cloudId, null]) {
        const installs = plugins.get(id)
        if (!installs) continue
        for (const binding of [installId, null]) {
          const found = installs.get(binding)
          if (!found) continue
          found.first = Math.min(found.first, position)
          matched = true
        }
      }
    }
    if (!matched) add(store)
    return !matched
  })
  return { matches, extra }
}

export function isIndependentPublishedSource(item: InstalledPlugin): boolean {
  return (
    (item.spec.origin === 'created' || item.spec.source.type === 'local') &&
    !isWegentManagedStorePlugin(item) &&
    linkedCloudPluginId(item) !== null &&
    Object.prototype.hasOwnProperty.call(item.spec.sourcePayload, 'cloudReleaseId')
  )
}

/** Fold unpacked Wegent store dirs into Codex membership without duplicating ids. */
export function mergeLocalInstalledWithStorePackages(
  localItems: InstalledPlugin[],
  storePackages: InstalledPlugin[]
): InstalledPlugin[] {
  if (storePackages.length === 0) return localItems
  const { matches, extra } = indexStorePackages(localItems, storePackages)
  const enriched = localItems.map<InstalledPlugin>((item, i) => {
    // Cloud links bind an author's independent source, not a materialized package.
    if (isIndependentPublishedSource(item)) return item
    const store = storePackages[Math.min(...matches[i].map(match => match.first))]
    if (!store?.spec.sourcePayload?.managedByWegent) return item
    return {
      ...item,
      status:
        item.status.state === 'recovery_required' || store.status.state === 'recovery_required'
          ? { ...item.status, state: store.status.state }
          : item.status,
      spec: {
        ...item.spec,
        source: { ...item.spec.source, type: 'marketplace' },
        origin: 'market',
        sourcePayload: {
          ...(item.spec.sourcePayload ?? {}),
          // Store ownership must not replace Codex marketplace routing metadata.
          managedByWegent: true,
          cloudPluginId: store.spec.sourcePayload.cloudPluginId ?? null,
          cloudInstalledPluginId: store.spec.sourcePayload.cloudInstalledPluginId ?? null,
          ...(store.spec.sourcePayload.runtimeRecoveryError !== undefined ||
          item.spec.sourcePayload?.runtimeRecoveryError !== undefined
            ? {
                runtimeRecoveryError: store.spec.sourcePayload.runtimeRecoveryError ?? null,
              }
            : {}),
        },
      },
    }
  })
  return [...enriched, ...extra]
}

export function mergeInstalledPlugins(
  cloudItems: InstalledPlugin[],
  localItems: InstalledPlugin[],
  currentDeviceId = '',
  cloudMembershipAuthoritative = false
): InstalledPlugin[] {
  const merged = new Map<string, InstalledPlugin>()
  const cloudPluginIdentities = new Set<string>()
  const cloudInstallsByPluginId = new Map(
    cloudItems.flatMap(item => {
      const installedPluginId = localPluginId(item)
      return typeof item.spec.pluginId === 'number' && installedPluginId !== null
        ? [[String(item.spec.pluginId), installedPluginId] as const]
        : []
    })
  )
  const locallyPublishedPluginIds = new Set(
    localItems
      .filter(item => item.spec.origin === 'created' || item.spec.source.type === 'local')
      .map(linkedCloudPluginId)
      .filter((pluginId): pluginId is number => pluginId !== null)
      .map(String)
  )
  const matchedLocalKeys = new Set<string>()
  const matches = indexPluginMatches(cloudItems, localItems)

  for (const [i, item] of cloudItems.entries()) {
    if (item.spec.pluginId && item.spec.releaseId) {
      const currentDeviceInstallation = item.status.devices?.find(
        device => device.deviceId === currentDeviceId
      )
      const identity = pluginIdentity(item)
      const localMatch = matches.preferred(i)
      const hasMaterializedRelease = Boolean(currentDeviceInstallation?.actualReleaseId)
      if (
        currentDeviceId &&
        item.spec.installState !== 'installed' &&
        item.spec.installState !== 'update_available' &&
        !hasMaterializedRelease &&
        !localMatch
      ) {
        continue
      }
      if (locallyPublishedPluginIds.has(String(item.spec.pluginId))) {
        continue
      }
      const actualReleaseId = currentDeviceInstallation?.actualReleaseId
      const localMaterialization =
        actualReleaseId && actualReleaseId !== item.spec.releaseId ? localMatch : undefined
      const localPresentPayload = localMatch ? cloudRowLocalPresencePayload(item, localMatch) : {}
      const mergedItem = localMaterialization
        ? {
            ...item,
            spec: {
              ...item.spec,
              releaseId: actualReleaseId,
              version: localMaterialization.spec.version ?? null,
              manifest: localMaterialization.spec.manifest,
              components: localMaterialization.spec.components,
              interface: localMaterialization.spec.interface,
              packageRef: localMaterialization.spec.packageRef,
              sourcePayload: {
                ...(item.spec.sourcePayload ?? {}),
                ...localPresentPayload,
                releaseId: actualReleaseId,
              },
            },
          }
        : localMatch
          ? {
              ...item,
              spec: {
                ...item.spec,
                sourcePayload: {
                  ...(item.spec.sourcePayload ?? {}),
                  ...localPresentPayload,
                },
              },
            }
          : item
      merged.set(`market:${item.spec.pluginId}:${mergedItem.spec.releaseId}`, mergedItem)
      if (identity) cloudPluginIdentities.add(identity)
      matches.accept(i)
    }
  }

  for (const [i, item] of localItems.entries()) {
    if (matches.accepted(i)) markMatchedLocalKeys(matchedLocalKeys, item)
  }

  for (const [i, item] of localItems.entries()) {
    if (item.spec.origin === 'created' || item.spec.source.type === 'local') {
      const cloudPluginId = linkedCloudPluginId(item)
      const cloudInstalledPluginId =
        cloudPluginId === null ? null : cloudInstallsByPluginId.get(String(cloudPluginId))
      const mergedItem =
        cloudInstalledPluginId === null || cloudInstalledPluginId === undefined
          ? item
          : {
              ...item,
              spec: {
                ...item.spec,
                sourcePayload: {
                  ...(item.spec.sourcePayload ?? {}),
                  cloudInstalledPluginId,
                },
              },
            }
      const id = localPluginId(mergedItem)
      const identity = pluginIdentity(mergedItem)
      // Prefer stable local ids; fall back to plugin@marketplace so installs without
      // labels.id (common for local Codex marketplace plugins) are not dropped.
      if (id) merged.set(`created:${id}`, mergedItem)
      else if (identity) merged.set(`created:${identity}`, mergedItem)
      continue
    }

    // Only an authoritative account read establishes that an unmatched
    // managed package is awaiting cleanup after an uninstall.
    if (matches.hasCloud(i) || (cloudMembershipAuthoritative && isWegentManagedStorePlugin(item)))
      continue
    const identity = pluginIdentity(item)
    if (identity && (cloudPluginIdentities.has(identity) || matchedLocalKeys.has(identity))) {
      continue
    }
    const id = localPluginId(item)
    if (id && matchedLocalKeys.has(`id:${id}`)) continue
    const localName = String(item.metadata.name || '').trim()
    if (localName && matchedLocalKeys.has(`id:${localName}`)) continue
    if (id) merged.set(`runtime:${id}`, item)
    else if (identity) merged.set(`runtime:${identity}`, item)
  }

  return Array.from(merged.values())
}

export function installedPluginSourceLabel(
  item: InstalledPlugin,
  translate: (key: string) => string
): string {
  if (item.spec.origin === 'created' || item.spec.source.type === 'local') {
    const status = item.spec.sourcePayload?.submissionStatus
    if (status === 'approved') {
      return translate('workbench.plugins_created_source_approved')
    }
    if (status === 'rejected') {
      return translate('workbench.plugins_created_source_rejected')
    }
    if (item.spec.sourcePayload?.submissionId || status === 'pending') {
      return translate('workbench.plugins_created_source_pending')
    }
    return translate('workbench.plugins_created_by_me')
  }

  const marketplace = marketplaceKey(item)
  if (isPersonalMarketplaceId(marketplace)) {
    return translate('workbench.plugins_source_personal_share')
  }
  if (isOpenAiOfficialMarketplaceId(marketplace)) {
    return translate('workbench.plugins_source_openai_official')
  }
  if (isInternalDeviceMarketplaceId(marketplace)) {
    if (item.spec.sourceProvider === 'codex') {
      return translate('workbench.plugins_source_codex_mirror')
    }
    if (item.spec.sourceProvider === 'user') {
      return translate('workbench.plugins_source_community')
    }
    return translate('workbench.plugins_source_wegent_official')
  }
  if (item.spec.sourceLabel) return item.spec.sourceLabel
  if (item.spec.sourceProvider === 'user') {
    return translate('workbench.plugins_source_community')
  }
  return translate('workbench.plugins_source_wegent_official')
}

export function isCloudManagedInstalledPlugin(item: InstalledPlugin): boolean {
  return typeof item.spec.pluginId === 'number'
}

/** Package materialized from the account capability manifest into Wegent's managed store. */
export function isWegentManagedStorePlugin(item: InstalledPlugin): boolean {
  return item.spec.sourcePayload?.managedByWegent === true
}

function payloadString(payload: Record<string, unknown> | null | undefined, key: string): string {
  const value = payload?.[key]
  return typeof value === 'string' ? value.trim() : ''
}

/** Codex already materialized this package on disk, even if the cloud row is pending. */
export function hasLocalCodexMaterialization(item: InstalledPlugin): boolean {
  if (item.spec.sourcePayload?.materialization === 'author_source') {
    const source = item.spec.sourcePayload.authorSource
    return Boolean(
      source && typeof source === 'object' && 'installed' in source && source.installed
    )
  }
  if (typeof item.spec.pluginId !== 'number') return true
  return item.spec.sourcePayload?.localPresent === true
}

export function localMaterializedVersion(item: InstalledPlugin): string {
  return payloadString(item.spec.sourcePayload, 'localVersion')
}

function cloudRowLocalPresencePayload(
  cloudItem: InstalledPlugin,
  localMatch: InstalledPlugin
): Record<string, unknown> {
  const localVersion = localMatch.spec.version?.trim()
  const cloudKindId = localPluginId(cloudItem)
  return {
    localPresent: true,
    runtimeRecoveryError: localMatch.spec.sourcePayload?.runtimeRecoveryError ?? null,
    ...(cloudKindId ? { cloudInstalledPluginId: cloudKindId } : {}),
    ...(localVersion ? { localVersion } : {}),
  }
}

function markMatchedLocalKeys(matchedLocalKeys: Set<string>, local: InstalledPlugin): void {
  const localIdentity = pluginIdentity(local)
  if (localIdentity) matchedLocalKeys.add(localIdentity)
  const localId = localPluginId(local)
  if (localId) matchedLocalKeys.add(`id:${localId}`)
  const localName = String(local.metadata.name || '').trim()
  if (localName) matchedLocalKeys.add(`id:${localName}`)
}

type Materialization = { item: InstalledPlugin; priority: number }
type MatchGroup = { hasLocal?: boolean; preferred?: Materialization; accepted?: boolean }

function indexCloudAddresses(cloudItems: InstalledPlugin[]) {
  const numbered = new Map<string, MatchGroup>()
  const unnumbered = new Map<string, MatchGroup>()
  const prefixes = new Set<string>()
  const cloud = cloudItems.map(item => {
    const id = item.spec.pluginId
    const index = typeof id === 'number' ? numbered : unnumbered
    const addresses: string[] = []
    if (typeof id === 'number') addresses.push('id:' + id)
    const install = localPluginId(item)
    if (install !== null) addresses.push('install:' + install)
    const identity = pluginIdentity(item)
    if (identity) addresses.push('identity:' + identity)
    const key = pluginKey(item)
    if (key) {
      addresses.push('key:' + key)
      for (let end = key.indexOf('-'); end >= 0; end = key.indexOf('-', end + 1))
        prefixes.add(key.slice(0, end))
    }
    return addresses.map(address => {
      const group = index.get(address) ?? {}
      index.set(address, group)
      return group
    })
  })
  return { cloud, numbered, unnumbered, prefixes }
}

/**
 * Index local and cloud plugin membership in both directions. Each lookup takes the
 * position in its corresponding input list. Membership includes sources that
 * are not materialized. Selection and acceptance only concern installed copies.
 * Duplicate names share a group without enumerating cloud × local pairs.
 */
export function indexPluginMatches(cloudItems: InstalledPlugin[], localItems: InstalledPlugin[]) {
  const index = indexCloudAddresses(cloudItems)
  const local = localItems.map((item, i) => {
    const groups = localMatchGroups(item, index)
    for (const group of groups) group.hasLocal = true
    if (groups.length && hasLocalCodexMaterialization(item)) {
      const id = (localPluginId(item) || String(item.metadata.name || '')).trim()
      // Prefer a store directory, then the first item in input order.
      const priority = /^\d+-wegent-/.test(id) ? i : localItems.length + i
      for (const group of groups) {
        if (!group.preferred || priority < group.preferred.priority)
          group.preferred = { item, priority }
      }
    }
    return groups
  })
  return {
    preferred(i: number) {
      let best: Materialization | undefined
      for (const { preferred } of index.cloud[i])
        if (preferred && (!best || preferred.priority < best.priority)) best = preferred
      return best?.item
    },
    accept(i: number) {
      for (const group of index.cloud[i]) group.accepted = true
    },
    accepted: (i: number) =>
      local[i].some(group => group.accepted) && hasLocalCodexMaterialization(localItems[i]),
    hasLocal: (i: number) => index.cloud[i].some(group => group.hasLocal),
    hasCloud: (i: number) => local[i].length > 0,
  }
}

function localMatchGroups(
  item: InstalledPlugin,
  { numbered, unnumbered, prefixes }: ReturnType<typeof indexCloudAddresses>
) {
  const groups: MatchGroup[] = []
  if (!numbered.size && !unnumbered.size) return groups
  const link = linkedCloudPluginId(item)
  const add = (group?: MatchGroup) => {
    if (group) groups.push(group)
  }
  // A plugin link is conclusive only for cloud rows with a numeric ID.
  if (link !== null) {
    add(numbered.get('id:' + link))
    if (!unnumbered.size) return groups
  }
  const lookup = (address: string) => {
    if (link === null) add(numbered.get(address))
    add(unnumbered.get(address))
  }
  const install = linkedCloudInstalledPluginId(item)
  if (install !== null) {
    lookup('install:' + install)
    return groups
  }
  lookup('identity:' + pluginIdentity(item))
  if (isInternalDeviceMarketplaceId(marketplaceKey(item))) lookup('key:' + pluginKey(item))
  const id = (localPluginId(item) || '').trim()
  const name = String(item.metadata.name || '').trim()
  if (link === null) {
    for (let end = id.indexOf('-'); end >= 0; end = id.indexOf('-', end + 1))
      add(numbered.get('id:' + id.slice(0, end)))
  }
  // A directory can contain a hyphenated key anywhere between dashes or at
  // the end. Stop extending a candidate as soon as no cloud key continues it.
  for (const raw of id === name ? [id] : [id, name]) {
    const parts = raw.toLowerCase().split('-')
    for (let i = 1; i < parts.length; i++) {
      let key = parts[i]
      for (let j = i + 1; ; j++) {
        lookup('key:' + key)
        if (j === parts.length || !prefixes.has(key)) break
        key += '-' + parts[j]
      }
    }
  }
  return groups
}

/**
 * Progressive paints may reuse a device-local Codex peek beside an account-scoped
 * marketplace cache. Same-device installs are authoritative for materialized packages;
 * a peek from another device must not widen the current account strip. Account-only
 * records in a mixed cache are never evidence of a local package.
 */
export function resolveProgressiveLocalInstalledRaw<T extends InstalledPlugin>(options: {
  hasCachedSnapshot: boolean
  cachedInstalledRaw: T[]
  localInstalledRaw?: T[] | null
  localStateIsPeek: boolean
  cachedDeviceId?: string | null
  localDeviceId?: string | null
}): T[] {
  const cachedLocal = options.hasCachedSnapshot
    ? options.cachedInstalledRaw.filter(hasLocalCodexMaterialization)
    : []
  if (options.hasCachedSnapshot && options.localStateIsPeek) {
    const cachedDeviceId = options.cachedDeviceId?.trim() || ''
    const localDeviceId = options.localDeviceId?.trim() || ''
    if (localDeviceId && (!cachedDeviceId || cachedDeviceId === localDeviceId)) {
      return options.localInstalledRaw ?? cachedLocal
    }
    return cachedLocal
  }
  if (options.localInstalledRaw != null) {
    return options.localInstalledRaw
  }
  return cachedLocal
}
