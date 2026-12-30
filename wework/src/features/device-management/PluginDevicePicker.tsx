import {
  SearchableSelect,
  type SearchableSelectOption,
} from '@wegent/collaboration/controls/SearchableSelect'
import { ChevronDown, Cloud, Monitor, Server, Settings2 } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import { getWorkbenchDeviceDisplayName } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import { usePluginDeviceSelection } from './usePluginDeviceSelection'

function deviceIcon(device: DeviceInfo) {
  const Icon =
    device.device_type === 'cloud' ? Cloud : device.device_type === 'remote' ? Server : Monitor
  return <Icon aria-hidden className="size-4 shrink-0 text-text-secondary" />
}

export function PluginDevicePicker({ inDialog = false }: { inDialog?: boolean }) {
  const { t } = useTranslation('common')
  const { directory, device, target, select, access } = usePluginDeviceSelection()
  const testId = inDialog ? 'device-management-select' : 'plugin-device-select'
  const local = t('workbench.cloud_work_this_computer')
  const { options, counts } = useMemo(() => {
    const counts = new Map<string, number>()
    const labels = {
      local,
      cloud: t('workbench.environment_cloud_device'),
      remote: t('workbench.cloud_work_remote'),
      app: t('workbench.cloud_work_computer'),
    }
    const groups: Record<'local' | 'cloud' | 'remote' | 'app', SearchableSelectOption[]> = {
      local: [],
      cloud: [],
      remote: [],
      app: [],
    }
    for (const row of directory.byId.values()) {
      const type = row.device_type
      const kind = type === 'local' || type === 'cloud' || type === 'remote' ? type : 'app'
      const label = getWorkbenchDeviceDisplayName(row, row.device_id, local)
      counts.set(label, (counts.get(label) ?? 0) + 1)
      groups[kind].push({
        group: labels[kind],
        label,
        description: row.device_id,
        value: row.device_id,
        icon: deviceIcon(row),
        badge: (
          <span className="shrink-0 text-xs text-text-secondary">
            {t(`workbench.connection_status_${row.status}`)}
          </span>
        ),
      })
    }
    return { options: Object.values(groups).flat(), counts }
  }, [directory, local, t])
  const label = t('workbench.device_management_target')
  const active = access === 'unavailable' ? target : (device ?? target)
  const name = active ? getWorkbenchDeviceDisplayName(active, active.device_id, local) : label
  return (
    <SearchableSelect
      testId={testId}
      accessibleLabel={active ? `${label} · ${name}` : label}
      searchPlaceholder={t('workbench.cloud_work_search_short')}
      emptyLabel={t('workbench.cloud_work_empty')}
      groupLimit={8}
      showAllLabel={(group, count) => `${t('workbench.plugins_view_all')} · ${group} (${count})`}
      density="dense"
      appearance={inDialog ? 'outline' : 'plain'}
      className={
        inDialog
          ? 'min-w-0 max-w-full basis-full md:max-w-xs md:flex-1'
          : 'min-w-0 max-w-full md:max-w-56'
      }
      value={access === 'unavailable' ? null : (device?.device_id ?? null)}
      options={options}
      triggerTitle={active ? `${name} · ${active.device_id}` : label}
      triggerContent={
        <span className="flex min-w-0 items-center gap-1.5">
          {active && deviceIcon(active)}
          <span className="truncate">{name}</span>
          {active && (counts.get(name) ?? 0) > 1 && (
            <span className="shrink-0 text-xs text-text-secondary">
              …{active.device_id.slice(-6)}
            </span>
          )}
          {device && access !== 'unavailable' && (
            <span className="shrink-0 text-xs text-text-secondary">
              {t(`workbench.connection_status_${device.status}`)}
            </span>
          )}
          <ChevronDown className="size-4 shrink-0" aria-hidden />
        </span>
      }
      actions={
        inDialog
          ? undefined
          : [
              {
                testId: testId + '-manage',
                label: t('workbench.manage_devices'),
                icon: <Settings2 aria-hidden className="size-4" />,
                onSelect: () => navigateTo('/cloud-work'),
              },
            ]
      }
      onChange={id => {
        const next = directory.byId.get(id)
        if (next) select(next)
      }}
    />
  )
}
