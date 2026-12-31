import type { TFunction } from 'i18next'
import { disposeDesktopListener } from '@/desktop/disposeDesktopListener'
import { requestLocalExecutor, subscribeLocalExecutorEvents } from '@/desktop/localExecutor'
import { isElectronRuntime } from '@/lib/runtime-environment'

interface MissedSchedule {
  automationId: string
  name: string
  scheduledFor: string
  recordedAt: string
}

/** Every unread missed schedule, shown as one notice. */
export interface MissedSchedulesNotice {
  schedules: MissedSchedule[]
  recordedAt: string
}

/** Schedules belong to this device, so every account and window shares one read position. */
const READ_AT_KEY = 'wework.missed-schedules:read-at'

export function missedSchedulesCopy(
  t: TFunction<'common'>,
  { schedules }: MissedSchedulesNotice,
  locale: string
) {
  if (schedules.length > 1) {
    return {
      title: t('notifications.missed_schedules_title', { count: schedules.length }),
      body: t('notifications.missed_schedules_body', {
        names: new Intl.ListFormat(locale).format(schedules.map(({ name }) => name)),
      }),
    }
  }
  const [{ name, scheduledFor }] = schedules
  return {
    title: t('notifications.missed_schedule_title', { name }),
    body: t('notifications.missed_schedule_body', {
      time: new Intl.DateTimeFormat(locale, {
        month: 'long',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date(scheduledFor)),
    }),
  }
}

/** Follows recurring schedules that were skipped because Wework was not running. */
export function createMissedSchedulesSource() {
  let snapshot: MissedSchedulesNotice | null = null
  let generation = 0
  let stop: (() => void) | undefined
  const listeners = new Set<() => void>()

  function publish(next: MissedSchedulesNotice | null) {
    if (next === snapshot) return
    snapshot = next
    for (const listener of listeners) listener()
  }

  async function refresh() {
    const request = ++generation
    try {
      const saved = localStorage.getItem(READ_AT_KEY)
      const { since, items } = await requestLocalExecutor<{
        since: string
        items: MissedSchedule[]
      }>('runtime.automation_runs.missed', saved ? { since: saved } : {})
      if (request !== generation) return
      // The first position is this launch: older skipped runs stay in the run history only.
      if (!saved) localStorage.setItem(READ_AT_KEY, since)
      publish(items.length ? { schedules: items, recordedAt: items[0].recordedAt } : null)
    } catch (error) {
      console.warn('[Wework] Failed to load missed schedules', error)
    }
  }

  function start() {
    const onStorage = (event: StorageEvent) => {
      if (event.key === READ_AT_KEY) void refresh()
    }
    window.addEventListener('storage', onStorage)
    const events = subscribeLocalExecutorEvents(({ event }) => {
      if (event === 'runtime.automation_runs.missed' || event === 'executor.runtime_replaced') {
        void refresh()
      }
    })
    void refresh()
    return () => {
      generation += 1
      window.removeEventListener('storage', onStorage)
      void events.then(unlisten => disposeDesktopListener(unlisten, 'missed schedules'))
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (!stop && isElectronRuntime()) stop = start()
      return () => {
        listeners.delete(listener)
        if (listeners.size) return
        stop?.()
        stop = undefined
      }
    },
    markRead() {
      if (!snapshot) return
      localStorage.setItem(READ_AT_KEY, snapshot.recordedAt)
      publish(null)
      // Replaces a pending request that used the old position but may hold a newer miss.
      void refresh()
    },
  }
}
