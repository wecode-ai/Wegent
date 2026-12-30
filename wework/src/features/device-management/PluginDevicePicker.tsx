import {
  SearchableSelect,
  type SearchableSelectOption,
} from '@wegent/collaboration/controls/SearchableSelect'
import { ChevronDown, Cloud, LoaderCircle, Monitor, Server } from 'lucide-react'
import { useMemo, type ReactNode } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { getWorkbenchDeviceDisplayName } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import { usePluginDeviceSelection } from './usePluginDeviceSelection'

function deviceIcon(device: DeviceInfo) {
  const Icon =
    device.device_type === 'cloud' ? Cloud : device.device_type === 'remote' ? Server : Monitor
  return <Icon aria-hidden className="size-4 shrink-0 text-text-secondary" />
}

interface PickerProps {
  testId?: string
  refreshing?: boolean
  menu?: {
    open: boolean
    tooltip: string
    onOpenChange(open: boolean): void
    footer: ReactNode
  }
}

export function PluginDevicePicker({ refreshing, menu, testId }: PickerProps) {
  const inDialog = !menu
  const { t } = useTranslation('common')
  const { directory, device, target, select, access } = usePluginDeviceSelection()
  const local = t('workbench.cloud_work_this_computer')
  const { options, firstByName } = useMemo(() => {
    const firstByName = new Map<string, SearchableSelectOption>()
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
      const first = firstByName.get(label)
      const option: SearchableSelectOption = {
        group: labels[kind],
        label,
        searchText: row.device_id,
        value: row.device_id,
        icon: deviceIcon(row),
        badge: (
          <span className="shrink-0 text-xs text-text-secondary">
            {t(`workbench.connection_status_${row.status}`)}
          </span>
        ),
      }
      if (first) {
        first.description = first.value
        option.description = row.device_id
      } else {
        firstByName.set(label, option)
      }
      groups[kind].push(option)
    }
    return { options: Object.values(groups).flat(), firstByName }
  }, [directory, local, t])
  const label = t('workbench.device_management_target')
  const active = access === 'unavailable' ? target : (device ?? target)
  const name = active ? getWorkbenchDeviceDisplayName(active, active.device_id, local) : label
  const duplicate = active && firstByName.get(name)?.description
  const status =
    device && access !== 'unavailable'
      ? t(`workbench.connection_status_${device.status}`)
      : undefined
  return (
    <SearchableSelect
      testId={testId ?? (inDialog ? 'device-management-select' : 'plugin-device-select')}
      accessibleLabel={[
        active && name,
        duplicate && active.device_id,
        status,
        menu?.tooltip ?? label,
        refreshing && t('common.loading'),
      ]
        .filter(Boolean)
        .join(' · ')}
      searchPlaceholder={t('workbench.cloud_work_search_short')}
      emptyLabel={t('workbench.cloud_work_empty')}
      groupLimit={8}
      showAllLabel={(group, count) => `${t('workbench.plugins_view_all')} · ${group} (${count})`}
      density="compact"
      appearance={inDialog ? 'outline' : 'property'}
      className={inDialog ? 'max-w-full md:max-w-xs' : 'max-w-full md:max-w-64'}
      value={access === 'unavailable' ? null : (device?.device_id ?? null)}
      options={options}
      triggerTitle={active ? `${name} · ${active.device_id}` : label}
      triggerContent={
        <span className="flex min-w-0 items-center gap-2">
          {refreshing ? (
            <LoaderCircle
              aria-hidden
              className="size-4 shrink-0 text-text-secondary motion-safe:animate-spin"
            />
          ) : (
            active && deviceIcon(active)
          )}
          <span
            className={
              inDialog ? 'truncate font-medium' : 'truncate font-normal text-text-secondary'
            }
          >
            {name}
          </span>
          {duplicate && (
            <span className="shrink-0 text-xs text-text-secondary">
              …{active.device_id.slice(-6)}
            </span>
          )}
          {inDialog && status && (
            <span className="flex shrink-0 items-center gap-1 text-xs text-text-secondary">
              {device?.status === 'online' && (
                <span aria-hidden className="size-1.5 rounded-full bg-success" />
              )}
              {status}
            </span>
          )}
          <ChevronDown className="size-3.5 shrink-0 text-text-secondary" aria-hidden />
        </span>
      }
      {...menu}
      contentClassName={menu && 'max-h-[min(460px,var(--available-height))]'}
      onChange={id => {
        const next = directory.byId.get(id)
        if (next) select(next)
      }}
    />
  )
}
