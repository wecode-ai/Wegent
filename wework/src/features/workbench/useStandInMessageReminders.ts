import { createStandInChatDirectory } from './standInChatDirectory'
import { createStandInDirectChats } from './standInDirectChats'
import type { DeviceInfo } from '@/types/api'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { dequal } from 'dequal'
import type { RuntimeTaskReminderItem } from './runtimeTaskReminders'
import type { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle'
import type { WorkbenchServices } from './workbenchServices'
import type { WeworkNotificationPreferences } from '@/api/notifications'
import { isStandInIdentityTask } from '@/lib/runtime-task-visibility'
import {
  createStandInMessageReminderSource,
  type StandInMessageReminderIdentity,
} from './standInMessageReminderSource'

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
  >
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
  const directory = useMemo(
    () => createStandInChatDirectory(userId, standInApi, accountApi),
    [userId, standInApi, accountApi]
  )
  const direct = useMemo(() => {
    if (!routes.length || userId == null || !devices) return
    const chats = createStandInDirectChats<StandInMessageReminderIdentity>(devices, userId)
    const byKey = new Map<string, StandInMessageReminderIdentity>()
    for (const item of routes) if (chats.add(item)) byKey.set(item.key, item)
    return { ...chats, byKey }
  }, [routes, devices, userId])
  const observeDirectory = useCallback(
    (listener: () => void) => directory.subscribe(listener, direct, receipts),
    [directory, direct, receipts]
  )
  const standInUnreadCount = useSyncExternalStore(observeDirectory, directory.getSnapshot)
  return { unreadMessageCounts, standInUnreadCount }
}
