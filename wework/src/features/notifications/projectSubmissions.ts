import { useCallback, useSyncExternalStore } from 'react'

export type ProjectSubmissions = ReturnType<typeof createProjectSubmissions>

// A pending row and its time-specific dismissal refer to the same submission.
export function createProjectSubmissions(inFlight: ReadonlySet<string>) {
  const busy = new Set<string>()
  const listeners = new Map<string, Set<() => void>>()
  const notify = (id: string) => listeners.get(id)?.forEach(listener => listener())
  return {
    has: (id: string) => busy.has(id),
    subscribe(id: string, listener: () => void) {
      const scoped = listeners.get(id) ?? new Set()
      listeners.set(id, scoped)
      scoped.add(listener)
      return () => {
        scoped.delete(listener)
        if (!scoped.size) listeners.delete(id)
      }
    },
    begin(id: string, dismissalId: string) {
      if (busy.has(id) || inFlight.has(dismissalId)) return
      busy.add(id)
      busy.add(dismissalId)
      notify(id)
      return () => {
        busy.delete(id)
        busy.delete(dismissalId)
        notify(id)
      }
    },
  }
}

const noop = () => {}
export function useProjectSubmitting(store?: ProjectSubmissions, id?: string) {
  const subscribe = useCallback(
    (listener: () => void) => (id && store ? store.subscribe(id, listener) : noop),
    [store, id]
  )
  const read = () => Boolean(id && store?.has(id))
  return useSyncExternalStore(subscribe, read, read)
}
