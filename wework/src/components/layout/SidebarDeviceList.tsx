import { Monitor } from 'lucide-react'
import { useMemo, type ReactNode } from 'react'
import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'

import type { DesktopSidebarProps } from './desktopSidebarTypes'
import { labelSidebarDeviceGroups, type SidebarDeviceGroup } from './sidebarDeviceGroups'

export function SidebarDeviceList<T>({
  kind,
  testId,
  items,
  groups,
  devices,
  registeredDeviceNames,
  groupByDevice,
  renderList,
  localRows,
}: {
  kind: 'project' | 'task'
  testId: string
  items: T[]
  groups: SidebarDeviceGroup<T>[]
  devices: DesktopSidebarProps['devices']
  registeredDeviceNames: DesktopSidebarProps['registeredDeviceNames']
  groupByDevice: boolean
  renderList: (items: T[], key: string, label?: string, after?: T | null) => ReactNode
  localRows?: ReactNode
}) {
  const { t } = useTranslation('common')
  const grouped = groupByDevice && groups.length > 1
  const labels = useMemo(
    () =>
      grouped
        ? labelSidebarDeviceGroups(groups, devices, registeredDeviceNames, {
            local: t('todo.workflow_execution_local_device'),
            other:
              kind === 'project'
                ? t('todo.other_projects')
                : t('workbench.environment_device_unknown'),
            unknown: t('workbench.environment_device_unknown'),
          })
        : [],
    [groups, devices, registeredDeviceNames, grouped, kind, t]
  )

  return (
    <div data-testid={testId} className="space-y-2">
      {groupByDevice ? (
        groups.map((group, index) => {
          const label = labels[index]
          return (
            <div key={group.deviceId}>
              {label && (
                <h3
                  data-testid={`${kind}-device-heading-${group.deviceId}`}
                  className="sidebar-row workbench-icon-label px-2 text-xs font-medium text-[rgb(var(--color-sidebar-text-secondary))]"
                >
                  <Monitor aria-hidden="true" className="size-4 shrink-0" />
                  <Tooltip label={label.name}>
                    <span className="min-w-0 truncate">{label.name}</span>
                  </Tooltip>
                  {label.suffix && <span className="shrink-0 tabular-nums">{label.suffix}</span>}
                </h3>
              )}

              {group.items.length > 0 &&
                renderList(
                  group.items,
                  group.deviceId,
                  label ? [label.name, label.suffix].filter(Boolean).join(' · ') : undefined,
                  group.after
                )}
              {index === 0 && group.local && localRows}
            </div>
          )
        })
      ) : (
        <div>
          {items.length > 0 && renderList(items, 'all')}
          {localRows}
        </div>
      )}
    </div>
  )
}
