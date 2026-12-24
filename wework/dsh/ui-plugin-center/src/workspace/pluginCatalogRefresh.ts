import { isElectronRuntime } from '@/lib/runtime-environment'

import { resolveRuntimeProviderExtension } from '@/providers'

import type { InstalledPlugin, PluginMarketplaceItem } from '@/types/api'

import {
  mergeDiskPersonalIntoLocalRows,
  mergeMarketplaceCatalog,
} from '@/components/plugins/marketplaceCatalogMerge'

import { marketplacePluginDistribution } from '@/components/plugins/pluginDistribution'

import { isCodexCatalogItem } from '@/components/plugins/workspace/marketplaceWorkspaceHelpers'
import {
  isWegentManagedStorePlugin,
  linkedCloudPluginId,
} from '@/components/plugins/installedPluginMerge'
import type { PluginCatalogInput } from './pluginCatalogState'

function managedPluginId(plugin: InstalledPlugin) {
  if (plugin?.spec?.origin === 'created' || plugin?.spec?.source?.type !== 'marketplace') return
  const linked = isWegentManagedStorePlugin(plugin) ? linkedCloudPluginId(plugin) : null
  // Older installations use catalogItemId with a missing or zero pluginId.
  const id = Number(plugin.spec.pluginId) || linked || Number(plugin.spec.source.catalogItemId)
  if (Number.isSafeInteger(id) && id > 0) return id
}

/** A listing disappearing is only a hint. Account membership decides removal. */
export async function reconcileMissingInstallations(
  installed: InstalledPlugin[],
  response: Awaited<ReturnType<PluginCatalogInput['pluginApi']['listMarketplacePlugins']>>,
  readAccount: () => Promise<{ items: InstalledPlugin[] }>
) {
  const missing = new Set<number>()
  for (const plugin of installed) {
    const id = managedPluginId(plugin)
    if (id != null) missing.add(id)
  }
  if (!missing.size) return installed
  for (const item of response.items) {
    missing.delete(Number(item.id))
    if (!missing.size) return installed
  }
  const account =
    'accountInstallations' in response
      ? response.accountInstallations
      : await readAccount()
          .then(result => result.items)
          .catch(() => null)
  if (!Array.isArray(account)) return installed
  for (const plugin of account) {
    if (plugin?.spec?.source?.type === 'upload') continue
    const id = managedPluginId(plugin)
    if (id === undefined) return installed
    missing.delete(id)
    if (!missing.size) return installed
  }
  return installed.filter(plugin => {
    const id = managedPluginId(plugin)
    return id === undefined || !missing.has(id)
  })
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
