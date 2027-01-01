import type { RuntimeTaskAddress, RequestUserInputResponse } from '@/types/runtime'
import type { RuntimeTaskLifecycleProjection } from './runtimeTaskLifecycle'
import { requestUserInputResponseKey } from '../../../packages/chat-core/src/runtime-user-input'

export type PendingEvent = 'terminal' | 'changed' | 'question' | 'answered'
type Listener = (address: RuntimeTaskAddress, event: PendingEvent, acceptedId?: string) => void

type StopListener = (address: RuntimeTaskAddress, status?: string | null) => void

// One runtime session owns both the conversation card and the pending surface.
export function createPendingSignals(lifecycle: RuntimeTaskLifecycleProjection) {
  const active = new Set<string>()
  const listeners = new Set<Listener>()
  const hiddenStops = new Set<StopListener>()
  return {
    subscribeRunning: lifecycle.subscribeRunning,
    subscribeHiddenStop(listener: StopListener) {
      hiddenStops.add(listener)
      return () => {
        hiddenStops.delete(listener)
      }
    },
    hiddenStop(address: RuntimeTaskAddress, status?: string | null) {
      for (const listener of hiddenStops) listener(address, status)
    },
    subscribe(listener: Listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    acquire(id: string) {
      if (active.has(id)) return
      active.add(id)
      return () => {
        active.delete(id)
      }
    },
    changed(address: RuntimeTaskAddress, event: PendingEvent = 'changed') {
      for (const listener of listeners) listener(address, event)
    },
    answered(address: RuntimeTaskAddress, response: RequestUserInputResponse) {
      const key = requestUserInputResponseKey(response)
      if (!key) return
      const id = JSON.stringify([address.deviceId, address.taskId, key])
      for (const listener of listeners) listener(address, 'answered', id)
    },
  }
}
export type PendingSignals = ReturnType<typeof createPendingSignals>
