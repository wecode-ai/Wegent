import {
  createRuntimeTaskReminderSource,
  EMPTY_RUNTIME_TASK_REMINDERS,
  projectRuntimeTaskReminders,
} from './runtimeTaskReminderSource'
import { createAppPreferencesStore } from '@/features/app-preferences/appPreferencesStore'
import { useCallback, useContext, useMemo, useState, useSyncExternalStore } from 'react'
import type { AppPreferences } from '@/desktop/appPreferences'
import { createActiveNotificationPreferencesStore } from '@/features/notifications/notificationPreferences'
import type {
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
import { useUnlistedStandInTasks } from '@/features/notifications/useUnlistedStandInTasks'
import type { StandInExecutorApi } from '@/api/standIn'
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

export function useWorkbenchSidebarReminders() {
  return useContext(WorkbenchSidebarRemindersContext) ?? EMPTY_RUNTIME_TASK_REMINDERS
}

export function getRuntimeTaskReminderKey(
  address: Pick<RuntimeTaskAddress, 'deviceId' | 'taskId'>
): string {
  return `${address.deviceId}\0${address.taskId}`
}

export function getRuntimeTaskReminderItemKey(
  workspace: RuntimeDeviceWorkspace,
  task: RuntimeTaskSummary
): string {
  return getRuntimeTaskReminderKey({ deviceId: workspace.deviceId, taskId: task.taskId })
}

export function collectRuntimeTaskReminderItems(
  runtimeWork: RuntimeWorkListResponse | null | undefined
): RuntimeTaskReminderItem[] {
  if (!runtimeWork) return []

  const items: RuntimeTaskReminderItem[] = []
  const seen = new Set<string>()
  function append(workspace: RuntimeDeviceWorkspace, label: string | null | undefined) {
    let projectName = label || undefined
    for (const task of workspace.tasks) {
      const key = getRuntimeTaskReminderItemKey(workspace, task)
      if (seen.has(key)) continue
      seen.add(key)
      projectName ??= getRuntimeTaskWorkspaceTitle(workspace)
      items.push({
        key,
        address: getRuntimeTaskAddress(workspace, task),
        task,
        workspace,
        projectName,
      })
    }
  }
  for (const projectWork of runtimeWork.projects) {
    for (const workspace of projectWork.deviceWorkspaces) {
      append(workspace, projectWork.project.name)
    }
  }
  for (const workspace of runtimeWork.chats) append(workspace, workspace.label)
  return items
}

export function useRuntimeTaskReminders({
  runtimeWork,
  lifecycleStore,
  lifecycleSnapshot,
  standInApi,
  runtimeApi,
  publish,
}: {
  runtimeWork: RuntimeWorkListResponse | null | undefined
  lifecycleStore: RuntimeTaskLifecycleStore
  lifecycleSnapshot: RuntimeTaskLifecycleStoreSnapshot
  standInApi?: StandInExecutorApi
  runtimeApi?: WorkbenchServices['runtimeWorkApi']
  publish?: (reminders: RuntimeTaskReminderState) => void
}): RuntimeTaskReminderState {
  const [appPreferences] = useState(createAppPreferencesStore)
  const [notificationPreferencesStore] = useState(createActiveNotificationPreferencesStore)
  const { preferences } = useSyncExternalStore(appPreferences.subscribe, appPreferences.getSnapshot)
  const notificationPreferences = useSyncExternalStore(
    notificationPreferencesStore.subscribe,
    notificationPreferencesStore.getSnapshot
  )

  const sidebarItems = useMemo(() => collectRuntimeTaskReminderItems(runtimeWork), [runtimeWork])
  const listedItems = useUnlistedStandInTasks(sidebarItems, lifecycleSnapshot, standInApi)
  const items = useMemo(() => {
    const visible = new Set(listedItems.map(item => item.key))
    const unlisted = [...lifecycleSnapshot.tasks.values()].flatMap(snapshot => {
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
  }, [listedItems, lifecycleSnapshot.tasks])
  const unreadMessageCounts = useStandInMessageReminders(
    items,
    lifecycleStore,
    notificationPreferences,
    runtimeApi
  )
  const source = useMemo(() => createRuntimeTaskReminderSource(lifecycleStore), [lifecycleStore])
  const subscribe = useCallback(
    (listener: () => void) =>
      source.subscribe(listener, {
        items,
        listedItems,
        notificationPreferences,
        unreadMessageCounts,
        preferences,
        publish,
      }),
    [source, items, listedItems, notificationPreferences, unreadMessageCounts, preferences, publish]
  )
  const unreadTaskKeys = useSyncExternalStore(subscribe, source.getSnapshot)
  const hasRunningTasks = lifecycleSnapshot.runningTaskKeys.size > 0
  return useMemo(
    () =>
      projectRuntimeTaskReminders({
        unreadTaskKeys,
        unreadMessageCounts,
        hasRunningTasks,
        preferences,
        items,
        markRuntimeTaskRead: source.markRuntimeTaskRead,
      }),
    [unreadTaskKeys, unreadMessageCounts, hasRunningTasks, preferences, items, source]
  )
}
