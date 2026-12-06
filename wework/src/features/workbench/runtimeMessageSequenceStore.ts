import { useCallback, useSyncExternalStore } from 'react'
import type {
  RuntimeMessageSequenceRequest,
  RuntimeMessageSequenceResult,
  RuntimeMessageSequenceSnapshot,
} from '@/api/runtimeMessageSequence'
import type { RuntimeTaskAddress } from '@/types/api'
import { notifyRuntimeConversation, runtimeConversationKey } from './runtimeConversationCacheStore'
import { useStableEvent } from './useStableEvent'

type Control = (input: RuntimeMessageSequenceRequest) => Promise<RuntimeMessageSequenceResult>
type Load = () => Promise<RuntimeMessageSequenceResult | undefined>
type Listener = () => void

const sequences = new Map<string, ReturnType<typeof createSequence>>()

export function hasPendingRuntimeMessageSequence(address: RuntimeTaskAddress): boolean {
  return Boolean(sequences.get(runtimeConversationKey(address))?.stepIds.size)
}

export function hasStoredRuntimeSequenceMessage(address: RuntimeTaskAddress, id: string): boolean {
  return sequences.get(runtimeConversationKey(address))?.stepIds.has(id) ?? false
}

export function notifyRuntimeMessageSequenceChanged({
  deviceId,
  taskId,
  deliveredAttempt,
}: {
  deviceId?: string
  taskId?: string
  deliveredAttempt?: string
}) {
  if (!deviceId || !taskId) return
  const sequence = sequences.get(runtimeConversationKey({ deviceId, taskId }))
  if (deliveredAttempt) sequence?.markDelivered(deliveredAttempt)
  else sequence?.refresh()
}

function createSequence(scope: string) {
  let snapshot: RuntimeMessageSequenceSnapshot | null = null
  let stepIds = new Set<string>()
  let refreshing = false
  let dirty = false
  let deliveredAttempt: string | undefined
  const listeners = new Map<Listener, Load>()

  function publish(next: RuntimeMessageSequenceSnapshot) {
    const previous = snapshot
    snapshot = next
    if (previous?.revision !== next.revision) {
      stepIds = new Set(next.steps.map(step => step.id))
      if (stepIds.size || previous?.steps.length) notifyRuntimeConversation(scope)
    }
    listeners.forEach((_load, listener) => listener())
  }

  function refresh() {
    const load = listeners.values().next().value
    if (!load) return
    if (refreshing) {
      dirty = true
      return
    }
    refreshing = true
    void load()
      .then(next => {
        if (
          !listeners.size ||
          !next ||
          !('steps' in next) ||
          (snapshot && snapshot.revision > next.revision)
        )
          return
        const headDelivered = Boolean(
          next.headDelivered ||
          (next.headAttempt &&
            (next.headAttempt === deliveredAttempt ||
              (next.headAttempt === snapshot?.headAttempt && snapshot.headDelivered)))
        )
        if (snapshot?.revision === next.revision && snapshot.headDelivered === headDelivered) return
        publish({ ...next, headDelivered })
      })
      .catch(() => {
        // Preserve the last confirmed queue while the execution device is offline.
      })
      .finally(() => {
        refreshing = false
        if (!dirty) return
        dirty = false
        refresh()
      })
  }

  return {
    get snapshot() {
      return snapshot
    },
    get stepIds() {
      return stepIds
    },
    markDelivered(attempt: string) {
      deliveredAttempt = attempt
      if (snapshot?.headAttempt === attempt && !snapshot.headDelivered) {
        publish({ ...snapshot, headDelivered: true })
      }
    },
    refresh,
    subscribe(listener: Listener, load: Load) {
      listeners.set(listener, load)
      if (listeners.size === 1) refresh()
      return () => {
        listeners.delete(listener)
        if (!listeners.size) sequences.delete(scope)
      }
    },
  }
}

export function useRuntimeMessageSequence(
  control: Control | undefined,
  address?: RuntimeTaskAddress | null
) {
  const scope = address && control ? runtimeConversationKey(address) : null
  const load = useStableEvent(async () =>
    address ? control?.({ action: 'get', address }) : undefined
  )
  const subscribe = useCallback(
    (listener: Listener) => {
      if (!scope) return () => {}
      let sequence = sequences.get(scope)
      if (!sequence) {
        sequence = createSequence(scope)
        sequences.set(scope, sequence)
      }
      return sequence.subscribe(listener, load)
    },
    [scope, load]
  )
  const read = () => (scope ? (sequences.get(scope)?.snapshot ?? null) : null)
  const snapshot = useSyncExternalStore(subscribe, read, read)
  return {
    snapshot,
    refresh: () => {
      if (scope) sequences.get(scope)?.refresh()
    },
  }
}
