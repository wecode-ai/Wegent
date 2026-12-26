import { isElectronRuntime } from '@/lib/runtime-environment'

import { resolveRuntimeProviderExtension } from '@/providers'

import type { InstalledPlugin, PluginMarketplaceItem } from '@/types/api'

import {
  mergeDiskPersonalIntoLocalRows,
  mergeMarketplaceCatalog,
} from '@/components/plugins/marketplaceCatalogMerge'

import { marketplacePluginDistribution } from '@/components/plugins/pluginDistribution'
import { isWegentCloudMarketplaceId } from '@/features/plugins/marketplaceIdentity'

import { isCodexCatalogItem } from '@/components/plugins/workspace/marketplaceWorkspaceHelpers'
import {
  isWegentManagedStorePlugin,
  linkedCloudInstalledPluginId,
  linkedCloudPluginId,
} from '@/components/plugins/installedPluginMerge'
import type { PluginCatalogInput } from './pluginCatalogState'

function managedPluginId(plugin: InstalledPlugin) {
  if (plugin?.spec?.origin === 'created' || plugin?.spec?.source?.type !== 'marketplace') return
  // Only an absent, empty or zero legacy ID permits a fallback to the catalog.
  const primary: unknown = plugin.spec.pluginId
  if (primary != null && primary !== '' && primary !== 0 && primary !== '0')
    return positiveId(primary)
  // A numeric catalog ID is only meaningful within its own marketplace.
  const { providerKey, catalogItemId } = plugin.spec.source
  if (isWegentManagedStorePlugin(plugin)) {
    const linked = linkedCloudPluginId(plugin)
    if (linked) return positiveId(linked)
  } else if (
    plugin.spec.sourceProvider !== 'wegent' &&
    (typeof providerKey !== 'string' || !isWegentCloudMarketplaceId(providerKey))
  )
    return
  return positiveId(catalogItemId)
}

function positiveId(value: unknown) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return
  const id = Number(value)
  if (Number.isSafeInteger(id) && id > 0) return id
}

function serverInstallId(plugin: InstalledPlugin) {
  const labels = plugin?.metadata?.labels as Record<string, unknown> | undefined
  return positiveId(labels?.id)
}

function accountInstallId(plugin: InstalledPlugin) {
  // Only device copies use a linked ID. A cloud row can still carry stale local aliases.
  const rowId = isWegentManagedStorePlugin(plugin) ? undefined : serverInstallId(plugin)
  return rowId ?? positiveId(linkedCloudInstalledPluginId(plugin))
}

/** A regrant can restore catalog visibility without restoring the account install. */
export async function reconcileMissingInstallations(
  installed: InstalledPlugin[],
  response: Awaited<ReturnType<PluginCatalogInput['pluginApi']['listMarketplacePlugins']>> & {
    accountInstallations?: InstalledPlugin[] | null
  },
  readAccount: () => Promise<{ items: InstalledPlugin[] }>
) {
  const pluginIds = new Set<number>()
  // Multiple releases can share a plugin ID, and stale device links can share an install ID.
  const pendingInstalls = new Set<string>()
  for (const plugin of installed) {
    const id = managedPluginId(plugin)
    if (id == null) continue
    const installId = accountInstallId(plugin)
    if (installId === undefined) continue
    pluginIds.add(id)
    pendingInstalls.add(`${id}:${installId}`)
  }
  if (!pluginIds.size) return installed
  if (!('accountInstallations' in response)) {
    // The catalog can avoid a read, but one confirmed release cannot vouch for its aliases.
    const confirmed = new Set<string>()
    for (const item of response.items) {
      const installId = positiveId(item.installedPluginId)
      const id = positiveId(item.id)
      if (installId === undefined || id === undefined) continue
      const key = `${id}:${installId}`
      if (pendingInstalls.has(key)) confirmed.add(key)
      if (confirmed.size === pendingInstalls.size) return installed
    }
  }
  const account =
    'accountInstallations' in response
      ? response.accountInstallations
      : await readAccount()
          .then(result => result.items)
          .catch(() => null)
  if (!Array.isArray(account)) return installed
  const replacements = new Map<number, InstalledPlugin[]>()
  const unlinked = new Set<number>()
  for (const plugin of account) {
    if (plugin?.spec?.source?.type === 'upload') continue
    const id = managedPluginId(plugin)
    // Only the server's row ID can identify an installation. Local aliases may be stale.
    const current = serverInstallId(plugin)
    if (current === undefined) {
      if (id !== undefined) pluginIds.delete(id)
    } else if (id === undefined) {
      unlinked.add(current)
    } else if (!pendingInstalls.delete(`${id}:${current}`) && pluginIds.has(id)) {
      const group = replacements.get(id)
      if (group) group.push(plugin)
      else replacements.set(id, [plugin])
    }
    if (!pluginIds.size || !pendingInstalls.size) return installed
  }
  let changed = false
  const next = installed.flatMap(plugin => {
    const id = managedPluginId(plugin)
    if (id === undefined || !pluginIds.has(id)) return plugin
    const installId = accountInstallId(plugin)
    if (
      installId === undefined ||
      unlinked.has(installId) ||
      !pendingInstalls.has(`${id}:${installId}`)
    )
      return plugin
    const replacement = replacements.get(id)
    if (replacement) replacements.delete(id)
    changed = true
    return replacement ?? []
  })
  return changed ? next : installed
}

type PersonalMarketplaceRefreshResult =
  | { complete: true; items: PluginMarketplaceItem[] }
  | { complete: false }

export async function readPersonalMarketplaceForCloudRefresh(): Promise<PersonalMarketplaceRefreshResult> {
  try {
    const items = isElectronRuntime()
      ? await resolveRuntimeProviderExtension('plugins').listPersonalMarketplacePluginsFromDisk(
          true
        )
      : []
    return { complete: true, items }
  } catch (error) {
    console.warn(
      '[Wework] personal marketplace refresh incomplete; retaining existing source rows',
      error
    )
    return { complete: false }
  }
}

export function mergeCloudMarketplaceRefresh(
  previousItems: PluginMarketplaceItem[],
  cloudItems: PluginMarketplaceItem[],
  installed: InstalledPlugin[],
  personalRead: PersonalMarketplaceRefreshResult
): PluginMarketplaceItem[] {
  const localRows = previousItems.filter(isCodexCatalogItem)
  const refreshedLocalRows = personalRead.complete
    ? mergeDiskPersonalIntoLocalRows(
        localRows.filter(item => marketplacePluginDistribution(item) !== 'personal'),
        personalRead.items
      )
    : localRows
  const items = mergeMarketplaceCatalog(cloudItems, refreshedLocalRows, installed)
  if (personalRead.complete) return items
  const previousById = new Map(previousItems.map(item => [String(item.id), item]))
  return items.map(item => {
    const previous = previousById.get(String(item.id))
    const normalizedName = item.name.toLowerCase()
    if (
      item.accessRole !== 'owner' ||
      previous?.accessRole !== 'owner' ||
      marketplacePluginDistribution(item) !== 'personal' ||
      marketplacePluginDistribution(previous) !== 'personal' ||
      previous.name.toLowerCase() !== normalizedName ||
      previous.localPersonalSource?.pluginName.toLowerCase() !== normalizedName
    ) {
      return item
    }
    return {
      ...item,
      version: previous.version,
      sharedVersion: item.sharedVersion ?? item.version,
      localPersonalSource: previous.localPersonalSource,
    }
  })
}
