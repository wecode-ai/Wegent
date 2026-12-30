import { useMemo, useSyncExternalStore } from 'react'

export function sidebarPreferences<Data extends object>(
  prefix: string,
  empty: Data,
  decode: (raw: string | null) => Data
) {
  const listeners = new Map<string, Set<(raw: string, data: Data) => void>>()

  function createStore(key: string) {
    let snapshot: Data | null = null
    let last: string | null | undefined
    const refresh = () => {
      try {
        const raw = localStorage.getItem(key)
        if (raw !== last) {
          snapshot = decode(raw)
          last = raw
        }
      } catch {
        snapshot = null
        last = undefined
      }
    }
    refresh()
    return {
      read: () => snapshot,
      subscribe(notify: () => void) {
        const update = (event?: StorageEvent) => {
          if (event?.key && event.key !== key) return
          refresh()
          notify()
        }
        window.addEventListener('storage', update)
        const subscribers = listeners.get(key) ?? new Set<(raw: string, data: Data) => void>()
        listeners.set(key, subscribers)
        const publish = (raw: string, data: Data) => {
          last = raw
          snapshot = data
          notify()
        }
        subscribers.add(publish)
        update()
        return () => {
          window.removeEventListener('storage', update)
          subscribers.delete(publish)
          if (!subscribers.size) listeners.delete(key)
        }
      },
      write(edit: (data: Data) => void) {
        refresh()
        if (!snapshot) throw new Error('Sidebar preferences unavailable')
        const data = { ...snapshot }
        edit(data)
        const raw = JSON.stringify(data)
        localStorage.setItem(key, raw)
        for (const publish of listeners.get(key) ?? []) publish(raw, data)
      },
    }
  }

  const serverSnapshot = () => empty
  const inactive = { read: serverSnapshot, subscribe: () => () => {}, write: () => {} }

  return function useSidebarPreferences(scope: string | null) {
    const store = useMemo(() => (scope === null ? inactive : createStore(prefix + scope)), [scope])
    const snapshot = useSyncExternalStore(store.subscribe, store.read, serverSnapshot)
    return { snapshot, write: store.write }
  }
}
