import { useCallback, useMemo, useState } from 'react'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import { saveInteractionState } from './interactionStorage'

const sources = ['local', 'backend', 'independent', 'questions', 'issues'] as const
type ReadTimes = Partial<Record<(typeof sources)[number], number>>

// Compare each source with events it has actually shown, independent of the device clock.
function advance(current: ReadTimes, seen: ReadTimes): ReadTimes {
  const next = { ...current }
  for (const source of sources) {
    const time = seen[source]
    if (time != null && Number.isSafeInteger(time) && time > (next[source] ?? -1)) {
      next[source] = time
    }
  }
  return next
}

function storedTimes(key: string): ReadTimes {
  try {
    return advance({}, JSON.parse(localStorage.getItem(key) ?? '{}'))
  } catch {
    return {}
  }
}

// The account owns the provider. A read never changes the underlying queue or assignment.
export function useSidebarReadTime(accountKey: string, view: 'board' | 'pending') {
  const key = `wework.sidebar.read:${view}:${accountKey}`
  const [readAt, setReadAt] = useState(() => storedTimes(key))
  useDOMEvent<StorageEvent>('window', 'storage', event => {
    if (event.key === key || event.key === null) setReadAt(storedTimes(key))
  })
  const markAllRead = useCallback(
    (seen: ReadTimes) => {
      const next = advance(readAt, seen)
      setReadAt(next)
      saveInteractionState(key, next)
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
