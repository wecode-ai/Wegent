import { linkedCloudPluginId, pluginIdentity } from '@/components/plugins/installedPluginMerge'
import {
  marketplaceItemMarketplaceId,
  normalizedMarketplaceId,
} from '@/components/plugins/pluginDistribution'
import { isLocalMarketplaceItem } from '@/components/plugins/marketplaceCatalogMerge'
import type { InstalledPlugin, PluginMarketplaceItem } from '@/types/api'
import type { receiptState } from './deviceManagement'

type Item = InstalledPlugin | PluginMarketplaceItem
type Report = { plugin: InstalledPlugin; state: ReturnType<typeof receiptState> }

function cloudId(item: Item) {
  if ('spec' in item) return item.spec.pluginId ?? linkedCloudPluginId(item)
  return typeof item.id === 'number' || /^\d+$/.test(item.id) ? Number(item.id) : null
}

function identity(item: Item) {
  if ('spec' in item) return pluginIdentity(item)
  const market =
    normalizedMarketplaceId(marketplaceItemMarketplaceId(item)) ||
    (item.latestReleaseId != null ? 'wegent' : '')
  return market ? item.name.trim().toLowerCase() + '@' + market : ''
}

// An unbound runtime entry can match a scoped market identity. Never match
// two distinct cloud releases by their display name or cross marketplace IDs.
export function pluginIndex<T>(values: T[], plugin: (value: T) => Item) {
  const ids = new Map<number, T>()
  const names = new Map<string, T | null>()
  for (const value of values) {
    const item = plugin(value)
    const id = cloudId(item)
    if (id != null) ids.set(id, value)
    const name = identity(item)
    if (name) names.set(name, names.has(name) ? null : value)
  }
  return (item: Item) => {
    const id = cloudId(item)
    if (id != null && ids.has(id)) return ids.get(id)
    const candidate = names.get(identity(item))
    if (!candidate || (id != null && cloudId(plugin(candidate)) != null)) return undefined
    return candidate
  }
}

export function devicePluginIndex(
  actual: (item: Item) => InstalledPlugin | undefined,
  expected: (item: Item) => Report | undefined
) {
  return (item: Item) => {
    const plugin = actual(item)
    const report = expected(item)
    const listing = 'spec' in item ? undefined : item
    const localOnly = Boolean(
      listing &&
      (isLocalMarketplaceItem(listing) ||
        (listing.accessRole === 'owner' &&
          listing.localPersonalSource &&
          !listing.connectionReleaseSha256 &&
          !report))
    )
    const accountInstalled = Boolean(
      report ||
      (listing &&
        !localOnly &&
        (listing.accountInstalled ??
          (Number(listing.installedPluginId) > 0 ||
            (listing.installed && !listing.installedLocally))))
    )
    return { plugin, report, localOnly, accountInstalled }
  }
}

export function resolveDeviceState(
  match: ReturnType<ReturnType<typeof devicePluginIndex>>,
  unavailable?: string
) {
  const { plugin, report, localOnly, accountInstalled } = match
  if (unavailable) return unavailable
  if (plugin?.status.state === 'recovery_required') return 'failed'
  const state = report?.state
  if (state && state !== 'unknown' && state !== 'installed' && state !== 'source') return state
  if (plugin) {
    if (
      report?.plugin.spec.desiredVersion &&
      plugin.spec.version &&
      report.plugin.spec.desiredVersion !== plugin.spec.version
    )
      return 'outdated'
    if (report && report.plugin.spec.enabled !== plugin.spec.enabled) return 'pending'
    return plugin.spec.enabled ? 'installed' : 'disabled'
  }
  if (localOnly) return 'local'
  if (state === 'installed' || state === 'source') return 'unknown'
  return accountInstalled ? 'pending' : 'absent'
}

export function needsDeviceSync(state: string) {
  return ['pending', 'outdated', 'failed', 'unknown'].includes(state)
}
