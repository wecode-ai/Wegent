import { InstalledStrip } from './MarketplaceLayout'
import { useOptionalAppearance } from '@/features/appearance/index'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import type { PluginMarketplaceItem } from '@/types/api'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { memo } from 'react'
import { findMarketplaceItemForInstalled } from '@/components/plugins/findMarketplaceItemForInstalled'
import { resolvePreferredPluginLogo } from '@/components/plugins/plugin-assets'
import type { InstalledPluginItem } from '@/components/plugins/PluginManagementRows'
import { PluginSourceAvatar } from '@/components/plugins/PluginSourceAvatar'
import { INSTALLED_STRIP_OVERFLOW_PREVIEW_COUNT } from '@/components/plugins/workspace/marketplaceWorkspaceHelpers'

export const InstalledPluginStrip = memo(function InstalledPluginStrip({
  plugins,
  hiddenPlugins,
  marketplaceItems,
  remoteListings,
  sidebarCollapsed,
  onOpen,
}: {
  plugins: InstalledPluginItem[]
  hiddenPlugins: InstalledPluginItem[]
  marketplaceItems: PluginMarketplaceItem[]
  remoteListings?: (item: InstalledPluginItem['raw']) => PluginMarketplaceItem | undefined
  sidebarCollapsed: boolean
  onOpen: (plugin: InstalledPluginItem) => void
}) {
  const { t } = useTranslation('common')
  const listingFor = (plugin: InstalledPluginItem) =>
    remoteListings
      ? remoteListings(plugin.raw)
      : findMarketplaceItemForInstalled(plugin, marketplaceItems)
  const appearanceMode = useOptionalAppearance()?.resolvedMode ?? 'light'

  return (
    <InstalledStrip kind="plugins" sidebarCollapsed={sidebarCollapsed}>
      {plugins.map(plugin => {
        const marketplaceItem = listingFor(plugin)
        const logo = resolvePreferredPluginLogo({
          pluginKey: String(plugin.raw.spec.source?.pluginKey || plugin.id),
          appearanceMode,
          interfaces: [plugin.raw.spec.interface, marketplaceItem?.interface],
        })
        return (
          <ControlButton
            variant="unstyled"
            key={plugin.id}
            type="button"
            data-testid={`plugins-installed-strip-item-${plugin.id}`}
            data-plugin-key={plugin.raw.spec.source.pluginKey}
            aria-label={plugin.name}
            className="plugin-installed-strip-item"
            onClick={() => onOpen(plugin)}
          >
            <PluginSourceAvatar
              className={[
                'plugin-installed-strip-logo',
                logo.source === 'provided' ? 'plugin-logo-provided' : 'plugin-logo-fallback',
              ].join(' ')}
              contrastPad={logo.contrastPad}
              distribution={plugin.distribution}
              logoUrl={logo.url}
              name={plugin.name}
              useInitial={logo.source === 'fallback'}
            />
          </ControlButton>
        )
      })}
      {hiddenPlugins.length > 0 && (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="plugins-installed-overflow-button"
          className="plugin-installed-overflow-button"
          aria-label={t(
            'workbench.plugins_view_more_installed',
            '查看另外 {{count}} 个已安装插件',
            { count: hiddenPlugins.length }
          )}
          onClick={() => navigateTo('/plugins/manage')}
        >
          <span className="plugin-installed-overflow-preview" aria-hidden="true">
            {hiddenPlugins.slice(0, INSTALLED_STRIP_OVERFLOW_PREVIEW_COUNT).map(plugin => {
              const marketplaceItem = listingFor(plugin)
              const logo = resolvePreferredPluginLogo({
                pluginKey: String(plugin.raw.spec.source?.pluginKey || plugin.id),
                appearanceMode,
                interfaces: [plugin.raw.spec.interface, marketplaceItem?.interface],
              })
              return (
                <PluginSourceAvatar
                  key={plugin.id}
                  className="plugin-installed-overflow-preview-logo"
                  contrastPad={logo.contrastPad}
                  distribution={plugin.distribution}
                  logoUrl={logo.url}
                  name={plugin.name}
                  useInitial={logo.source === 'fallback'}
                />
              )
            })}
          </span>
          <span className="plugin-installed-overflow-label">
            {t('workbench.plugins_more_installed_count', '另有 {{count}} 个', {
              count: hiddenPlugins.length,
            })}
          </span>
        </ControlButton>
      )}
      {plugins.length === 0 && (
        <span data-testid="plugins-installed-strip-empty" className="text-sm text-text-muted">
          {t('workbench.plugins_no_installed_in_filter', '当前筛选下没有已安装插件')}
        </span>
      )}
    </InstalledStrip>
  )
})
