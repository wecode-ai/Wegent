import { useMemo, useSyncExternalStore } from 'react'
import type {
  RuntimeMessageSequenceRequest,
  RuntimeMessageSequenceResult,
  RuntimeMessageSequenceSnapshot,
} from '@/api/runtimeMessageSequence'
import type { RuntimeTaskAddress } from '@/types/api'
import { useStableEvent } from './useStableEvent'

type Control = (input: RuntimeMessageSequenceRequest) => Promise<RuntimeMessageSequenceResult>
type Listener = () => void

const watched = new Map<string, Set<Listener>>()
const scopeKey = (deviceId: string, taskId: string) => JSON.stringify([deviceId, taskId])

export function notifyRuntimeMessageSequenceChanged({
  deviceId,
  taskId,
}: {
  deviceId?: string
  taskId?: string
}) {
  if (deviceId && taskId) watched.get(scopeKey(deviceId, taskId))?.forEach(listener => listener())
}

function createRuntimeMessageSequenceStore(
  scope: string | null,
  load: () => Promise<RuntimeMessageSequenceResult | undefined>
) {
  let snapshot: RuntimeMessageSequenceSnapshot | null = null
  let current: Promise<void> | null = null
  let dirty = false
  const listeners = new Set<Listener>()

  function refresh() {
    if (!scope || !listeners.size) return
    if (current) {
      dirty = true
      return
    }
    current = load()
      .then(next => {
        if (!next || !('steps' in next) || (snapshot && snapshot.revision > next.revision)) return
        snapshot = next
        listeners.forEach(listener => listener())
      })
      .catch(() => {
        // Reads can fail while the device is offline. The next change or
        // subscription retries and the last confirmed queue remains visible.
      })
      .finally(() => {
        current = null
        if (dirty) {
          dirty = false
          refresh()
        }
      })
  }

  return {
    refresh,
    getSnapshot: () => snapshot,
    subscribe(listener: Listener) {
      if (!scope) return () => {}
      if (!listeners.size) {
        const callbacks = watched.get(scope) ?? new Set()
        callbacks.add(refresh)
        watched.set(scope, callbacks)
      }
      listeners.add(listener)
      refresh()
      return () => {
        listeners.delete(listener)
        if (listeners.size) return
        const callbacks = watched.get(scope)
        callbacks?.delete(refresh)
        if (!callbacks?.size) watched.delete(scope)
      }
    },
  }
}

export function useRuntimeMessageSequence(
  control: Control | undefined,
  address?: RuntimeTaskAddress | null
) {
  const scope = address && control ? scopeKey(address.deviceId, address.taskId) : null
  const load = useStableEvent(async () =>
    address ? control?.({ action: 'get', address }) : undefined
  )
  const store = useMemo(() => createRuntimeMessageSequenceStore(scope, load), [scope, load])
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  return { snapshot, refresh: store.refresh }
}
