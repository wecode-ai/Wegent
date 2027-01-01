import {
  getListedIssueIndex,
  createRunningIssueIndex,
  type ProjectIssueKeys,
} from '@/features/notifications/projectIssueMembership'
import {
  createRuntimeTaskReminderSource,
  EMPTY_RUNTIME_TASK_REMINDERS,
  projectRuntimeTaskReminders,
  type RuntimeTaskUnreadKeySource,
} from './runtimeTaskReminderSource'
import { useResolvedAppPreferences } from '@/features/app-preferences/useAppPreferencesState'
import { useCallback, useContext, useMemo, useState, useSyncExternalStore } from 'react'
import type { AppPreferences } from '@/desktop/appPreferences'
import { createActiveNotificationPreferencesStore } from '@/features/notifications/notificationPreferences'
import type {
  DeviceInfo,
  RuntimeDeviceWorkspace,
  RuntimeProjectWork,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  RuntimeWorkListResponse,
} from '@/types/api'
import {
  getRuntimeTaskAddress,
  getRuntimeTaskWorkspaceTitle,
  isRuntimeChatWorkspace,
  isRuntimeSidebarTaskVisible,
} from '@/components/layout/runtimeTaskSidebarHelpers'
import { useProjectDeviceFilter } from '@/features/cloud-devices/useProjectDeviceVisibility'
import {
  getDesktopSidebarStorageScope,
  useOfflineDeviceItems,
} from '@/components/layout/desktopSidebarPreferences'
import { isRuntimeWorkspaceOffline } from '@/components/layout/sidebarDeviceGroups'
import { haveDevicesChangedForRuntimeWork } from './workbenchCloudStatus'
import { useStandInMessageReminders } from './useStandInMessageReminders'
import { getRuntimeTaskLifecycleKey as getRuntimeTaskReminderKey } from './runtimeTaskLifecycle/RuntimeTaskMachine'
import { useUnlistedStandInTasks } from '@/features/notifications/useUnlistedStandInTasks'
import type { WorkbenchServices } from './workbenchServices'
import { RuntimeTaskRemindersContext, WorkbenchSidebarRemindersContext } from './workbenchContexts'
import type {
  RuntimeTaskLifecycleStore,
  RuntimeTaskLifecycleStoreSnapshot,
} from './runtimeTaskLifecycle'

import type { RuntimeTaskReminderItem } from './runtimeTaskLifecycle/types'
export type { RuntimeTaskReminderItem } from './runtimeTaskLifecycle/types'

export interface RuntimeTaskReminderState {
  runningProjectIssues?: ProjectIssueKeys
  unreadKeySource?: RuntimeTaskUnreadKeySource
  unreadMessageCounts?: ReadonlyMap<string, number>
  unreadTaskKeys: ReadonlySet<string>
  unreadCount: number
  hasRunningTasks: boolean
  preferences: AppPreferences
  markRuntimeTaskRead: (address: RuntimeTaskAddress) => void
  items: RuntimeTaskReminderItem[]
}

export { EMPTY_RUNTIME_TASK_REMINDERS }

export function useWorkbenchTaskReminders(): RuntimeTaskReminderState {
  return useContext(RuntimeTaskRemindersContext) ?? EMPTY_RUNTIME_TASK_REMINDERS
}

export type SidebarUnread = Record<'task' | 'assistant', { count: number; markAllRead: () => void }>

const emptyUnread = { count: 0, markAllRead: () => {} }
const emptySidebar = {
  ...EMPTY_RUNTIME_TASK_REMINDERS,
  unreadByView: { task: emptyUnread, assistant: emptyUnread },
}

export function useWorkbenchSidebarReminders() {
  return useContext(WorkbenchSidebarRemindersContext) ?? emptySidebar
}

export { getRuntimeTaskReminderKey }

export function getRuntimeTaskReminderItemKey(
  workspace: RuntimeDeviceWorkspace,
  task: RuntimeTaskSummary
): string {
  return getRuntimeTaskReminderKey(getRuntimeTaskAddress(workspace, task))
}

// Keep notification rows unique without discarding alternative locations in the sidebar.
function indexRuntimeTaskReminderItems(runtimeWork: RuntimeWorkListResponse | null | undefined) {
  const rows = new Map<string, RuntimeTaskReminderItem>()
  const projects = new Map<RuntimeDeviceWorkspace, RuntimeProjectWork>()
  const aliases = new Map<string, RuntimeDeviceWorkspace[]>()
  function addWorkspace(workspace: RuntimeDeviceWorkspace, project?: RuntimeProjectWork) {
    if (project) projects.set(workspace, project)
    for (const task of workspace.tasks) {
      const address = getRuntimeTaskAddress(workspace, task)
      const key = getRuntimeTaskReminderKey(address)
      if (rows.has(key)) {
        if (isRuntimeSidebarTaskVisible(task)) {
          const placements = aliases.get(key) ?? []
          placements.push(workspace)
          aliases.set(key, placements)
        }
        continue
      }
      rows.set(key, {
        key,
        address,
        task,
        workspace,
        projectName:
          (project ? project.project.name : workspace.label) ||
          getRuntimeTaskWorkspaceTitle(workspace),
      })
    }
  }
  for (const project of runtimeWork?.projects ?? []) {
    for (const workspace of project.deviceWorkspaces) addWorkspace(workspace, project)
  }
  for (const workspace of runtimeWork?.chats ?? []) addWorkspace(workspace)
  return { rows, projects, aliases }
}

const EMPTY_DEVICES: DeviceInfo[] = []

function useSidebarTaskAddress(
  inventory: ReturnType<typeof indexRuntimeTaskReminderItems>,
  devices: DeviceInfo[] = EMPTY_DEVICES,
  userId?: number
) {
  const filter = useProjectDeviceFilter(devices)
  const { showOfflineDeviceItems } = useOfflineDeviceItems(getDesktopSidebarStorageScope(userId))
  const onlineFilter = showOfflineDeviceItems ? null : devices
  return useMemo(() => {
    const { rows, projects, aliases } = inventory
    const visible = (workspace: RuntimeDeviceWorkspace) => {
      if (onlineFilter && isRuntimeWorkspaceOffline(workspace, onlineFilter)) return false
      const project = projects.get(workspace)
      return project ? !filter || filter.visible(project) : isRuntimeChatWorkspace(workspace)
    }
    return (key: string) => {
      const row = rows.get(key)
      if (!row) return
      if (
        (isRuntimeSidebarTaskVisible(row.task) && visible(row.workspace)) ||
        aliases.get(key)?.some(visible)
      )
        return row.address
    }
  }, [filter, inventory, onlineFilter])
}

export function collectRuntimeTaskReminderItems(
  runtimeWork: RuntimeWorkListResponse | null | undefined
): RuntimeTaskReminderItem[] {
  return Array.from(indexRuntimeTaskReminderItems(runtimeWork).rows.values())
}

export function useRuntimeTaskReminders({
  cloudInventoryReady = true,
  runtimeWork,
  devices,
  userId,
  lifecycleStore,
  lifecycleSnapshot,
  services,
  publish,
}: {
  cloudInventoryReady?: boolean
  runtimeWork: RuntimeWorkListResponse | null | undefined
  devices?: DeviceInfo[]
  userId?: number
  lifecycleStore: RuntimeTaskLifecycleStore
  lifecycleSnapshot: RuntimeTaskLifecycleStoreSnapshot
  services?: WorkbenchServices
  publish?: (reminders: RuntimeTaskReminderState) => void
}) {
  const [notificationPreferencesStore] = useState(createActiveNotificationPreferencesStore)
  const { preferences } = useResolvedAppPreferences()
  const notificationPreferences = useSyncExternalStore(
    notificationPreferencesStore.subscribe,
    notificationPreferencesStore.getSnapshot
  )

  const { inventory, sidebarItems, listedIssues } = useMemo(() => {
    const inventory = indexRuntimeTaskReminderItems(runtimeWork)
    const { rows } = inventory
    return {
      inventory,
      sidebarItems: Array.from(rows.values()),
      listedIssues: getListedIssueIndex(runtimeWork, rows),
    }
  }, [runtimeWork])
  const [routeDevices, setRouteDevices] = useState(devices)
  if (
    devices !== routeDevices &&
    (!devices || !routeDevices || haveDevicesChangedForRuntimeWork(routeDevices, devices))
  ) {
    setRouteDevices(devices)
  }
  const sidebarAddress = useSidebarTaskAddress(inventory, routeDevices, userId)
  const {
    rows: listedItems,
    loaded,
    pendingIdentityKeys,
  } = useUnlistedStandInTasks(sidebarItems, lifecycleSnapshot, lifecycleStore, services?.standInApi)
  const interactions = useSyncExternalStore(
    lifecycleStore.subscribe,
    lifecycleStore.getPendingInteractions
  )
  const index = useMemo(() => createRunningIssueIndex(), [])
  const runningProjectIssues = useMemo(
    () => index(listedIssues, loaded, lifecycleSnapshot.tasks, interactions),
    [index, listedIssues, loaded, lifecycleSnapshot.tasks, interactions]
  )
  const items = useMemo(() => {
    if (!interactions.size) return listedItems
    const visible = new Set(listedItems.map(item => item.key))
    const unlisted = [...interactions.values()].flatMap(snapshot => {
      if (visible.has(snapshot.key) || !snapshot.interactionStatus || !snapshot.task) return []
      return [
        {
          key: snapshot.key,
          address: snapshot.address,
          task: snapshot.task,
          lifecycle: snapshot,
          workspace: {
            deviceId: snapshot.address.deviceId,
            available: true,
            workspacePath: snapshot.task.workspacePath,
            tasks: [snapshot.task],
          },
          projectName: '',
        },
      ]
    })
    return unlisted.length ? [...listedItems, ...unlisted] : listedItems
  }, [listedItems, interactions])
  const { unreadMessageCounts, standInUnreadCount, markAllStandInRead } =
    useStandInMessageReminders(
      items,
      lifecycleStore,
      notificationPreferences,
      routeDevices,
      userId,
      services,
      runtimeWork != null,
      pendingIdentityKeys,
      cloudInventoryReady
    )
  const source = useMemo(() => createRuntimeTaskReminderSource(lifecycleStore), [lifecycleStore])
  const subscribe = useCallback(
    (listener: () => void) =>
      source.subscribe(listener, {
        items,
        listedItems,
        sidebarAddress,
        notificationPreferences,
        unreadMessageCounts,
        runningProjectIssues,
        preferences,
        publish,
      }),
    [
      source,
      items,
      listedItems,
      sidebarAddress,
      notificationPreferences,
      unreadMessageCounts,
      runningProjectIssues,
      preferences,
      publish,
    ]
  )
  const { unreadTaskKeys, taskUnreadCount } = useSyncExternalStore(
    subscribe,
    source.getUnreadSnapshot
  )
  const unreadByView = useMemo<SidebarUnread>(
    () => ({
      task: { count: taskUnreadCount, markAllRead: source.markAllSidebarTasksRead },
      assistant: { count: standInUnreadCount, markAllRead: markAllStandInRead },
    }),
    [taskUnreadCount, source, standInUnreadCount, markAllStandInRead]
  )
  const hasRunningTasks = lifecycleSnapshot.runningTaskKeys.size > 0
  return useMemo(
    () => ({
      ...projectRuntimeTaskReminders({
        unreadTaskKeys,
        unreadMessageCounts,
        hasRunningTasks,
        runningProjectIssues,
        preferences,
        items,
        markRuntimeTaskRead: source.markRuntimeTaskRead,
      }),
      unreadByView,
      unreadKeySource: source,
    }),
    [
      unreadByView,
      unreadTaskKeys,
      unreadMessageCounts,
      hasRunningTasks,
      runningProjectIssues,
      preferences,
      items,
      source,
    ]
  )
}
