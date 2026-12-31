import { syncNotificationUnreadCount } from '@/desktop/trayNavigation'
import { runtimeTaskNotificationCategory } from '@/features/workbench/runtimeTaskNotificationContent'
import { reminderItemsByKey } from '@/features/workbench/runtimeTaskReminderSource'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'
import { getDesktopWindowLabel } from '@/lib/runtime-environment'
import type { MissedSchedulesNotice } from './missedSchedules'
import type { TaskSource } from './NotificationTaskSourceContext'
import { standInOrigin, type StandInNotification } from './standInNotifications'

type Entry = RuntimeTaskReminderItem | StandInNotification | MissedSchedulesNotice
interface Input {
  items?: TaskSource['items']
  unreadTaskKeys?: TaskSource['unreadTaskKeys']
  unreadMessageCounts?: TaskSource['unreadMessageCounts']
  alerts: ReadonlySet<StandInNotification>
  missedSchedules?: MissedSchedulesNotice | null
  cloudUnreadCount: number
}

export function notificationTimestamp(item: Entry): number {
  if ('task' in item) {
    const value = item.task.completedAt ?? item.task.updatedAt ?? item.task.createdAt
    const timestamp = value == null ? 0 : new Date(value).getTime()
    return Number.isFinite(timestamp) ? timestamp : 0
  }
  if ('schedules' in item) return Date.parse(item.recordedAt)
  // The cloud inbox serializes UTC datetimes without a timezone suffix.
  const value = item.created_at
  const created = Date.parse(/(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? value : value + 'Z')
  const state = item.payload.standIn
  return state && state.status !== 'running'
    ? Math.max(created, Date.parse(state.updatedAt))
    : created
}

export function newestFirst(a: Entry, b: Entry) {
  return notificationTimestamp(b) - notificationTimestamp(a)
}

interface LocalInbox {
  items: Entry[]
  latest?: Entry
  unread: number
}

function sameInbox(a: LocalInbox, b: LocalInbox) {
  return (
    a.unread === b.unread &&
    a.items.length === b.items.length &&
    a.items.every((item, i) => item === b.items[i])
  )
}

function addUnread(inbox: LocalInbox, item: Entry, count = 1) {
  inbox.items.push(item)
  inbox.unread += count
  if (!inbox.latest || newestFirst(item, inbox.latest) < 0) inbox.latest = item
}

export function summarizeNotifications({
  items,
  unreadTaskKeys,
  unreadMessageCounts,
  alerts,
  missedSchedules,
  cloudUnreadCount,
}: Input) {
  const local: Record<'tasks' | 'stand_in', LocalInbox> = {
    tasks: { items: [], unread: 0 },
    stand_in: { items: [], unread: 0 },
  }
  if (items && unreadTaskKeys?.size) {
    const byKey = reminderItemsByKey(items)
    for (const key of unreadTaskKeys) {
      const item = byKey.get(key)
      // Issue results have their own versioned receipt in the assignment feed.
      if (!item || standInOrigin(item)) continue
      addUnread(local[runtimeTaskNotificationCategory(item)], item, unreadMessageCounts?.get(key))
    }
  }
  if (missedSchedules) addUnread(local.tasks, missedSchedules)
  for (const alert of alerts) addUnread(local.stand_in, alert)
  return { local, unreadCount: local.tasks.unread + local.stand_in.unread + cloudUnreadCount }
}

let badgeOwner: object | null = null

/** One live notification surface projects task and cloud feeds for the bell, list and native badge. */
export function createNotificationCenterSummary() {
  const owner = {}
  let snapshot = summarizeNotifications({
    alerts: new Set(),
    cloudUnreadCount: 0,
  })
  const listeners = new Set<() => void>()
  let observation = 0
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void, input: Input) {
      const revision = ++observation
      const previous = snapshot
      const next = summarizeNotifications(input)
      if (
        previous.unreadCount !== next.unreadCount ||
        !sameInbox(previous.local.tasks, next.local.tasks) ||
        !sameInbox(previous.local.stand_in, next.local.stand_in)
      )
        snapshot = next
      listeners.add(listener)
      if (
        getDesktopWindowLabel() === 'main' &&
        (badgeOwner !== owner || previous.unreadCount !== snapshot.unreadCount)
      ) {
        badgeOwner = owner
        syncNotificationUnreadCount(snapshot.unreadCount)
      }
      if (snapshot !== previous) for (const observer of listeners) observer()
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (listeners.size || revision !== observation || badgeOwner !== owner) return
          badgeOwner = null
          syncNotificationUnreadCount(0)
        })
      }
    },
  }
}
