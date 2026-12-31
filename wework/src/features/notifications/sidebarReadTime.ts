import { useCallback, useMemo, useState } from 'react'
import { useDOMEvent } from '@wegent/collaboration/dom-events'

function storedTime(key: string) {
  try {
    const value = Number(localStorage.getItem(key))
    return Number.isSafeInteger(value) && value > 0 ? value : undefined
  } catch {
    return undefined
  }
}

// The account owns the provider. A read never changes the underlying queue or assignment.
export function useSidebarReadTime(accountKey: string, view: 'board' | 'pending') {
  const key = `wework.sidebar.read:${view}:${accountKey}`
  const [readAt, setReadAt] = useState(() => storedTime(key))
  useDOMEvent<StorageEvent>('window', 'storage', event => {
    if (event.key === key || event.key === null) setReadAt(storedTime(key))
  })
  const markAllRead = useCallback(() => {
    const now = Date.now()
    setReadAt(now)
    try {
      localStorage.setItem(key, String(now))
    } catch (error) {
      console.warn('[Wework] Failed to persist sidebar read time', error)
    }
  }, [key])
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
