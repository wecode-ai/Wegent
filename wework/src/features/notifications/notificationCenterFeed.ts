import type {
  createNotificationsApi,
  WeworkNotificationCategory,
  WeworkNotificationPreferences,
  WeworkInbox,
} from '@/api/notifications'
import type { createRuntimeWorkApi } from '@/api/runtimeWork'
import { dequal } from 'dequal'
import {
  cacheNotificationPreferences,
  readCachedNotificationPreferences,
  mergeNotificationPreferences,
  migrateLegacyTaskSystemNotification,
} from './notificationPreferences'
interface Snapshot {
  preferences: WeworkNotificationPreferences
  inboxes: Record<WeworkNotificationCategory, WeworkInbox | null>
  error: string | null
  busy: boolean
}
type Change<T> = T | ((current: T) => T)
interface Input {
  api: ReturnType<typeof createNotificationsApi> | null
  runtimeApi: ReturnType<typeof createRuntimeWorkApi> | null
  paused: boolean
}
const CLOUD_CATEGORIES: WeworkNotificationCategory[] = ['collaboration', 'general']
const INBOX_PAGE_SIZE = 50
/** One account owns inbox reads, preferences and request invalidation. */
export function createNotificationCenterFeed(accountKey: string) {
  let snapshot: Snapshot = {
    preferences: readCachedNotificationPreferences(accountKey),
    inboxes: { collaboration: null, general: null },
    error: null,
    busy: false,
  }
  let api: Input['api'] = null
  let runtimeApi: Input['runtimeApi'] = null
  let paused = false
  let started = false
  let observation = 0
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let preferenceTimer: ReturnType<typeof setTimeout> | undefined
  const listeners = new Set<() => void>()
  const requestId = { current: 0 }
  let pendingRefresh: { id: number; promise: Promise<void> } | undefined
  const preferenceRequestId = { current: 0 }
  function publish(patch: Partial<Snapshot>) {
    snapshot = { ...snapshot, ...patch }
    for (const listener of listeners) listener()
  }
  const setPreferences = (change: Change<Snapshot['preferences']>) =>
    publish({ preferences: typeof change === 'function' ? change(snapshot.preferences) : change })
  const setInboxes = (change: Change<Snapshot['inboxes']>) =>
    publish({ inboxes: typeof change === 'function' ? change(snapshot.inboxes) : change })
  const setError = (error: Snapshot['error']) => {
    if (error !== snapshot.error) publish({ error })
  }
  const setBusy = (busy: boolean) => {
    if (busy !== snapshot.busy) publish({ busy })
  }
  const fetchPreferences = async () => {
    if (!listeners.size) return
    const id = ++preferenceRequestId.current
    try {
      await migrateLegacyTaskSystemNotification(accountKey, async () => {
        if (api) {
          await api.updatePreferences({
            category: 'tasks',
            channel: 'system',
            enabled: true,
          })
        }
        if (id !== preferenceRequestId.current || !listeners.size) {
          throw new Error('Stale notification preference migration')
        }
        const current = readCachedNotificationPreferences(accountKey)
        const migrated = {
          ...current,
          tasks: { ...current.tasks, system: true },
        }
        cacheNotificationPreferences(accountKey, migrated)
        setPreferences(migrated)
      })
    } catch (cause) {
      if (id !== preferenceRequestId.current) return
      console.error('[Wework] Failed to migrate legacy task notification setting', cause)
    }
    if (!api || !runtimeApi || id !== preferenceRequestId.current) return

    const next = await api.getPreferences()
    let taskIm: boolean | null | undefined
    try {
      const imSettings = await runtimeApi.getImNotificationSettings()
      taskIm = imSettings.global.enabled
    } catch (cause) {
      console.error('[Wework] Failed to load task IM notification settings', cause)
    }
    if (id !== preferenceRequestId.current) return
    setPreferences(current => {
      const merged = {
        ...mergeNotificationPreferences({ ...next, stand_in: next.stand_in ?? current.stand_in }),
        tasks: {
          ...next.tasks,
          im: taskIm === undefined ? current.tasks.im : taskIm,
        },
      }
      cacheNotificationPreferences(accountKey, merged)
      return merged
    })
  }
  const invalidateRequests = () => {
    requestId.current += 1
  }
  const refresh = () => {
    const client = api
    if (!client || !listeners.size) return Promise.resolve()
    if (pendingRefresh?.id === requestId.current) return pendingRefresh.promise
    const id = ++requestId.current
    const current = () => id === requestId.current && listeners.size > 0
    const promise = Promise.all(
      CLOUD_CATEGORIES.map(async cloudCategory => {
        try {
          const inbox = await client.list(0, cloudCategory)
          if (current() && !dequal(inbox, snapshot.inboxes[cloudCategory]))
            setInboxes(current => ({ ...current, [cloudCategory]: inbox }))
          return null
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause)
          if (current()) setError(message)
          return message
        }
      })
    )
      .then(errors => {
        if (current()) setError(errors.find(error => error !== null) ?? null)
      })
      .finally(() => {
        if (pendingRefresh?.id === id) pendingRefresh = undefined
      })
    pendingRefresh = { id, promise }
    return promise
  }
  const reload = () => {
    invalidateRequests()
    return refresh()
  }
  const reloadAfterIssueRead = (issueId: string) => {
    // The server consumed no notifications. Refresh if our local inbox may
    // still contain an unread entry (including a read on a different device).
    if (
      pendingRefresh ||
      CLOUD_CATEGORIES.some(category => {
        const inbox = snapshot.inboxes[category]
        if (!inbox || inbox.next_offset !== null || inbox.items.length > INBOX_PAGE_SIZE)
          return true
        let unread = 0
        for (const item of inbox.items) {
          if (item.read_at) continue
          if (item.payload.itemId === issueId || item.payload.issueId === issueId) return true
          unread += 1
        }
        // The list and count are separate queries and can disagree during a concurrent update.
        return unread !== inbox.unread_count
      })
    ) {
      return reload()
    }
    return Promise.resolve()
  }

  const refreshPreferences = async () => {
    const expected = preferenceRequestId.current + 1
    try {
      await fetchPreferences()
    } catch (cause) {
      if (expected === preferenceRequestId.current && listeners.size)
        setError(cause instanceof Error ? cause.message : String(cause))
    }
  }
  return {
    getSnapshot: () => snapshot,
    cachePreferences(preferences: WeworkNotificationPreferences) {
      if (listeners.size) cacheNotificationPreferences(accountKey, preferences)
    },
    refresh,
    reload,
    reloadAfterIssueRead,
    refreshPreferences,
    setPreferences,
    setInboxes,
    setError,
    setBusy,
    invalidateRequests,
    invalidatePreferences: () => {
      preferenceRequestId.current += 1
    },
    subscribe(listener: () => void, next: Input) {
      const revision = ++observation
      listeners.add(listener)
      const apiChanged = api !== next.api || runtimeApi !== next.runtimeApi
      const pauseChanged = paused !== next.paused
      if (apiChanged) invalidateRequests()
      api = next.api
      runtimeApi = next.runtimeApi
      paused = next.paused
      if (!started || apiChanged) {
        preferenceRequestId.current += 1
        clearTimeout(preferenceTimer)
        if (!started) {
          const current = readCachedNotificationPreferences(accountKey)
          setPreferences(current)
          cacheNotificationPreferences(accountKey, current)
        }
        preferenceTimer = setTimeout(() => {
          void refreshPreferences()
        }, 0)
      }
      if (!started || apiChanged || pauseChanged) void refresh()
      if (!started) {
        started = true
        pollTimer = setInterval(() => {
          if (!paused) void reload()
        }, 15000)
      }
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (listeners.size || observation !== revision) return
          invalidateRequests()
          preferenceRequestId.current += 1
          clearTimeout(preferenceTimer)
          clearInterval(pollTimer)
          started = false
        })
      }
    },
  }
}
