import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { ApiError } from '@/api/http'
import type {
  RuntimeMessageSequenceRequest,
  RuntimeMessageSequenceResult,
  RuntimeMessageSequenceSnapshot,
} from '@/api/runtimeMessageSequence'
import type { RuntimeTaskAddress } from '@/types/api'
import { notifyRuntimeConversation, runtimeConversationKey } from './runtimeConversationCacheStore'

type Control = (input: RuntimeMessageSequenceRequest) => Promise<RuntimeMessageSequenceResult>
type Load = () => Promise<RuntimeMessageSequenceResult | undefined>
type Listener = () => void

const sequences = new Map<string, ReturnType<typeof createSequence>>()

export function hasPendingRuntimeMessageSequence(address: RuntimeTaskAddress): boolean {
  return Boolean(sequences.get(runtimeConversationKey(address))?.stepIds.size)
}

export function hasObservedRuntimeSequenceTransfer(
  address: RuntimeTaskAddress,
  id: string,
  revision?: number
): boolean {
  const sequence = sequences.get(runtimeConversationKey(address))
  if (!sequence?.snapshot) return false
  return revision === undefined ? sequence.stepIds.has(id) : sequence.snapshot.revision >= revision
}

export function retainRuntimeMessageSequence(address: RuntimeTaskAddress) {
  return sequences.get(runtimeConversationKey(address))?.retain()
}

export function confirmRuntimeSequenceTransfer(address: RuntimeTaskAddress, revision?: number) {
  sequences.get(runtimeConversationKey(address))?.confirmTransfer(revision)
}

export function refreshPendingRuntimeSequenceTransfers(address: RuntimeTaskAddress) {
  sequences.get(runtimeConversationKey(address))?.refreshTransfers()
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

function canRetrySequenceRead(error: unknown): boolean {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
    return [408, 425, 429].includes(error.status)
  }
  return !(error && typeof error === 'object' && 'retryable' in error && error.retryable === false)
}

function createSequence(scope: string) {
  let snapshot: RuntimeMessageSequenceSnapshot | null = null
  let stepIds = new Set<string>()
  let refreshing = false
  let dirty = false
  let deliveredAttempt: string | undefined
  const listeners = new Map<Listener, Load>()
  let retained = 0
  let pendingTransferRevision = 0
  let transferArrivedDuringRefresh = false
  let transferRetryTimer: ReturnType<typeof setTimeout> | undefined
  let transferRetryAttempt = 0
  let lastLoad: Load | undefined

  function active() {
    return listeners.size > 0 || retained > 0
  }

  function disposeIfUnused() {
    if (active()) return
    clearTimeout(transferRetryTimer)
    sequences.delete(scope)
  }

  function publish(next: RuntimeMessageSequenceSnapshot) {
    const previous = snapshot
    snapshot = next
    if (next.revision >= pendingTransferRevision) {
      pendingTransferRevision = 0
      transferRetryAttempt = 0
    }
    if (previous?.revision !== next.revision) {
      stepIds = new Set(next.steps.map(step => step.id))
      if (stepIds.size || previous?.steps.length || retained) notifyRuntimeConversation(scope)
    }
    listeners.forEach((_load, listener) => listener())
  }

  function refresh() {
    const load = listeners.values().next().value ?? (retained ? lastLoad : undefined)
    if (!load) return
    if (refreshing) {
      dirty = true
      return
    }
    clearTimeout(transferRetryTimer)
    refreshing = true
    let retryable = true
    void load()
      .then(next => {
        if (
          !active() ||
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
      .catch(error => {
        // Preserve the last confirmed queue while the execution device is offline.
        retryable = canRetrySequenceRead(error)
      })
      .finally(() => {
        refreshing = false
        const retryTransfer = transferArrivedDuringRefresh && pendingTransferRevision > 0
        transferArrivedDuringRefresh = false
        if (dirty || retryTransfer) {
          dirty = false
          refresh()
        } else if (active() && retryable && pendingTransferRevision > 0) {
          const delay = Math.min(1_000 * 2 ** Math.min(transferRetryAttempt++, 5), 30_000)
          transferRetryTimer = setTimeout(refresh, delay)
        }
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
      if (snapshot?.headAttempt !== attempt) {
        refresh()
      } else if (!snapshot.headDelivered) {
        publish({ ...snapshot, headDelivered: true })
      }
    },
    retain() {
      retained += 1
      return () => {
        retained -= 1
        disposeIfUnused()
      }
    },
    confirmTransfer(revision?: number) {
      pendingTransferRevision = Math.max(pendingTransferRevision, revision ?? 0)
      if (refreshing) transferArrivedDuringRefresh = true
      else refresh()
    },
    refreshTransfers() {
      if (!refreshing && pendingTransferRevision > 0) refresh()
    },
    refresh,
    subscribe(listener: Listener, load: Load) {
      lastLoad = load
      listeners.set(listener, load)
      if (listeners.size === 1) refresh()
      return () => {
        listeners.delete(listener)
        disposeIfUnused()
      }
    },
  }
}

export function useRuntimeMessageSequence(
  control: Control | undefined,
  address?: RuntimeTaskAddress | null
) {
  const scope = address && control ? runtimeConversationKey(address) : null
  const deviceId = address?.deviceId
  const taskId = address?.taskId
  const load = useCallback(
    async () =>
      deviceId && taskId ? control?.({ action: 'get', address: { deviceId, taskId } }) : undefined,
    [control, deviceId, taskId]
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
  const read = () => {
    const snapshot = scope ? sequences.get(scope)?.snapshot : null
    if (!snapshot) return null
    // Transfer checks still see revision zero even when the composer has no queue to display.
    return snapshot.revision === 0 &&
      !snapshot.steps.length &&
      !snapshot.started &&
      !snapshot.stopReason
      ? null
      : snapshot
  }
  const snapshot = useSyncExternalStore(subscribe, read, read)
  return useMemo(
    () => ({
      snapshot,
      refresh: () => {
        if (scope) sequences.get(scope)?.refresh()
      },
    }),
    [scope, snapshot]
  )
}
