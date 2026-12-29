import { useMemo } from 'react'
import { useTranslation } from '@/hooks/useTranslation'

import type { DesktopSidebarProps } from './desktopSidebarTypes'
import { labelSidebarDeviceGroups, type SidebarDeviceGroup } from './sidebarDeviceGroups'

export function deviceLabel(label: { name: string; suffix: string }) {
  return label.suffix ? label.name + ' · ' + label.suffix : label.name
}

export interface DeviceAction {
  ariaLabel: string
  label: string
  testId: string
  onSelect: () => void
}

export function useSidebarDeviceLabels(
  kind: 'project' | 'task',
  groups: SidebarDeviceGroup<unknown>[],
  devices: DesktopSidebarProps['devices'],
  registeredDeviceNames: DesktopSidebarProps['registeredDeviceNames'],
  grouped: boolean
) {
  const { t } = useTranslation('common')
  return useMemo(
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
}

export function useTaskDeviceActions(
  groups: SidebarDeviceGroup<unknown>[],
  labels: ReturnType<typeof useSidebarDeviceLabels>,
  targets: ReadonlySet<string>,
  onStart: DesktopSidebarProps['onStartStandaloneChat']
) {
  const { t } = useTranslation('common')
  return useMemo(() => {
    const actions = new Map<string, DeviceAction>()
    groups.forEach(({ deviceId }, index) => {
      if (!targets.has(deviceId)) return
      const label = deviceLabel(labels[index])
      actions.set(deviceId, {
        label,
        ariaLabel: t('workbench.new_task_on_device', { device: label }),
        testId: 'task-device-new-chat-' + deviceId,
        onSelect: () => onStart(deviceId),
      })
    })
    return { byDevice: actions, items: Array.from(actions.values()) }
  }, [groups, labels, targets, onStart, t])
}
