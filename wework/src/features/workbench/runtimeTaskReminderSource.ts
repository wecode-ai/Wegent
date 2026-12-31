import type { WeworkNotificationPreferences } from '@/api/notifications'
import { defaultAppPreferences, type AppPreferences } from '@/desktop/appPreferences'
import type { RuntimeTaskAddress } from '@/types/api'
import { isMainWindowFocused, subscribeMainWindowFocus } from '@/desktop/windowFocus'
import { standInOrigin } from '@/features/notifications/standInNotifications'
import { suppressesRuntimeTaskCompletionReminder } from '@/lib/runtime-task-visibility'
import type { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle'
import type { RuntimeTaskReminderItem, RuntimeTaskReminderState } from './runtimeTaskReminders'
import { isStandInIdentity } from './useStandInMessageReminders'
import {
  getRuntimeTaskNotificationText,
  runtimeTaskNotificationCategory,
} from './runtimeTaskNotificationContent'
import { sendSystemNotification } from './runtimeTaskSystemNotifications'

interface Input {
  sidebarAddress: (key: string) => RuntimeTaskAddress | undefined
  runningProjectIssues?: RuntimeTaskReminderState['runningProjectIssues']
  items: RuntimeTaskReminderItem[]
  listedItems: RuntimeTaskReminderItem[]
  notificationPreferences: WeworkNotificationPreferences
  unreadMessageCounts: ReadonlyMap<string, number>
  preferences: AppPreferences
  publish?: (reminders: RuntimeTaskReminderState) => void
}

export interface RuntimeTaskUnreadKeySource {
  getSnapshot: () => ReadonlySet<string>
  subscribeKeyChanges: (listener: (keys: ReadonlySet<string>) => void) => () => void
}

export const EMPTY_RUNTIME_TASK_REMINDERS: RuntimeTaskReminderState = {
  unreadTaskKeys: new Set<string>(),
  unreadCount: 0,
  hasRunningTasks: false,
  preferences: defaultAppPreferences,
  markRuntimeTaskRead: () => {},
  items: [],
}

export function projectRuntimeTaskReminders(
  input: Pick<
    RuntimeTaskReminderState,
    | 'unreadTaskKeys'
    | 'unreadMessageCounts'
    | 'hasRunningTasks'
    | 'runningProjectIssues'
    | 'preferences'
    | 'items'
    | 'markRuntimeTaskRead'
  >
): RuntimeTaskReminderState {
  return {
    ...input,
    unreadCount: [...input.unreadTaskKeys].reduce(
      (total, key) => total + (input.unreadMessageCounts?.get(key) ?? 1),
      0
    ),
  }
}

const reminderItemIndexes = new WeakMap<
  RuntimeTaskReminderItem[],
  Map<string, RuntimeTaskReminderItem>
>()

export function reminderItemsByKey(items: RuntimeTaskReminderItem[]) {
  let index = reminderItemIndexes.get(items)
  if (!index) {
    index = new Map(items.map(item => [item.key, item]))
    reminderItemIndexes.set(items, index)
  }
  return index
}

function notificationIdentity(item: RuntimeTaskReminderItem): string {
  return `${item.task.taskId}\0${item.address.workspacePath ?? item.workspace.workspacePath ?? ''}`
}

function reportsToStandIn(task: RuntimeTaskReminderItem['task']): boolean {
  const execution = task.runtimeHandle?.executionRequest as
    | { standInReportTo?: { taskId?: unknown } }
    | undefined
  return typeof execution?.standInReportTo?.taskId === 'string'
}

/** Canonical read markers, delivery de-duplication and visible unread keys share one owner. */
export function createRuntimeTaskReminderSource(store: RuntimeTaskLifecycleStore) {
  let input: Input | undefined
  const markRuntimeTaskRead = (address: RuntimeTaskAddress) => store.markRead(address)
  let snapshot = { ...EMPTY_RUNTIME_TASK_REMINDERS, markRuntimeTaskRead }
  let unreadSnapshot = { unreadTaskKeys: snapshot.unreadTaskKeys, taskUnreadCount: 0 }
  let observedMembership: Input['sidebarAddress'] | undefined
  const unreadSidebarTasks = new Map<string, RuntimeTaskAddress>()
  let previousUnread: ReadonlySet<string> = new Set()
  const notified = new Set<string>()
  const awaitingMetadata = new Map<string, WeworkNotificationPreferences>()
  const listeners = new Set<() => void>()
  const unreadKeyListeners = new Set<(keys: ReadonlySet<string>) => void>()
  let stopStore: (() => void) | undefined
  let stopFocus: (() => void) | undefined
  let generation = 0
  let observation = 0
  let reconciling = false
  let pending = false
  function suppressesCompletionReminder(item: RuntimeTaskReminderItem): boolean {
    const latestTask = store.getTask(item.address)?.task
    return (
      suppressesRuntimeTaskCompletionReminder(item.task) ||
      (latestTask != null && suppressesRuntimeTaskCompletionReminder(latestTask))
    )
  }
  function hasStandInReport(item: RuntimeTaskReminderItem): boolean {
    const latestTask = store.getTask(item.address)?.task
    return reportsToStandIn(item.task) || (latestTask != null && reportsToStandIn(latestTask))
  }
  function deliver(item: RuntimeTaskReminderItem) {
    const epoch = generation
    if (globalThis.localStorage?.getItem('wework:debug-runtime') === '1')
      console.info('[Wework] Runtime task reminder system-notification-send', {
        key: item.key.replace(/\0/g, '::'),
        taskId: item.task.taskId,
        title: item.task.title,
      })
    void getRuntimeTaskNotificationText(item)
      .then(notification => {
        if (
          epoch !== generation ||
          !listeners.size ||
          suppressesCompletionReminder(item) ||
          hasStandInReport(item) ||
          !input?.notificationPreferences[runtimeTaskNotificationCategory(item)].system
        )
          return
        return sendSystemNotification({ ...notification, address: item.address })
      })
      .catch(error => console.warn('[Wework] Failed to send runtime task notification', error))
  }
  function publishSnapshot(
    current: Input,
    unreadTaskKeys: ReadonlySet<string>,
    changedUnreadKeys: ReadonlySet<string>,
    taskUnreadCount: number
  ) {
    const { unreadMessageCounts, items, preferences, runningProjectIssues } = current
    const hasRunningTasks = store.getSidebarSnapshot().runningTaskKeys.size > 0
    const unreadChanged = unreadTaskKeys !== snapshot.unreadTaskKeys
    const sidebarChanged = unreadChanged || taskUnreadCount !== unreadSnapshot.taskUnreadCount
    if (sidebarChanged) unreadSnapshot = { unreadTaskKeys, taskUnreadCount }
    if (
      unreadChanged ||
      unreadMessageCounts !== snapshot.unreadMessageCounts ||
      items !== snapshot.items ||
      runningProjectIssues !== snapshot.runningProjectIssues ||
      preferences !== snapshot.preferences ||
      hasRunningTasks !== snapshot.hasRunningTasks
    ) {
      snapshot = projectRuntimeTaskReminders({
        unreadTaskKeys,
        unreadMessageCounts,
        hasRunningTasks,
        runningProjectIssues,
        preferences,
        items,
        markRuntimeTaskRead,
      })
      current.publish?.(snapshot)
    }
    if (unreadChanged) {
      for (const listener of unreadKeyListeners) listener(changedUnreadKeys)
    }
    if (sidebarChanged) for (const listener of listeners) listener()
  }
  function reconcile() {
    if (!input || !listeners.size) return
    if (reconciling) {
      pending = true
      return
    }
    reconciling = true
    try {
      do {
        pending = false
        const current = input
        const lifecycle = store.getSnapshot()
        const newlyUnread = [...lifecycle.unreadTaskKeys].filter(
          key => !previousUnread.has(key) && store.isNewlyUnread(key)
        )
        previousUnread = lifecycle.unreadTaskKeys
        for (const key of awaitingMetadata.keys())
          if (!lifecycle.unreadTaskKeys.has(key)) awaitingMetadata.delete(key)
        const focused = isMainWindowFocused()
        if (focused) awaitingMetadata.clear()
        const candidates = new Set([...newlyUnread, ...awaitingMetadata.keys()])
        const byKey =
          notified.size || candidates.size || lifecycle.unreadTaskKeys.size
            ? reminderItemsByKey(current.items)
            : undefined
        if (notified.size)
          for (const key of lifecycle.runningTaskKeys) {
            const item = byKey?.get(key)
            if (item) notified.delete(notificationIdentity(item))
          }
        if (!focused)
          for (const key of candidates) {
            const item = byKey?.get(key)
            if (!item) {
              if (!awaitingMetadata.has(key))
                awaitingMetadata.set(key, current.notificationPreferences)
              continue
            }
            const originalPreferences = awaitingMetadata.get(key)
            awaitingMetadata.delete(key)
            if (
              (originalPreferences &&
                !originalPreferences[runtimeTaskNotificationCategory(item)].system) ||
              isStandInIdentity(item) ||
              suppressesCompletionReminder(item) ||
              hasStandInReport(item) ||
              standInOrigin(item) ||
              !current.notificationPreferences[runtimeTaskNotificationCategory(item)].system ||
              item.lifecycle?.interactionStatus ||
              item.task.interactionStatus ||
              notified.has(notificationIdentity(item))
            )
              continue
            notified.add(notificationIdentity(item))
            deliver(item)
          }
        if (lifecycle.unreadTaskKeys.size)
          for (const key of lifecycle.unreadTaskKeys) {
            const item = byKey?.get(key)
            if (
              item &&
              !standInOrigin(item) &&
              !current.notificationPreferences[runtimeTaskNotificationCategory(item)].in_app
            )
              store.markRead(item.address)
          }
        const unreadKeys = store.getSnapshot().unreadTaskKeys
        const next = new Set<string>()
        if (unreadKeys.size)
          for (const key of unreadKeys) {
            const item = reminderItemsByKey(current.listedItems).get(key)
            if (
              item &&
              !isStandInIdentity(item) &&
              !suppressesCompletionReminder(item) &&
              (current.notificationPreferences[runtimeTaskNotificationCategory(item)].in_app ||
                standInOrigin(item))
            ) {
              next.add(item.key)
            }
          }
        for (const [key, count] of current.unreadMessageCounts) {
          if (count > 0) next.add(key)
        }
        const previous = snapshot.unreadTaskKeys
        const changedUnreadKeys = new Set<string>()
        // The badge and bulk read share the same addresses, including collapsed rows.
        const sameScope = observedMembership === current.sidebarAddress
        if (!sameScope) unreadSidebarTasks.clear()
        for (const key of next) {
          const added = !previous.has(key)
          if (added) changedUnreadKeys.add(key)
          if (added || !sameScope) {
            const address = current.sidebarAddress(key)
            if (address) unreadSidebarTasks.set(key, address)
          }
        }
        if (next.size !== previous.size || changedUnreadKeys.size) {
          for (const key of previous) {
            if (next.has(key)) continue
            changedUnreadKeys.add(key)
            unreadSidebarTasks.delete(key)
          }
        }
        observedMembership = current.sidebarAddress
        publishSnapshot(
          current,
          changedUnreadKeys.size ? next : previous,
          changedUnreadKeys,
          unreadSidebarTasks.size
        )
      } while (pending && listeners.size)
    } finally {
      reconciling = false
    }
  }
  return {
    getSnapshot: () => snapshot.unreadTaskKeys,
    getUnreadSnapshot: () => unreadSnapshot,
    subscribeKeyChanges(listener: (keys: ReadonlySet<string>) => void) {
      unreadKeyListeners.add(listener)
      return () => {
        unreadKeyListeners.delete(listener)
      }
    },
    markRuntimeTaskRead,
    markAllSidebarTasksRead: () => store.markManyRead(unreadSidebarTasks.values()),
    subscribe(listener: () => void, next: Input) {
      const previousPublisher = input?.publish
      const previousSnapshot = snapshot
      input = next
      const revision = ++observation
      listeners.add(listener)
      if (!stopStore) {
        stopStore = store.subscribe(reconcile)
        stopFocus = subscribeMainWindowFocus(reconcile)
      }
      reconcile()
      if (next.publish !== previousPublisher && snapshot === previousSnapshot)
        next.publish?.(snapshot)
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (listeners.size || revision !== observation) return
          generation += 1
          awaitingMetadata.clear()
          stopStore?.()
          stopStore = undefined
          stopFocus?.()
          stopFocus = undefined
        })
      }
    },
  }
}
