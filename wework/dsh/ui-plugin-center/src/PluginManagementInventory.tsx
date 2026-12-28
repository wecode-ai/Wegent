import { usePluginDeviceView } from '@/features/device-management/usePluginDeviceView'
import { SelectField } from '@wegent/collaboration/controls/SelectField'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useMemo, useState, type ReactNode } from 'react'
import type { InstalledPluginItem } from '@/components/plugins/PluginManagementRows'
import { localPluginId, pluginIdentity } from '@/components/plugins/installedPluginMerge'
import { DeviceManagementButton } from '@/features/device-management/DeviceManagementButton'
import { InventoryList, PluginIdentity } from '@/features/device-management/Inventory'
import { PluginDeviceHeader } from '@/features/device-management/PluginDeviceView'
import { useTranslation } from '@/hooks/useTranslation'

type Filter = 'all' | 'enabled' | 'disabled' | 'pending' | 'failed'

interface Props {
  installed: InstalledPluginItem[]
  loading: boolean
  children(visible: InstalledPluginItem[]): ReactNode
}

export function PluginManagementInventory({ installed, loading, children }: Props) {
  const { t } = useTranslation('common')
  const view = usePluginDeviceView()
  const [filter, setFilter] = useState<Filter>('all')
  const selected = !view.remote && (filter === 'pending' || filter === 'failed') ? 'all' : filter
  const options: { value: Filter; label: string }[] = [
    { value: 'all', label: t('workbench.plugin_device_all_states') },
    { value: 'enabled', label: t('workbench.device_management_enabled') },
    { value: 'disabled', label: t('workbench.device_management_disabled') },
  ]
  if (view.remote)
    options.push(
      { value: 'pending', label: t('workbench.plugin_device_sync_needed') },
      { value: 'failed', label: t('workbench.device_management_receipt_failed') }
    )
  const groups = useMemo(() => {
    const enabled: InstalledPluginItem[] = []
    const disabled: InstalledPluginItem[] = []
    if (!view.remote) {
      for (const plugin of installed) {
        const group = plugin.enabled ? enabled : disabled
        group.push(plugin)
      }
    }
    return { enabled, disabled }
  }, [installed, view.remote])
  const visible = selected === 'enabled' || selected === 'disabled' ? groups[selected] : installed
  return (
    <div className="space-y-3">
      <PluginDeviceHeader />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SelectField<Filter>
          density="dense"
          value={selected}
          options={options}
          onChange={setFilter}
          testId="plugin-management-state-filter"
          accessibleLabel={t('workbench.plugin_device_filter')}
        />
        <DeviceManagementButton />
      </div>
      {view.remote ? (
        <RemoteInventory key={view.device?.device_id} filter={selected} />
      ) : !loading && !visible.length && installed.length ? (
        <p className="text-sm text-text-secondary">{t('workbench.plugin_device_no_matches')}</p>
      ) : (
        children(visible)
      )}
    </div>
  )
}

function RemoteInventory({ filter }: { filter: Filter }) {
  const { t } = useTranslation('common')
  const {
    installed,
    account,
    status,
    loading,
    error,
    device,
    access,
    open,
    trial,
    refreshing,
    receiptError,
  } = usePluginDeviceView()
  const groups = useMemo(() => {
    type Row = {
      plugin: (typeof installed)[number]
      actual: boolean
      result: ReturnType<typeof status>
    }
    const buckets: Record<Filter, Row[]> = {
      all: [],
      enabled: [],
      disabled: [],
      pending: [],
      failed: [],
    }
    function add(plugin: Row['plugin'], actual: boolean) {
      const result = status(plugin)
      if (!actual && result.plugin) return
      const row = { plugin, actual, result }
      buckets.all.push(row)
      if (actual) buckets[plugin.spec.enabled ? 'enabled' : 'disabled'].push(row)
      if (result.state === 'failed') buckets.failed.push(row)
      else if (result.needsSync) buckets.pending.push(row)
    }
    for (const plugin of installed) add(plugin, true)
    for (const plugin of account) add(plugin, false)
    return buckets
  }, [installed, account, status])
  if (!device || (access !== 'remote' && access !== 'peer')) return null
  return (
    <section
      data-testid="plugin-management-remote-list"
      data-device-id={device.device_id}
      aria-busy={loading}
    >
      {loading && (
        <p className="text-sm text-text-secondary" role="status">
          {t('common.loading')}
        </p>
      )}
      <InventoryList
        key={filter}
        data={groups[filter]}
        testId="plugin-management-installed-list"
        empty={
          !loading &&
          !error &&
          !refreshing &&
          !receiptError && (
            <p className="text-sm text-text-secondary">
              {filter === 'all'
                ? t('workbench.device_management_empty')
                : t('workbench.plugin_device_no_matches')}
            </p>
          )
        }
        render={({ plugin, actual, result }) => {
          const target = result.report?.plugin.spec
          const version = target?.desiredVersion ?? target?.version
          const id =
            (actual ? 'device:' : 'account:') + (localPluginId(plugin) || pluginIdentity(plugin))
          return (
            <div key={id} className="flex items-center gap-3 py-3 text-sm">
              <PluginIdentity plugin={plugin} version={actual ? plugin.spec.version : undefined} />
              <div className="text-right text-xs text-text-secondary">
                {version && (!actual || version !== plugin.spec.version) && (
                  <p>{t('workbench.plugin_device_target_version', { version })}</p>
                )}
                <span>{result.label}</span>
              </div>
              {result.needsSync ? (
                <Button
                  size="sm"
                  variant="outline"
                  data-testid={'plugin-management-sync-' + id}
                  aria-haspopup="dialog"
                  onClick={() => open('sync')}
                >
                  {t('workbench.device_management_account')}
                </Button>
              ) : (
                actual &&
                result.state === 'installed' && (
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid={'plugin-management-try-' + id}
                    onClick={() => trial(plugin)}
                  >
                    {t('workbench.plugins_try_now')}
                  </Button>
                )
              )}
            </div>
          )
        }}
      />
    </section>
  )
}
