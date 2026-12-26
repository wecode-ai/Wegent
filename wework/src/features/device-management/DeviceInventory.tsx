import { Inventory, PluginIdentity } from './Inventory'
import { pluginName } from './deviceManagement'
import { createDeviceInventory, type DeviceAccess } from './deviceInventorySource'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { pluginMarketplaceCacheKey } from '@/features/plugins/pluginMarketplaceCache'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { Button } from '@wegent/collaboration/markdown/Button'
import {
  isCloudManagedInstalledPlugin,
  isWegentManagedStorePlugin,
  localPluginId,
  pluginIdentity,
} from '@/components/plugins/installedPluginMerge'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import type { DeviceInfo, InstalledPlugin } from '@/types/api'
import { AccountPlugins } from './AccountPlugins'

export function DeviceInventory({
  services,
  device,
  access,
  section,
}: {
  services: WorkbenchServices
  device: DeviceInfo
  access: DeviceAccess
  section: 'plugins' | 'skills'
}) {
  const { t } = useTranslation('common')
  const { apiBaseUrl, token } = useOptionalCloudConnection()
  const cacheKey = pluginMarketplaceCacheKey(apiBaseUrl, token)
  const deviceId = device.device_id
  const source = useMemo(
    () => createDeviceInventory(services, deviceId, access, cacheKey, key => t(key)),
    [services, deviceId, access, cacheKey, t]
  )
  const busy = useSyncExternalStore(source.observe, source.busy)
  if (section === 'skills') return <DeviceSkills source={source} />
  return <DevicePlugins source={source} device={device} access={access} busy={busy} />
}

type Source = ReturnType<typeof createDeviceInventory>

function DevicePlugins({
  source,
  device,
  access,
  busy,
}: {
  source: Source
  device: DeviceInfo
  access: DeviceAccess
  busy: boolean
}) {
  const { t } = useTranslation('common')
  const { plugins: installed } = source
  const peer = access === 'peer'
  const [changing, setChanging] = useState<InstalledPlugin | null>(null)
  const [failure, setFailure] = useState<string>()
  const change = async (plugin: InstalledPlugin) => {
    if (busy) return
    setChanging(plugin)
    setFailure(undefined)
    try {
      await source.toggle(plugin)
    } catch {
      setFailure(pluginName(plugin))
    } finally {
      setChanging(null)
    }
  }
  return (
    <div className="space-y-4">
      {peer ? (
        <p className="text-sm text-text-secondary">{t('workbench.device_management_peer')}</p>
      ) : null}
      {failure && (
        <p role="alert" className="text-sm text-destructive">
          {t('workbench.device_management_change_failed', { name: failure })}
        </p>
      )}
      <Inventory
        resource={installed}
        onRefresh={() => {
          source.refresh()
          setFailure(undefined)
        }}
        title={t('workbench.device_management_installed')}
        testId="device-plugins-inventory"
        failure={t('workbench.device_management_load_failed')}
        empty={t('workbench.device_management_empty')}
        busy={busy}
        render={(plugin, ready) => {
          const id = localPluginId(plugin)
          const managed =
            isCloudManagedInstalledPlugin(plugin) || isWegentManagedStorePlugin(plugin)
          const enabled = plugin.spec.enabled
          const label = enabled
            ? t('workbench.plugins_disable_plugin')
            : t('workbench.plugins_enable_plugin')
          return (
            <div
              key={pluginIdentity(plugin) || id}
              className="flex items-center gap-3 py-3 text-sm"
            >
              <PluginIdentity plugin={plugin} version={plugin.spec.version} />

              <span className="text-right text-xs text-text-secondary">
                {managed && (
                  <span className="block">{t('workbench.device_management_managed')}</span>
                )}
                {enabled
                  ? t('workbench.device_management_enabled')
                  : t('workbench.device_management_disabled')}
              </span>
              {!peer && !managed && id && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!ready || busy}
                  aria-busy={changing === plugin}
                  aria-label={label + ' · ' + pluginName(plugin)}
                  data-testid={'device-plugin-toggle-' + pluginIdentity(plugin)}
                  onClick={() => void change(plugin)}
                >
                  {changing === plugin ? t('common.loading') : label}
                </Button>
              )}
            </div>
          )
        }}
      />
      <AccountPlugins device={device} access={access} busy={busy} beginWrite={source.beginWrite} />
    </div>
  )
}

function DeviceSkills({ source }: { source: Source }) {
  const { t } = useTranslation('common')
  return (
    <Inventory
      resource={source.skills}
      onRefresh={source.refresh}
      title={t('workbench.device_management_skills')}
      testId="device-skills-inventory"
      failure={t('workbench.device_management_skills_failed')}
      empty={t('workbench.device_management_skills_empty')}
      render={skill => (
        <div className="py-3 text-sm" key={skill.source + '-' + skill.path}>
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="break-all font-medium">{skill.name}</span>
            <span className="text-xs text-text-secondary">
              {skill.plugin_name ?? skill.source_label ?? skill.source}
            </span>
          </div>
          <p className="break-words text-text-secondary">
            {skill.short_description || skill.description}
          </p>
          <p className="mt-1 select-text break-all text-xs text-text-secondary">{skill.path}</p>
        </div>
      )}
    />
  )
}
