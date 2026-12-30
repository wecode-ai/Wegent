import {
  InvalidServiceInput,
  subscribeWorkbenchService,
  type ServiceRequest,
} from '@/desktop/workbenchService'
import type {
  createNotificationsApi,
  WeworkNotificationCategory,
  WeworkNotificationPreferenceCategory,
  WeworkNotificationChannel,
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
  savingPreference: boolean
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
    savingPreference: false,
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
  let writeRevision = 0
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
  const fetchPreferences = async (strict = false) => {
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

    const [next, taskIm] = await Promise.all([
      api.getPreferences(),
      runtimeApi.getImNotificationSettings().then(
        result => result.global.enabled,
        cause => {
          if (strict) throw cause
          console.error('[Wework] Failed to load task IM notification settings', cause)
          return undefined
        }
      ),
    ])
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
  function commit(next: WeworkNotificationPreferences, revision: number) {
    if (!listeners.size) return
    if (revision !== writeRevision) {
      throw new Error('Notification write superseded')
    }
    // Invalidate reads started before the server acknowledged the write.
    preferenceRequestId.current += 1
    setPreferences(next)
    cacheNotificationPreferences(accountKey, next)
  }
  async function updatePreference(
    preferenceCategory: WeworkNotificationPreferenceCategory,
    channel: WeworkNotificationChannel,
    enabled: boolean,
    signal?: AbortSignal
  ) {
    if (snapshot.savingPreference) throw new Error('Notification settings busy')
    const revision = ++writeRevision
    preferenceRequestId.current += 1
    publish({ savingPreference: true })
    try {
      await savePreference(preferenceCategory, channel, enabled, revision, signal)
    } catch (error) {
      if (signal?.aborted && listeners.size && revision === writeRevision) {
        void refreshPreferences()
        if (channel === 'in_app') void reload()
      }
      throw error
    } finally {
      if (revision === writeRevision) publish({ savingPreference: false })
    }
  }
  async function savePreference(
    preferenceCategory: WeworkNotificationPreferenceCategory,
    channel: WeworkNotificationChannel,
    enabled: boolean,
    revision: number,
    signal?: AbortSignal
  ) {
    if (preferenceCategory === 'tasks' && channel === 'im') {
      if (!runtimeApi) throw new Error('Task IM requires a connected account')
      const settings = await runtimeApi.updateGlobalImNotification(
        {
          enabled,
        },
        signal
      )
      const { preferences } = snapshot
      const next = {
        ...preferences,
        tasks: { ...preferences.tasks, im: settings.global.enabled },
      }
      commit(next, revision)
      return
    }
    if ((preferenceCategory === 'tasks' || preferenceCategory === 'stand_in') && !api) {
      const { preferences } = snapshot
      const next = {
        ...preferences,
        [preferenceCategory]: { ...preferences[preferenceCategory], [channel]: enabled },
      }
      commit(next, revision)
      return
    }
    if (!api) throw new Error('Account unavailable')
    const updated = await api.updatePreferences(
      {
        category: preferenceCategory,
        channel,
        enabled,
      },
      signal
    )
    const { preferences } = snapshot
    const next = {
      ...mergeNotificationPreferences({
        ...updated,
        stand_in: updated.stand_in ?? preferences.stand_in,
      }),
      tasks: { ...updated.tasks, im: preferences.tasks.im },
    }
    commit(next, revision)
    if (signal) {
      void reload()
      return
    }
    if (
      channel === 'in_app' &&
      !enabled &&
      (preferenceCategory === 'general' || preferenceCategory === 'collaboration')
    )
      await reload()
    else void reload()
  }
  let stopService: (() => void) | undefined
  async function service({ patch }: ServiceRequest, verify: () => Promise<void>) {
    if (snapshot.busy) throw new Error('Notification settings busy')
    if (!patch) await fetchPreferences(true)
    const channels = new Map<
      string,
      [WeworkNotificationPreferenceCategory, WeworkNotificationChannel]
    >()
    for (const category of ['tasks', 'stand_in', 'general', 'collaboration'] as const) {
      if (!api && category !== 'tasks' && category !== 'stand_in') continue
      for (const channel of ['in_app', 'system', 'im'] as const) {
        if (
          category === 'tasks' && channel === 'im'
            ? !runtimeApi
            : snapshot.preferences[category][channel] === null
        )
          continue
        channels.set(category + '.' + channel, [category, channel])
      }
    }
    if (patch) {
      const [key] = Object.keys(patch)
      const entry = channels.get(key)
      const enabled = patch[key]
      if (!entry || Object.keys(patch).length !== 1 || typeof enabled !== 'boolean')
        throw new InvalidServiceInput('Invalid notification channel')
      await verify()
      if (snapshot.busy || !listeners.size) throw new Error('Notification settings unavailable')
      await updatePreference(...entry, enabled, AbortSignal.timeout(7000))
    }
    const schema: Record<string, unknown> = {}
    const settings: Record<string, unknown> = {}
    for (const [key, [category, channel]] of channels) {
      schema[key] = {
        type: 'boolean',
        marksUnreadReadOnDisable:
          channel === 'in_app' && (category === 'general' || category === 'collaboration'),
      }
      settings[key] = snapshot.preferences[category][channel]
    }
    return { schema, settings }
  }
  return {
    updatePreference,
    getSnapshot: () => snapshot,
    refresh,
    reload,
    reloadAfterIssueRead,
    refreshPreferences,
    setInboxes,
    setError,
    setBusy,
    invalidateRequests,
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
        // Replacing a client within this account invalidates reads only.
        // A pending write still owns its acknowledgement and inbox refresh.
        if (!started && snapshot.savingPreference) publish({ savingPreference: false })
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
        stopService = subscribeWorkbenchService('notifications', service)
        pollTimer = setInterval(() => {
          if (!paused) void reload()
        }, 15000)
      }
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (listeners.size || observation !== revision) return
          invalidateRequests()
          writeRevision += 1
          preferenceRequestId.current += 1
          clearTimeout(preferenceTimer)
          clearInterval(pollTimer)
          stopService?.()
          started = false
        })
      }
    },
  }
}
