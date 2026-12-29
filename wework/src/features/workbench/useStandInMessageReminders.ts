import { haveDevicesChangedForRuntimeWork } from './workbenchCloudStatus'
import { WorkspaceTabPortalOwnerContext } from '@/components/topnav/workspaceTabPortalOwnership'
import { WorkspaceTabsSessionContext } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { createStandInChatDirectory } from './standInChatDirectory'
import { createStandInDirectChats } from './standInDirectChats'
import type { DeviceInfo } from '@/types/api'
import {
  createContext,
  useContext,
  useCallback,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react'
import { dequal } from 'dequal'
import type { RuntimeTaskReminderItem } from './runtimeTaskReminders'
import type { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle'
import type { WorkbenchServices } from './workbenchServices'
import type { WeworkNotificationPreferences } from '@/api/notifications'
import type { PendingIdentityKeys } from '@/features/notifications/unlistedStandInTasksSource'
import { isStandInIdentityTask } from '@/lib/runtime-task-visibility'
import {
  createStandInMessageReminderSource,
  type StandInMessageReminderIdentity,
} from './standInMessageReminderSource'

export const StandInDirectoryContext = createContext<ReturnType<
  typeof createStandInChatDirectory
> | null>(null)

export function useWindowStandInDirectory(
  receipts: RuntimeTaskLifecycleStore['messageReceipts'],
  userId: number | undefined,
  { standInApi, personalAssistantAccountApi }: Partial<WorkbenchServices>
) {
  const directory = useMemo(
    () => createStandInChatDirectory(userId, standInApi, personalAssistantAccountApi, receipts),
    [userId, standInApi, personalAssistantAccountApi, receipts]
  )
  // Keep the window's subscriptions alive across panel changes without rerendering the shell.
  return useSyncExternalStore(directory.subscribe, () => directory)
}

export function isStandInIdentity(item: RuntimeTaskReminderItem): boolean {
  return isStandInIdentityTask(item.task)
}

function sameRoute(item: StandInMessageReminderIdentity, previous: StandInMessageReminderIdentity) {
  return (
    item.key === previous.key &&
    item.address.deviceId === previous.address.deviceId &&
    item.task.taskId === previous.task.taskId &&
    item.task.runtimeHandle?.standInIdentityHistorical ===
      previous.task.runtimeHandle?.standInIdentityHistorical &&
    dequal(item.task.runtimeHandle?.origin, previous.task.runtimeHandle?.origin)
  )
}

/** Observe canonical messages, not task completion; native subagents stay internal. */
export function useStandInMessageReminders(
  items: RuntimeTaskReminderItem[],
  store: RuntimeTaskLifecycleStore,
  preferences: WeworkNotificationPreferences,
  devices: DeviceInfo[] | undefined,
  userId: number | undefined,
  services?: Partial<
    Pick<WorkbenchServices, 'runtimeWorkApi' | 'standInApi' | 'personalAssistantAccountApi'>
  >,
  inventoryReady = true,
  pendingIdentityKeys?: PendingIdentityKeys,
  cloudInventoryReady = true
) {
  const {
    runtimeWorkApi: runtimeApi,
    standInApi,
    personalAssistantAccountApi: accountApi,
  } = services ?? {}
  const receipts = store.messageReceipts
  const projected = useMemo<StandInMessageReminderIdentity[]>(
    () =>
      items.filter(isStandInIdentity).map(item => {
        const origin = item.task.runtimeHandle?.origin as { standInId?: unknown } | undefined
        return {
          key: item.key,
          address: item.address,
          task: { taskId: item.task.taskId, runtimeHandle: item.task.runtimeHandle },
          title: item.task.title,
          standInId: typeof origin?.standInId === 'string' ? origin.standInId : undefined,
          unread: item.lifecycle?.unread ?? false,
        }
      }),
    [items]
  )
  // Preserve the committed identity list through unrelated updates and suspended renders.
  const [identities, setIdentities] = useState(projected)
  const [routes, setRoutes] = useState(projected)
  if (!dequal(identities, projected)) {
    setIdentities(projected)
    // Titles and lifecycle read flags do not change the conversation selected by a role.
    if (
      routes.length !== projected.length ||
      !projected.every((item, i) => sameRoute(item, routes[i]))
    )
      setRoutes(projected)
  }
  const inApp = Boolean(preferences.stand_in.in_app)
  const system = Boolean(preferences.stand_in.system)
  const source = useMemo(
    () => createStandInMessageReminderSource(receipts, runtimeApi),
    [receipts, runtimeApi]
  )
  const subscribe = useCallback(
    (listener: () => void) => source.subscribe({ identities, inApp, system }, listener),
    [source, identities, inApp, system]
  )
  const unreadMessageCounts = useSyncExternalStore(
    subscribe,
    source.getSnapshot,
    source.getSnapshot
  )
  const shared = useContext(StandInDirectoryContext)
  const owner = useContext(WorkspaceTabPortalOwnerContext)
  const tabs = useContext(WorkspaceTabsSessionContext)
  const directory = useMemo(
    () =>
      shared?.receipts === receipts && shared.userId === userId
        ? shared
        : createStandInChatDirectory(userId, standInApi, accountApi, receipts),
    [shared, userId, standInApi, accountApi, receipts]
  )
  const [routeDevices, setRouteDevices] = useState(devices)
  if (
    devices !== routeDevices &&
    (!devices || !routeDevices || haveDevicesChangedForRuntimeWork(routeDevices, devices))
  ) {
    setRouteDevices(devices)
  }
  const direct = useMemo(() => {
    if (!inventoryReady || userId == null || !routeDevices) return
    const chats = createStandInDirectChats<StandInMessageReminderIdentity>(routeDevices, userId)
    const byKey = new Map<string, StandInMessageReminderIdentity>()
    for (const item of routes) if (chats.add(item)) byKey.set(item.key, item)
    return { ...chats, byKey, pendingIdentityKeys, cloudInventoryReady }
  }, [routes, routeDevices, userId, inventoryReady, pendingIdentityKeys, cloudInventoryReady])
  const observeDirectory = useCallback(
    (listener: () => void) => {
      const stop = directory.subscribe(listener)
      if (!direct) return stop
      if (!owner || !tabs || tabs.getSnapshot().activeTabId === owner) {
        directory.publishRoutes(direct)
        return stop
      }
      // A retained, inactive panel can receive a complete inventory before activation.
      // Publish that input once, then let the shared receipt subscription maintain it.
      const stopWaiting = tabs.subscribeSession(() => {
        if (tabs.getSnapshot().activeTabId !== owner) return
        stopWaiting()
        directory.publishRoutes(direct)
      })
      return () => {
        stopWaiting()
        stop()
      }
    },
    [directory, direct, owner, tabs]
  )
  const standInUnreadCount = useSyncExternalStore(observeDirectory, directory.getSnapshot)
  return { unreadMessageCounts, standInUnreadCount }
}
