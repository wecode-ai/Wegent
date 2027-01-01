import { useCallback, useSyncExternalStore } from 'react'

export type SubmittedComment = { draftKey: string; body: string }
export type ProjectSubmissions = ReturnType<typeof createProjectSubmissions>

// A pending row and its time-specific dismissal refer to the same submission.
export function createProjectSubmissions(inFlight: ReadonlySet<string>) {
  const busy = new Map<string, SubmittedComment | null>()
  const listeners = new Map<string, Set<() => void>>()
  const notify = (id: string) => listeners.get(id)?.forEach(listener => listener())
  return {
    read: (id: string) => busy.get(id),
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
    begin(id: string, dismissalId: string, message: SubmittedComment | null = null) {
      if (busy.has(id) || inFlight.has(dismissalId)) return
      busy.set(id, message)
      busy.set(dismissalId, null)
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
export function useProjectSubmissionState(store?: ProjectSubmissions, id?: string) {
  const subscribe = useCallback(
    (listener: () => void) => (id && store ? store.subscribe(id, listener) : noop),
    [store, id]
  )
  const read = () => (id ? store?.read(id) : undefined)
  return useSyncExternalStore(subscribe, read, read)
}

export function useProjectSubmitting(store?: ProjectSubmissions, id?: string) {
  return useProjectSubmissionState(store, id) !== undefined
}
