import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ChevronRight, Monitor, Plus } from 'lucide-react'
import type { ReactNode } from 'react'
import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'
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
  localFooter,
  localGroupCollapse,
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
  localFooter?: ReactNode
  localGroupCollapse?: { collapsed: boolean; onToggle: () => void }
  actions?: ReadonlyMap<string, DeviceAction>
}) {
  const { t } = useTranslation('common')
  return (
    <div data-testid={testId} className="space-y-2">
      {groupByDevice ? (
        groups.map((group, index) => {
          const label = labels[index]
          const deviceName = label ? deviceLabel(label) : undefined
          const action = actions?.get(group.deviceId)
          const collapsible = Boolean(label && group.local && localGroupCollapse)
          const collapsed = collapsible && Boolean(localGroupCollapse?.collapsed)
          const itemsId = `${kind}-device-items-${group.deviceId}`
          return (
            <div key={group.deviceId}>
              {label && (
                <h3
                  data-testid={`${kind}-device-heading-${group.deviceId}`}
                  className={`sidebar-row workbench-icon-label pl-2 text-xs font-medium text-[rgb(var(--color-sidebar-text-secondary))] ${action ? 'pr-0.5' : 'pr-2'}`}
                >
                  {collapsible && localGroupCollapse && (
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      className="sidebar-icon-action -ml-1 shrink-0"
                      aria-expanded={!localGroupCollapse.collapsed}
                      aria-controls={itemsId}
                      aria-label={
                        localGroupCollapse.collapsed
                          ? t('workbench.expand_local_tasks', '展开本机任务')
                          : t('workbench.collapse_local_tasks', '收起本机任务')
                      }
                      tooltip={
                        localGroupCollapse.collapsed
                          ? t('workbench.expand_local_tasks', '展开本机任务')
                          : t('workbench.collapse_local_tasks', '收起本机任务')
                      }
                      data-testid={`${kind}-device-toggle-${group.deviceId}`}
                      onClick={localGroupCollapse.onToggle}
                    >
                      <ChevronRight
                        aria-hidden="true"
                        className={`size-4 transition-transform ${localGroupCollapse.collapsed ? '' : 'rotate-90'}`}
                      />
                    </ControlButton>
                  )}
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
              {collapsible ? (
                <div id={itemsId} hidden={collapsed}>
                  {!collapsed &&
                    group.items.length > 0 &&
                    renderList(group.items, group.deviceId, deviceName, group.after)}
                  {!collapsed && index === 0 && group.local && localRows}
                  {!collapsed && index === 0 && group.local && localFooter}
                </div>
              ) : (
                <>
                  {group.items.length > 0 &&
                    renderList(group.items, group.deviceId, deviceName, group.after)}
                  {index === 0 && group.local && localRows}
                  {index === 0 && group.local && localFooter}
                </>
              )}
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
