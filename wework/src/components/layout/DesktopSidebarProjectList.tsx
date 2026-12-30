import type { ReactNode } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { SidebarDeviceList } from './SidebarDeviceList'
import { useSidebarDeviceLabels } from './useSidebarDevices'
import { getRuntimeProjectReorderRequest } from '@/lib/runtime-project-state'
import type { DesktopSidebarProps } from './desktopSidebarTypes'
import { type SidebarProject, type SidebarDeviceGroup } from './sidebarDeviceGroups'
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
  groups: SidebarDeviceGroup<SidebarProject>[]
  devices: DesktopSidebarProps['devices']
  registeredDeviceNames: DesktopSidebarProps['registeredDeviceNames']
  groupByDevice: boolean
  sidebarStateDeviceId: string | null
  onReorder: DesktopSidebarProps['onReorderRuntimeProjects']
  renderProject: (item: SidebarProject, grouped: boolean) => ReactNode
}) {
  const { t } = useTranslation('common')
  const grouped = groupByDevice && groups.length > 1
  const labels = useSidebarDeviceLabels('project', groups, devices, registeredDeviceNames, grouped)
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
      items={items}
      getId={projectId}
      getLabel={projectLabel}
      canDrag={({ runtimeProjectWork }) => Boolean(runtimeProjectWork?.project.key && onReorder)}
      onMove={(moved, before) => move(moved, before ?? after)}
      renderItem={item => renderProject(item, grouped)}
    />
  )
  return (
    <SidebarDeviceList
      kind="project"
      testId={listTestId}
      items={projects}
      groups={groups}
      labels={labels}
      groupByDevice={groupByDevice}
      renderList={list}
    />
  )
}
