import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Monitor, Plus } from 'lucide-react'
import type { ReactNode } from 'react'
import { Tooltip } from '@/components/ui/tooltip'
import type { SidebarDeviceGroup } from './sidebarDeviceGroups'
import { deviceLabel, type DeviceAction, type useSidebarDeviceLabels } from './useSidebarDevices'

export function SidebarDeviceList<T>({
  kind,
  testId,
  items,
  groups,
  labels,
  groupByDevice,
  renderList,
  localRows,
  actions,
}: {
  kind: 'project' | 'task'
  testId: string
  items: T[]
  groups: SidebarDeviceGroup<T>[]
  labels: ReturnType<typeof useSidebarDeviceLabels>
  groupByDevice: boolean
  renderList: (items: T[], key: string, label?: string, after?: T | null) => ReactNode
  localRows?: ReactNode
  actions?: ReadonlyMap<string, DeviceAction>
}) {
  return (
    <div data-testid={testId} className="space-y-2">
      {groupByDevice ? (
        groups.map((group, index) => {
          const label = labels[index]
          const deviceName = label ? deviceLabel(label) : undefined
          const action = actions?.get(group.deviceId)
          return (
            <div key={group.deviceId}>
              {label && (
                <h3
                  data-testid={`${kind}-device-heading-${group.deviceId}`}
                  className={`sidebar-row workbench-icon-label pl-2 text-xs font-medium text-[rgb(var(--color-sidebar-text-secondary))] ${action ? 'pr-0.5' : 'pr-2'}`}
                >
                  <Monitor aria-hidden="true" className="size-4 shrink-0" />
                  <Tooltip label={label.name}>
                    <span className="min-w-0 truncate">{label.name}</span>
                  </Tooltip>
                  {label.suffix && <span className="shrink-0 tabular-nums">{label.suffix}</span>}
                  {action && (
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      className="sidebar-icon-action ml-auto shrink-0"
                      aria-label={action.ariaLabel}
                      tooltip={action.ariaLabel}
                      data-testid={
                        group.local ? 'runtime-chat-section-new-chat-button' : action.testId
                      }
                      onClick={action.onSelect}
                    >
                      <Plus aria-hidden="true" className="size-4" />
                    </ControlButton>
                  )}
                </h3>
              )}

              {group.items.length > 0 &&
                renderList(group.items, group.deviceId, deviceName, group.after)}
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
