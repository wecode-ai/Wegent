import { resolveRuntimeProviderExtension } from '@/providers'
import { sameMarketplaceItems } from '@/features/plugins/pluginMarketplaceCache'
import {
  hasLocalCodexMaterialization,
  isCloudManagedInstalledPlugin,
} from '@/components/plugins/installedPluginMerge'
import type { InstalledPluginItem } from '@/components/plugins/PluginManagementRows'
import type { PluginMarketplaceState } from '@/components/plugins/workspace/marketplaceWorkspaceHelpers'

export function derivePluginMarketplaceCatalog(
  previous: PluginMarketplaceState,
  installedPlugins: InstalledPluginItem[]
): PluginMarketplaceState {
  const installedRaw = installedPlugins.map(plugin => plugin.raw)
  const installedById = new Map(installedPlugins.map(plugin => [String(plugin.id), plugin]))
  const items = resolveRuntimeProviderExtension('plugins')
    .applyInstalledPluginsToMarketplaceItems(previous.items, installedRaw)
    .map(item => {
      if (item.installedPluginId === null || item.installedPluginId === undefined) return item
      const installed = installedById.get(String(item.installedPluginId))
      if (!installed) return item
      const installedLocally =
        item.installedLocally ||
        hasLocalCodexMaterialization(installed.raw) ||
        !isCloudManagedInstalledPlugin(installed.raw)
      if (
        item.installed &&
        item.enabled === installed.enabled &&
        item.installedLocally === installedLocally
      ) {
        return item
      }
      return {
        ...item,
        installed: true,
        enabled: installed.enabled,
        installedLocally,
      }
    })
  return sameMarketplaceItems(previous.items, items) ? previous : { ...previous, items }
}
