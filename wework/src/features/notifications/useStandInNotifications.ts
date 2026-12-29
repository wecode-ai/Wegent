import { STAND_IN_RECORD_LIMIT } from './standInNotificationStorage'
import { createStandInNotificationSource } from './standInNotificationSource'
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import type { WeworkInbox } from '@/api/notifications'
import type { TaskSource } from './NotificationTaskSourceContext'
import { useStandInAssignmentTasks } from './useStandInAssignmentTasks'
import {
  mergeStandInNotifications,
  matchesStandInVersion,
  type StandInNotification,
} from './standInNotifications'

/** Read markers belong to this device; execution truth stays in the runtime. */
export function useStandInNotifications(
  inbox: WeworkInbox | null,
  source: TaskSource | null,
  accountKey: string,
  inAppEnabled: boolean,
  systemEnabled = false,
  userId: number | null = null
) {
  const { t } = useTranslation('common')
  const storageKey = `wework.stand-in-notifications:${accountKey}`
  const notificationSource = useMemo(
    () => createStandInNotificationSource(storageKey, accountKey),
    [storageKey, accountKey]
  )
  const assignments = useStandInAssignmentTasks(
    inbox,
    source,
    accountKey,
    inAppEnabled || systemEnabled
  )
  const items = useMemo<StandInNotification[]>(() => {
    const live = source?.items ?? []
    const tasks = assignments.items.length ? live.concat(assignments.items) : live
    return mergeStandInNotifications(inbox?.items ?? [], tasks).map(item => ({
      ...item,
      payload: {
        ...item.payload,
        standInLookupPending: !item.payload.standIn && assignments.pending,
        standInLookupError: !item.payload.standIn ? assignments.error : undefined,
      },
    }))
  }, [inbox, source?.items, assignments.items, assignments.pending, assignments.error])
  const trackedItems = useMemo(
    () =>
      items
        .filter(item => item.payload.standIn)
        .sort(
          (a, b) =>
            Date.parse(b.payload.standIn!.updatedAt) - Date.parse(a.payload.standIn!.updatedAt)
        )
        .slice(0, STAND_IN_RECORD_LIMIT),
    [items]
  )
  const subscribe = useCallback(
    (listener: () => void) =>
      notificationSource.subscribe(
        {
          inbox,
          userId,
          trackedItems,
          source,
          inAppEnabled,
          systemEnabled,
          message: status => t(`notifications.stand_in_${status}`),
        },
        listener
      ),
    [notificationSource, inbox, userId, trackedItems, source, inAppEnabled, systemEnabled, t]
  )
  const versions = useSyncExternalStore(
    subscribe,
    notificationSource.getSnapshot,
    notificationSource.getSnapshot
  )

  const alerts = useMemo(() => {
    // An unread cloud assignment already represents this result in the bell.
    const isUnread = (item: StandInNotification) => {
      if (!inAppEnabled || !item.read_at) return false
      const state = item.payload.standIn
      if (!state || !item.runtimeItem || state.status === 'running') return false
      const readVersion = versions[item.runtimeItem.key]?.version
      return readVersion == null
        ? Boolean(source?.unreadTaskKeys.has(item.runtimeItem.key) || state.status === 'waiting')
        : !matchesStandInVersion(readVersion, state)
    }
    return new Set(items.filter(isUnread))
  }, [items, inAppEnabled, versions, source?.unreadTaskKeys])
  return { items, alerts, markRead: notificationSource.markRead }
}
