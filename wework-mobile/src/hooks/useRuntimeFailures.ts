import { useCallback, useMemo, useReducer, useRef } from 'react'

export interface RuntimeFailureAction {
  id: string
  label: string
  error: string
  phoneOwned: boolean
  accessRevoked?: true
  retrying: boolean
  retry: () => Promise<unknown>
}

/** A failed read owns its retry; unrelated operations never share a queue. */
export function useRuntimeFailures() {
  const entries = useRef(new Map<string, RuntimeFailureAction>())
  const pending = useRef(new Map<string, symbol>())
  const [revision, refresh] = useReducer(value => value + 1, 0)
  // Expiring several conversations can remove many retries in a single event.
  // Keep synchronous ownership checks and materialize menu order once per render.
  const failures = useMemo(() => Array.from(entries.current.values()), [revision])
  const publish = useCallback((next: RuntimeFailureAction) => {
    entries.current.set(next.id, next)
    refresh()
  }, [])
  const reportFailure = useCallback(
    (failure: Omit<RuntimeFailureAction, 'retrying'>) => {
      const next = { ...failure, retrying: pending.current.has(failure.id) }
      // A transport error during reauthorization does not restore a revoked grant.
      if (entries.current.get(failure.id)?.accessRevoked) next.accessRevoked = true
      publish(next)
    },
    [publish]
  )
  const clearFailure = useCallback((id: string, expectedRetry?: RuntimeFailureAction['retry']) => {
    // A later failure can reuse the same menu ID with a different owner.
    if (expectedRetry && entries.current.get(id)?.retry !== expectedRetry) return
    pending.current.delete(id)
    if (entries.current.delete(id)) refresh()
  }, [])
  const clearRemoteFailures = useCallback(() => {
    const previousSize = entries.current.size
    for (const [id, item] of entries.current) {
      if (item.phoneOwned) continue
      pending.current.delete(id)
      entries.current.delete(id)
    }
    if (entries.current.size !== previousSize) refresh()
  }, [])
  const retryFailure = useCallback(
    async (failure: RuntimeFailureAction) => {
      // Validate the menu's entry and reserve synchronously, before React renders.
      if (entries.current.get(failure.id) !== failure || pending.current.has(failure.id)) return
      const attempt = Symbol(failure.id)
      pending.current.set(failure.id, attempt)
      publish({ ...failure, retrying: true })
      try {
        await failure.retry()
        // Only the operation owner can confirm recovery and clear the failure.
      } catch (cause) {
        if (pending.current.get(failure.id) !== attempt) return
        const item = entries.current.get(failure.id)
        if (item?.retry === failure.retry)
          publish({ ...item, error: cause instanceof Error ? cause.message : String(cause) })
      } finally {
        if (pending.current.get(failure.id) === attempt) {
          pending.current.delete(failure.id)
          const item = entries.current.get(failure.id)
          if (item) publish({ ...item, retrying: false })
        }
      }
    },
    [publish]
  )
  return { failures, reportFailure, clearFailure, clearRemoteFailures, retryFailure }
}
