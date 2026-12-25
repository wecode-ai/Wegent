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
  linkedCloudInstalledPluginId,
  linkedCloudPluginId,
  localPluginId,
} from '@/components/plugins/installedPluginMerge'
import type { PluginCatalogInput } from './pluginCatalogState'

function managedPluginId(plugin: InstalledPlugin) {
  if (plugin?.spec?.origin === 'created' || plugin?.spec?.source?.type !== 'marketplace') return
  const linked = isWegentManagedStorePlugin(plugin) ? linkedCloudPluginId(plugin) : null
  // Older installations use catalogItemId with a missing or zero pluginId.
  const id = Number(plugin.spec.pluginId) || linked || Number(plugin.spec.source.catalogItemId)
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
  const missing = new Map<number, number>()
  for (const plugin of installed) {
    const id = managedPluginId(plugin)
    if (id != null) missing.set(id, accountInstallId(plugin))
  }
  if (!missing.size) return installed
  if (!('accountInstallations' in response)) {
    for (const item of response.items) {
      const id = Number(item.id)
      // A device can be unmaterialized even when its account install is valid.
      if (item.installedPluginId && Number(item.installedPluginId) === missing.get(id))
        missing.delete(id)
      if (!missing.size) return installed
    }
  }
  const account =
    'accountInstallations' in response
      ? response.accountInstallations
      : await readAccount()
          .then(result => result.items)
          .catch(() => null)
  if (!Array.isArray(account)) return installed
  const replacements = new Map<number, InstalledPlugin>()
  const unlinkedInstallIds = new Set<number>()
  for (const plugin of account) {
    if (plugin?.spec?.source?.type === 'upload') continue
    const id = managedPluginId(plugin)
    if (id === undefined) {
      // Only the server's row ID can identify this installation. Local aliases may be stale.
      const labels = plugin?.metadata?.labels as Record<string, unknown> | undefined
      const installId = Number(labels?.id)
      if (Number.isSafeInteger(installId) && installId > 0) unlinkedInstallIds.add(installId)
      continue
    }
    const current = accountInstallId(plugin)
    if (current > 0 && missing.has(id) && missing.get(id) !== current) {
      replacements.set(id, plugin)
    } else {
      missing.delete(id)
    }
    if (!missing.size) return installed
  }
  let changed = false
  const next = installed.flatMap(plugin => {
    const id = managedPluginId(plugin)
    if (id === undefined || !missing.has(id)) return plugin
    const replacement = replacements.get(id)
    if (!replacement && unlinkedInstallIds.has(accountInstallId(plugin))) return plugin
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
