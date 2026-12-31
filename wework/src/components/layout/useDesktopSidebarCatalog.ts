import { useProjectDeviceFilter } from '@/features/cloud-devices/useProjectDeviceVisibility'
import { createRuntimeTaskPinSource, type RuntimeTaskPinOverride } from './runtimeTaskPinSource'

import { useCallback, useMemo, useSyncExternalStore } from 'react'

import {
  getRuntimeTaskReminderItemKey,
  getRuntimeTaskReminderKey,
} from '@/features/workbench/runtimeTaskReminders'
import { projectSidebarPin, readSidebarPins } from '@/features/workbench/workbenchRuntimeHelpers'

import { runtimeProjectToProject, runtimeProjectUiId } from '@/lib/runtime-project'
import { getLocalRuntimeStateDeviceId } from '@/lib/runtime-project-state'

import {
  getSidebarDeviceIndex,
  isRuntimeWorkspaceOffline,
  groupSidebarProjects,
  type SidebarProject,
} from './sidebarDeviceGroups'
import { useCollapsedReadConversations } from './useCollapsedReadConversations'

import {
  getRuntimeChatSidebarTaskItems,
  type RuntimeSidebarTaskItem,
  isRuntimeSidebarTaskVisible,
  groupSidebarTasksByPin,
  regularSidebarTasks,
  getRuntimeSidebarTaskItems,
} from './runtimeTaskSidebarHelpers'

import type { LocalHarnessWorkbenchSession } from './localHarnessWorkbench'
import type { RuntimeProjectWork, RuntimeTaskSummary } from '@/types/api'
import type { DesktopSidebarProps } from './desktopSidebarTypes'
import {
  standaloneRuntimeProjectWork,
  pruneProjectIdSet,
  getProjectDeviceId,
  getSidebarDeviceState,
  filterOfflineRuntimeProjectWorkspaces,
  isRuntimeTaskWaiting,
} from './desktopSidebarHelpers'

type SidebarCatalogInput = Pick<
  DesktopSidebarProps,
  | 'devices'
  | 'standaloneDeviceId'
  | 'standaloneWorkspacePath'
  | 'runtimeWork'
  | 'projects'
  | 'currentRuntimeTask'
> & {
  localHarnessSessions: NonNullable<DesktopSidebarProps['localHarnessSessions']>
  pinSource: ReturnType<typeof createRuntimeTaskPinSource>
  showOfflineDeviceItems: boolean
  expandedProjectIds: Set<number>
  visibleUnreadRuntimeTaskKeys: ReadonlySet<string>
  storageScope: string
}
export function useDesktopSidebarCatalog({
  devices,
  standaloneDeviceId,
  standaloneWorkspacePath,
  runtimeWork,
  projects,
  pinSource,
  showOfflineDeviceItems,
  expandedProjectIds,
  localHarnessSessions,
  visibleUnreadRuntimeTaskKeys,
  currentRuntimeTask,
  storageScope,
}: SidebarCatalogInput) {
  const filter = useProjectDeviceFilter(devices)
  const sidebarStateDeviceId = getLocalRuntimeStateDeviceId(devices)
  const standaloneProjectWork = useMemo(
    () =>
      standaloneRuntimeProjectWork(
        devices,
        standaloneDeviceId,
        standaloneWorkspacePath,
        runtimeWork
      ),
    [devices, runtimeWork, standaloneDeviceId, standaloneWorkspacePath]
  )
  const sidebarRuntimeProjectSource = useMemo(() => {
    const items = runtimeWork?.projects ?? []
    return standaloneProjectWork ? [standaloneProjectWork, ...items] : items
  }, [runtimeWork?.projects, standaloneProjectWork])
  const chatWorkspaces = useMemo(() => runtimeWork?.chats ?? [], [runtimeWork?.chats])
  const readPinStates = useCallback(
    (pending: ReadonlyMap<string, RuntimeTaskPinOverride>) => readSidebarPins(runtimeWork, pending),
    [runtimeWork]
  )
  const subscribePins = useCallback(
    (listener: () => void) => pinSource.subscribe(listener, readPinStates),
    [pinSource, readPinStates]
  )
  const runtimeTaskPinOverrides = useSyncExternalStore(subscribePins, pinSource.getSnapshot)
  const visibleProjects = useMemo(
    () =>
      filter ? sidebarRuntimeProjectSource.filter(filter.visible) : sidebarRuntimeProjectSource,
    [filter, sidebarRuntimeProjectSource]
  )
  const withPins = useMemo(() => {
    if (!runtimeWork || !runtimeTaskPinOverrides.size) return runtimeWork
    let next = runtimeWork
    for (const override of runtimeTaskPinOverrides.values()) {
      const latest = override.mutations.at(-1)
      if (latest) next = projectSidebarPin(next, override, latest.value)
    }
    return next
  }, [runtimeWork, runtimeTaskPinOverrides])
  const pinnedProjectWork = withPins?.projects
  const allSidebarRuntimeProjects = useMemo(() => {
    if (!pinnedProjectWork || pinnedProjectWork === runtimeWork?.projects) return visibleProjects
    const source = standaloneProjectWork
      ? [standaloneProjectWork, ...pinnedProjectWork]
      : pinnedProjectWork
    return filter ? source.filter(filter.visible) : source
  }, [pinnedProjectWork, runtimeWork?.projects, visibleProjects, standaloneProjectWork, filter])
  const sidebarRuntimeProjects = useMemo(
    () =>
      showOfflineDeviceItems
        ? allSidebarRuntimeProjects
        : filterOfflineRuntimeProjectWorkspaces(allSidebarRuntimeProjects, devices),
    [allSidebarRuntimeProjects, devices, showOfflineDeviceItems]
  )
  // Pin overrides affect presentation only, not project status membership.
  const sidebarStatusProjects = useMemo(() => {
    if (!runtimeTaskPinOverrides.size) return sidebarRuntimeProjects
    return showOfflineDeviceItems
      ? visibleProjects
      : filterOfflineRuntimeProjectWorkspaces(visibleProjects, devices)
  }, [
    runtimeTaskPinOverrides.size,
    sidebarRuntimeProjects,
    visibleProjects,
    showOfflineDeviceItems,
    devices,
  ])
  const runtimeProjects = useMemo(
    () => sidebarRuntimeProjects.map(runtimeProjectToProject),
    [sidebarRuntimeProjects]
  )
  const sidebarProjects = useMemo(() => {
    if (runtimeWork || standaloneProjectWork) return runtimeProjects
    if (showOfflineDeviceItems && !filter) return projects
    return projects.filter(
      project =>
        !filter?.isHidden(getProjectDeviceId(project)) &&
        (showOfflineDeviceItems ||
          getSidebarDeviceState(getProjectDeviceId(project), devices)?.status !== 'offline')
    )
  }, [
    devices,
    filter,
    projects,
    runtimeWork,
    showOfflineDeviceItems,
    runtimeProjects,
    standaloneProjectWork,
  ])
  const visibleExpandedProjectIds = useMemo(
    () => pruneProjectIdSet(expandedProjectIds, sidebarProjects),
    [expandedProjectIds, sidebarProjects]
  )
  const runtimeWorkByProjectId = useMemo(() => {
    return new Map(sidebarRuntimeProjects.map(item => [runtimeProjectUiId(item.project), item]))
  }, [sidebarRuntimeProjects])
  const sortableProjects = useMemo<SidebarProject[]>(
    () =>
      sidebarProjects.map((project, index) => ({
        project,
        runtimeProjectWork: sidebarRuntimeProjects[index],
      })),
    [sidebarRuntimeProjects, sidebarProjects]
  )
  const pinnedProjects = useMemo(
    () =>
      sortableProjects
        .filter(({ runtimeProjectWork }) => runtimeProjectWork?.project.pinned)
        .sort(
          (left, right) =>
            (left.runtimeProjectWork?.project.pinnedOrder ?? Number.MAX_SAFE_INTEGER) -
            (right.runtimeProjectWork?.project.pinnedOrder ?? Number.MAX_SAFE_INTEGER)
        ),
    [sortableProjects]
  )
  const regularSortableProjects = useMemo(
    () => sortableProjects.filter(({ runtimeProjectWork }) => !runtimeProjectWork?.project.pinned),
    [sortableProjects]
  )
  const deviceIndex = getSidebarDeviceIndex(devices)
  const projectGroups = useMemo(
    () => groupSidebarProjects(regularSortableProjects, deviceIndex),
    [regularSortableProjects, deviceIndex]
  )
  const sidebarProjectIds = useMemo(
    () => new Set(sidebarProjects.map(project => project.id)),
    [sidebarProjects]
  )
  const allSidebarProjectIds = useMemo(
    () =>
      new Set(
        runtimeWork || standaloneProjectWork
          ? sidebarRuntimeProjectSource.map(item => runtimeProjectUiId(item.project))
          : projects.map(project => project.id)
      ),
    [sidebarRuntimeProjectSource, projects, runtimeWork, standaloneProjectWork]
  )
  const standaloneLocalHarnessSessions = useMemo(
    () =>
      localHarnessSessions.filter(
        session => session.projectId === null || !allSidebarProjectIds.has(session.projectId)
      ),
    [allSidebarProjectIds, localHarnessSessions]
  )
  const localHarnessSessionsByProjectId = useMemo(() => {
    const sessionsByProjectId = new Map<number, LocalHarnessWorkbenchSession[]>()
    for (const session of localHarnessSessions) {
      if (session.projectId === null || !sidebarProjectIds.has(session.projectId)) continue
      const sessions = sessionsByProjectId.get(session.projectId) ?? []
      sessions.push(session)
      sessionsByProjectId.set(session.projectId, sessions)
    }
    return sessionsByProjectId
  }, [localHarnessSessions, sidebarProjectIds])
  const chatTaskItems = useMemo(
    () => getRuntimeChatSidebarTaskItems(chatWorkspaces),
    [chatWorkspaces]
  )
  const pinnedChats = withPins?.chats ?? chatWorkspaces
  const chatTaskItemsWithPinState = useMemo(() => {
    if (showOfflineDeviceItems) return getRuntimeChatSidebarTaskItems(pinnedChats)
    const online = pinnedChats.filter(workspace => !isRuntimeWorkspaceOffline(workspace, devices))
    return getRuntimeChatSidebarTaskItems(
      online.length === pinnedChats.length ? pinnedChats : online
    )
  }, [pinnedChats, devices, showOfflineDeviceItems])
  const readCollapsibleKeys = useMemo(
    () => createCollapseReader(allSidebarRuntimeProjects, chatTaskItems),
    [allSidebarRuntimeProjects, chatTaskItems]
  )
  const selectedTaskKey = currentRuntimeTask && getRuntimeTaskReminderKey(currentRuntimeTask)
  const { collapsedReadTaskKeys, collapseReadConversations, expandReadConversations } =
    useCollapsedReadConversations(
      storageScope,
      readCollapsibleKeys,
      visibleUnreadRuntimeTaskKeys,
      selectedTaskKey
    )
  const regularChatTaskItems = useMemo(
    () => regularSidebarTasks(chatTaskItemsWithPinState, collapsedReadTaskKeys),
    [chatTaskItemsWithPinState, collapsedReadTaskKeys]
  )
  const pinnedTaskItems = useMemo(() => {
    const projectTasks = sidebarRuntimeProjects.flatMap(projectWork =>
      groupSidebarTasksByPin(
        getRuntimeSidebarTaskItems(projectWork.deviceWorkspaces)
      ).pinnedItems.map(item => ({ ...item, projectWork }))
    )
    const chatTasks = groupSidebarTasksByPin(chatTaskItemsWithPinState).pinnedItems.map(item => ({
      ...item,
      projectWork: null,
    }))
    return [...projectTasks, ...chatTasks].sort(
      (left, right) =>
        (left.task.pinnedOrder ?? Number.MAX_SAFE_INTEGER) -
        (right.task.pinnedOrder ?? Number.MAX_SAFE_INTEGER)
    )
  }, [chatTaskItemsWithPinState, sidebarRuntimeProjects])
  const visiblePinnedTaskItems = useMemo(
    () =>
      !collapsedReadTaskKeys.size
        ? pinnedTaskItems
        : pinnedTaskItems.filter(
            ({ workspace, task }) =>
              !collapsedReadTaskKeys.has(getRuntimeTaskReminderItemKey(workspace, task))
          ),
    [collapsedReadTaskKeys, pinnedTaskItems]
  )

  return {
    sidebarStateDeviceId,
    sidebarRuntimeProjectSource,
    allSidebarRuntimeProjects,
    sidebarRuntimeProjects,
    sidebarStatusProjects,
    sidebarProjects,
    visibleExpandedProjectIds,
    runtimeWorkByProjectId,
    pinnedProjects,
    regularSortableProjects,
    projectGroups,
    standaloneLocalHarnessSessions,
    localHarnessSessionsByProjectId,
    chatTaskItems,
    chatTaskItemsWithPinState,
    collapsedReadTaskKeys,
    collapseReadConversations,
    expandReadConversations,
    regularChatTaskItems,
    pinnedTaskItems,
    visiblePinnedTaskItems,
  }
}

function createCollapseReader(projects: RuntimeProjectWork[], chats: RuntimeSidebarTaskItem[]) {
  let cached: ReadonlySet<string> | undefined
  return () => {
    if (cached) return cached
    const keys = new Set<string>()
    const waiting = new Set<string>()
    function collect(deviceId: string, task: RuntimeTaskSummary) {
      const key = getRuntimeTaskReminderKey({ deviceId, taskId: task.taskId })
      keys.add(key)
      if (isRuntimeTaskWaiting(task)) waiting.add(key)
    }
    for (const project of projects) {
      for (const workspace of project.deviceWorkspaces) {
        for (const task of workspace.tasks) {
          if (isRuntimeSidebarTaskVisible(task)) collect(workspace.deviceId, task)
        }
      }
    }
    for (const { workspace, task } of chats) collect(workspace.deviceId, task)
    // A waiting occurrence keeps every copy of the conversation visible.
    for (const key of waiting) keys.delete(key)
    cached = keys
    return keys
  }
}
