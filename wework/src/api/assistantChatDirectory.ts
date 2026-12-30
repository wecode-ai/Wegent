import type { PersonalStandInSettings } from './personalStandIn'
import type { PersonalAssistantAccount } from './personalAssistantAccount'

/** Observe successful directory reads without triggering settings invalidation or another read. */
function createReadObserver<T>() {
  const listeners = new Set<(value: T) => void>()
  return {
    subscribe(listener: (value: T) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    receive(value: T) {
      for (const listener of listeners) listener(value)
    },
  }
}

export const createProfileObserver = createReadObserver<PersonalStandInSettings>
export const createAccountObserver = createReadObserver<PersonalAssistantAccount | null>

export function resolveAssistantExecutionDevice(
  configured: string | undefined,
  primary: string | undefined,
  current: string,
  isKnownDevice: (id: string) => boolean
): string {
  if (configured && isKnownDevice(configured)) return configured
  if (primary && isKnownDevice(primary)) return primary
  return current
}
