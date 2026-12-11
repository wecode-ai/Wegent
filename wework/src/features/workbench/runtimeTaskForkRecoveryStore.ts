import { createContext, useContext } from 'react'
import type { RuntimeTaskForkRequest } from '@/types/api'
import type { RuntimeTaskForkRecoveryError } from './useWorkbenchRuntimeTasks'

type RecoveryRequest = RuntimeTaskForkRecoveryError['request']

interface ForkRecovery {
  request: RecoveryRequest
  replyPreview?: string
  pending: boolean
}

interface RecoveryEntry {
  recovery: ForkRecovery
  turnId: string
  next?: RecoveryEntry
}

interface RecoveryQueue {
  first: RecoveryEntry
  last: RecoveryEntry
  turns: Set<string>
}

export function createRuntimeTaskForkRecoveryStore() {
  const queues = new Map<string, RecoveryQueue>()
  const listeners = new Map<string, Set<() => void>>()
  const publish = (scope: string) => listeners.get(scope)?.forEach(listener => listener())
  const read = (scope: string) => queues.get(scope)?.first.recovery ?? null

  const removeFirst = (scope: string, queue: RecoveryQueue) => {
    const { next, turnId } = queue.first
    if (next) {
      queue.first = next
      queue.turns.delete(turnId)
    } else {
      queues.delete(scope)
    }
    publish(scope)
  }

  return {
    read,
    subscribe(scope: string, listener: () => void) {
      const scopedListeners = listeners.get(scope) ?? new Set()
      listeners.set(scope, scopedListeners)
      scopedListeners.add(listener)
      return () => {
        scopedListeners.delete(listener)
        if (!scopedListeners.size) listeners.delete(scope)
      }
    },
    report(
      scope: string,
      attempt: RuntimeTaskForkRequest,
      request: RecoveryRequest,
      replyPreview?: string
    ) {
      const turnId = request.lastTurnId
      if (!turnId) return
      const recovery = { request, replyPreview, pending: false }
      const queue = queues.get(scope)
      // Only the confirmed head may refresh its token. Keep its position and reply identity.
      if (queue?.first.recovery.pending && queue.first.recovery.request === attempt) {
        queue.first.recovery = recovery
        publish(scope)
        return
      }
      if (queue?.turns.has(turnId)) return
      const entry = { recovery, turnId }
      if (queue) {
        queue.last.next = entry
        queue.last = entry
        queue.turns.add(turnId)
      } else {
        queues.set(scope, { first: entry, last: entry, turns: new Set([turnId]) })
        publish(scope)
      }
    },
    confirm(scope: string, recovery: ForkRecovery) {
      const first = queues.get(scope)?.first
      if (!first || first.recovery !== recovery || recovery.pending) return false
      first.recovery = { ...recovery, pending: true }
      publish(scope)
      return true
    },
    cancel(scope: string, recovery: ForkRecovery) {
      const queue = queues.get(scope)
      if (queue?.first.recovery === recovery && !recovery.pending) removeFirst(scope, queue)
    },
    settle(scope: string, request: RuntimeTaskForkRequest) {
      const queue = queues.get(scope)
      const recovery = queue?.first.recovery
      if (queue && recovery?.request === request && recovery.pending) removeFirst(scope, queue)
    },
  }
}

export const RuntimeTaskForkRecoveryContext = createContext<ReturnType<
  typeof createRuntimeTaskForkRecoveryStore
> | null>(null)

export function useRuntimeTaskForkRecoveryStore() {
  const store = useContext(RuntimeTaskForkRecoveryContext)
  if (!store) throw new Error('Turn fork recovery requires a workbench owner')
  return store
}
