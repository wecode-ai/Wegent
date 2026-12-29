import type { RuntimeTaskAddress, RequestUserInputResponse } from '@/types/runtime'
import { requestUserInputResponseKey } from '../../../packages/chat-core/src/runtime-user-input'

export type PendingEvent = 'running' | 'terminal' | 'changed' | 'question' | 'answered'
type Listener = (address: RuntimeTaskAddress, event: PendingEvent, acceptedId?: string) => void

// One runtime session owns both the conversation card and the pending surface.
export function createPendingSignals() {
  const active = new Set<string>()
  const listeners = new Set<Listener>()
  return {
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
