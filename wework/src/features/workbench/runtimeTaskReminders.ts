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
import { createAppPreferencesStore } from '@/features/app-preferences/appPreferencesStore'
import { useCallback, useContext, useMemo, useState, useSyncExternalStore } from 'react'
import type { AppPreferences } from '@/desktop/appPreferences'
import { createActiveNotificationPreferencesStore } from '@/features/notifications/notificationPreferences'
import type {
  DeviceInfo,
  RuntimeDeviceWorkspace,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  RuntimeWorkListResponse,
} from '@/types/api'
import {
  getRuntimeTaskAddress,
  getRuntimeTaskWorkspaceTitle,
} from '@/components/layout/runtimeTaskSidebarHelpers'
import { useStandInMessageReminders } from './useStandInMessageReminders'
import { getRuntimeTaskLifecycleKey as getRuntimeTaskReminderKey } from './runtimeTaskLifecycle/RuntimeTaskMachine'
import { useUnlistedStandInTasks } from '@/features/notifications/useUnlistedStandInTasks'
import type { WorkbenchServices } from './workbenchServices'
import { RuntimeTaskRemindersContext, WorkbenchSidebarRemindersContext } from './workbenchContexts'
import type {
  RuntimeTaskLifecycleStore,
  RuntimeTaskLifecycleStoreSnapshot,
  RuntimeTaskLifecycleSnapshot,
} from './runtimeTaskLifecycle'

export interface RuntimeTaskReminderItem {
  key: string
  address: RuntimeTaskAddress
  task: RuntimeTaskSummary
  workspace: RuntimeDeviceWorkspace
  projectName: string
  lifecycle?: RuntimeTaskLifecycleSnapshot
}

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

const emptySidebar = { ...EMPTY_RUNTIME_TASK_REMINDERS, standInUnreadCount: 0 }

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

function indexRuntimeTaskReminderItems(runtimeWork: RuntimeWorkListResponse | null | undefined) {
  const items = new Map<string, RuntimeTaskReminderItem>()
  if (!runtimeWork) return items
  for (const projectWork of runtimeWork.projects) {
    for (const workspace of projectWork.deviceWorkspaces) {
      for (const task of workspace.tasks) {
        const address = getRuntimeTaskAddress(workspace, task)
        const key = getRuntimeTaskReminderKey(address)
        if (items.has(key)) continue
        items.set(key, {
          key,
          address,
          task,
          workspace,
          projectName: projectWork.project.name || getRuntimeTaskWorkspaceTitle(workspace),
        })
      }
    }
  }
  for (const workspace of runtimeWork.chats) {
    for (const task of workspace.tasks) {
      const address = getRuntimeTaskAddress(workspace, task)
      const key = getRuntimeTaskReminderKey(address)
      if (items.has(key)) continue
      items.set(key, {
        key,
        address,
        task,
        workspace,
        projectName: workspace.label || getRuntimeTaskWorkspaceTitle(workspace),
      })
    }
  }

  return items
}

export function collectRuntimeTaskReminderItems(
  runtimeWork: RuntimeWorkListResponse | null | undefined
): RuntimeTaskReminderItem[] {
  return Array.from(indexRuntimeTaskReminderItems(runtimeWork).values())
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
  const [appPreferences] = useState(createAppPreferencesStore)
  const [notificationPreferencesStore] = useState(createActiveNotificationPreferencesStore)
  const { preferences } = useSyncExternalStore(appPreferences.subscribe, appPreferences.getSnapshot)
  const notificationPreferences = useSyncExternalStore(
    notificationPreferencesStore.subscribe,
    notificationPreferencesStore.getSnapshot
  )

  const { sidebarItems, listedIssues } = useMemo(() => {
    const rows = indexRuntimeTaskReminderItems(runtimeWork)
    return {
      sidebarItems: Array.from(rows.values()),
      listedIssues: getListedIssueIndex(runtimeWork, rows),
    }
  }, [runtimeWork])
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
  const { unreadMessageCounts, standInUnreadCount } = useStandInMessageReminders(
    items,
    lifecycleStore,
    notificationPreferences,
    devices,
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
      notificationPreferences,
      unreadMessageCounts,
      runningProjectIssues,
      preferences,
      publish,
    ]
  )
  const unreadTaskKeys = useSyncExternalStore(subscribe, source.getSnapshot)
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
      standInUnreadCount,
      unreadKeySource: source,
    }),
    [
      standInUnreadCount,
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
