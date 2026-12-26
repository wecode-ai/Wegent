import { Monitor } from 'lucide-react'
import { useMemo, type ReactNode } from 'react'
import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'
import { getRuntimeProjectReorderRequest } from '@/lib/runtime-project-state'
import type { DesktopSidebarProps } from './desktopSidebarTypes'
import {
  labelSidebarProjectGroups,
  type SidebarProject,
  type SidebarProjectGroup,
} from './sidebarProjectGroups'
import { SidebarSortableList } from './SidebarSortableList'

const listTestId = 'runtime-project-sortable-list'
const projectId = ({ project }: SidebarProject) => `project:${project.id}`
const projectLabel = ({ project }: SidebarProject) => project.name

export function DesktopSidebarProjectList({
  projects,
  groups,
  devices,
  registeredDeviceNames,
  groupByDevice,
  sidebarStateDeviceId,
  onReorder,
  renderProject,
}: {
  projects: SidebarProject[]
  groups: SidebarProjectGroup[]
  devices: DesktopSidebarProps['devices']
  registeredDeviceNames: DesktopSidebarProps['registeredDeviceNames']
  groupByDevice: boolean
  sidebarStateDeviceId: string | null
  onReorder: DesktopSidebarProps['onReorderRuntimeProjects']
  renderProject: (item: SidebarProject, grouped: boolean) => ReactNode
}) {
  const { t } = useTranslation('common')
  const grouped = groupByDevice && groups.length > 1
  const labels = useMemo(
    () =>
      grouped
        ? labelSidebarProjectGroups(groups, devices, registeredDeviceNames, {
            local: t('todo.workflow_execution_local_device'),
            other: t('todo.other_projects'),
            unknown: t('workbench.environment_device_unknown'),
          })
        : [],
    [groups, devices, registeredDeviceNames, grouped, t]
  )
  const move = async (moved: SidebarProject, before: SidebarProject | null) => {
    const request =
      moved.runtimeProjectWork &&
      getRuntimeProjectReorderRequest(
        moved.runtimeProjectWork,
        before?.runtimeProjectWork,
        sidebarStateDeviceId
      )
    if (!request || !onReorder) throw new Error('Runtime project ordering is unavailable')
    await onReorder(request)
  }
  const list = (
    items: SidebarProject[],
    key: string,
    label?: string,
    after: SidebarProject | null = null
  ) => (
    <SidebarSortableList
      testId={`project-list-${key}`}
      handleTestIdPrefix={listTestId}
      accessibleLabel={[t('workbench.projects'), label].filter(Boolean).join(' · ')}
      className="space-y-1"
      items={items}
      getId={projectId}
      getLabel={projectLabel}
      canDrag={({ runtimeProjectWork }) => Boolean(runtimeProjectWork?.project.key && onReorder)}
      onMove={(moved, before) => move(moved, before ?? after)}
      renderItem={item => renderProject(item, grouped)}
    />
  )
  return (
    <div data-testid={listTestId} className="space-y-2">
      {groupByDevice
        ? groups.map((group, index) => {
            const label = labels[index]
            return (
              <div key={group.deviceId}>
                {label && (
                  <h3
                    data-testid={`project-device-heading-${group.deviceId}`}
                    className="flex h-[30px] min-w-0 items-center gap-2.5 px-2.5 text-xs font-medium text-[rgb(var(--color-sidebar-text-secondary))]"
                  >
                    <Monitor aria-hidden="true" className="size-4 shrink-0" />
                    <Tooltip label={label.name}>
                      <span className="min-w-0 truncate">{label.name}</span>
                    </Tooltip>
                    {label.suffix && <span className="shrink-0 tabular-nums">{label.suffix}</span>}
                  </h3>
                )}
                {list(
                  group.items,
                  group.deviceId,
                  label ? [label.name, label.suffix].filter(Boolean).join(' · ') : undefined,
                  group.after
                )}
              </div>
            )
          })
        : list(projects, 'all')}
    </div>
  )
}
