import { openPluginConfiguration } from '@/api/local/pluginConfiguration'
import { installedPluginMarketplaceId } from '@/components/plugins/pluginDistribution'
import type { InstalledPluginItem } from '@/components/plugins/PluginManagementRows'
import type { PluginWorkspaceServices } from './pluginWorkspaceTypes'

export function pluginConfigurationKey(plugin: InstalledPluginItem): string {
  return JSON.stringify([
    installedPluginMarketplaceId(plugin.raw),
    plugin.raw.spec.source.pluginKey,
  ])
}

export function usePluginWorkspaceConfiguration({
  operations,
  catalog,
  t,
  setPluginDetailActionError,
  detailPlugin,
  detailId,
  isDetailCurrent,
}: Pick<PluginWorkspaceServices, 'operations' | 'catalog' | 't' | 'setPluginDetailActionError'> & {
  detailPlugin: InstalledPluginItem | null
  detailId: string | number | null
  isDetailCurrent(): boolean
}) {
  const openConfiguration = async (plugin: InstalledPluginItem) => {
    const scopeIsCurrent = catalog.captureScope()
    const isCurrent = () => scopeIsCurrent() && isDetailCurrent()
    if (!isCurrent() || detailId === null || !plugin.raw.spec.components.configuration) return
    const key = pluginConfigurationKey(plugin)
    if (!detailPlugin || key !== pluginConfigurationKey(detailPlugin)) return
    const token = operations.beginConfiguration(key)
    if (token === null) return
    const reportError = (message: string) => {
      if (isCurrent())
        setPluginDetailActionError({ pluginId: detailId, message, source: 'configuration' })
    }
    setPluginDetailActionError(null)
    try {
      const result = await openPluginConfiguration({
        pluginKey: plugin.raw.spec.source.pluginKey,
        marketplaceId: installedPluginMarketplaceId(plugin.raw) ?? undefined,
      })
      if (result.status === 'expired') reportError(t('workbench.plugin_configuration_expired'))
    } catch {
      reportError(t('workbench.plugin_configuration_failed'))
    } finally {
      operations.finishConfiguration(key, token)
    }
  }

  return { openConfiguration }
}
