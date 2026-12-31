import { useCallback, useMemo, useState } from 'react'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import {
  commitLocalStorageValue,
  readCommittedLocalStorageValue,
} from '@/desktop/localStoragePersistence'

const sources = ['local', 'backend', 'independent', 'questions', 'issues'] as const
type ReadTimes = Partial<Record<(typeof sources)[number], number>>

// Compare each source with events it has actually shown, independent of the device clock.
function advance(current: ReadTimes, seen: ReadTimes): ReadTimes {
  let next = current
  for (const source of sources) {
    const time = seen[source]
    if (time != null && Number.isSafeInteger(time) && time > (next[source] ?? -1)) {
      if (next === current) next = { ...current }
      next[source] = time
    }
  }
  return next
}

function mergeStoredTimes(current: ReadTimes, raw: string | null): ReadTimes {
  try {
    return raw ? advance(current, JSON.parse(raw)) : current
  } catch {
    return current
  }
}

function cachedTimes(key: string): ReadTimes {
  try {
    return mergeStoredTimes({}, localStorage.getItem(key))
  } catch {
    return {}
  }
}

// The account owns the provider. A read never changes the underlying queue or assignment.
export function useSidebarReadTime(accountKey: string, view: 'board' | 'pending') {
  const key = `wework.sidebar.read:${view}:${accountKey}`
  const [readAt, setReadAt] = useState(() => cachedTimes(key))
  useDOMEvent<StorageEvent>('window', 'storage', event => {
    if (event.key !== key && event.key !== null) return
    const latest = cachedTimes(key)
    setReadAt(current => (event.newValue === null ? latest : advance(current, latest)))
  })
  const markAllRead = useCallback(
    async (seen: ReadTimes) => {
      const next = advance(readAt, seen)
      setReadAt(next)
      // Clear immediately, then serialize the read-modify-write across windows for this view.
      try {
        await navigator.locks.request(key, async () => {
          const merged = mergeStoredTimes(next, await readCommittedLocalStorageValue(key))
          if (merged !== next) setReadAt(current => advance(current, merged))
          return commitLocalStorageValue(key, JSON.stringify(merged))
        })
      } catch (error) {
        console.error('[Wework] Could not persist sidebar read times', error)
      }
    },
    [key, readAt]
  )
  return useMemo(() => ({ readAt, markAllRead }), [readAt, markAllRead])
}

// Both pending projections are ordered newest first. Equal timestamps belong to the read side.
export function countAfter<T>(
  items: readonly T[],
  readAt: number | undefined,
  time: (item: T) => number
) {
  if (readAt == null) return items.length
  let low = 0
  let high = items.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (time(items[mid]) > readAt) low = mid + 1
    else high = mid
  }
  return low
}
