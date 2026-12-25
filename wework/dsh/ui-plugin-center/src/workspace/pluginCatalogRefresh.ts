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
  localPluginId,
} from '@/components/plugins/installedPluginMerge'
import type { PluginCatalogInput } from './pluginCatalogState'

function managedPluginId(plugin: InstalledPlugin) {
  if (plugin?.spec?.origin === 'created' || plugin?.spec?.source?.type !== 'marketplace') return
  const managed = isWegentManagedStorePlugin(plugin)
  let id = Number(plugin.spec.pluginId) || (managed ? linkedCloudPluginId(plugin) : null)
  // A numeric catalog ID is only meaningful within its own marketplace.
  if (!id) {
    if (
      !managed &&
      plugin.spec.sourceProvider !== 'wegent' &&
      !isWegentCloudMarketplaceId(plugin.spec.source.providerKey)
    )
      return
    id = Number(plugin.spec.source.catalogItemId)
  }
  if (Number.isSafeInteger(id) && id > 0) return id
}

function accountInstallId(plugin: InstalledPlugin) {
  return Number(linkedCloudInstalledPluginId(plugin) ?? localPluginId(plugin))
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
  // Several cached releases can belong to one plugin. Match their installations separately.
  const pendingInstalls = new Map<number, number>()
  for (const plugin of installed) {
    const id = managedPluginId(plugin)
    if (id == null) continue
    pluginIds.add(id)
    pendingInstalls.set(accountInstallId(plugin), id)
  }
  if (!pluginIds.size) return installed
  if (!('accountInstallations' in response)) {
    // The catalog can avoid a read, but one confirmed release cannot vouch for its aliases.
    const confirmed = new Set<number>()
    for (const item of response.items) {
      const installId = Number(item.installedPluginId)
      // A device can be unmaterialized even when its account install is valid.
      if (installId > 0 && pendingInstalls.get(installId) === Number(item.id))
        confirmed.add(installId)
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
  for (const plugin of account) {
    if (plugin?.spec?.source?.type === 'upload') continue
    const id = managedPluginId(plugin)
    // Only the server's row ID can identify an installation. Local aliases may be stale.
    const labels = plugin?.metadata?.labels as Record<string, unknown> | undefined
    const current = Number(labels?.id)
    if (!Number.isSafeInteger(current) || current <= 0) {
      if (id !== undefined) pluginIds.delete(id)
    } else if (id === undefined || pendingInstalls.get(current) === id) {
      pendingInstalls.delete(current)
    } else if (pluginIds.has(id)) {
      const group = replacements.get(id)
      if (group) group.push(plugin)
      else replacements.set(id, [plugin])
    }
    if (!pluginIds.size || !pendingInstalls.size) return installed
  }
  let changed = false
  const next = installed.flatMap(plugin => {
    const id = managedPluginId(plugin)
    if (id === undefined || !pluginIds.has(id) || !pendingInstalls.has(accountInstallId(plugin)))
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
