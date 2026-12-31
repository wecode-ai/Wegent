import { useMemo, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import {
  isLocalHarnessAvailable,
  listLocalHarnesses,
  type LocalHarnessDescriptor,
} from '@/lib/local-terminal'
import type { LocalHarnessId, LocalHarnessPreference } from '@/lib/local-harness'

const EMPTY_HARNESSES: LocalHarnessDescriptor[] = []

function createHarnessProbe(scope: string, executableOverridesKey: string) {
  // Closing the picker unsubscribes, but the executor probe continues.
  let pending: ReturnType<typeof listLocalHarnesses> | undefined
  return createAsyncResource(
    `${scope}/${executableOverridesKey}`,
    () => {
      if (pending) return pending
      const executableOverrides: Partial<Record<LocalHarnessId, string | null>> =
        JSON.parse(executableOverridesKey)
      pending = listLocalHarnesses(executableOverrides).finally(() => {
        pending = undefined
      })
      return pending
    },
    {
      failure: error => console.error('Failed to detect local harnesses:', error),
    }
  )
}

export function useLocalHarnessCatalog({
  enabled,
  preferences,
  detect,
  ownershipKey,
  deviceId,
}: {
  enabled: boolean
  preferences: LocalHarnessPreference[]
  detect: boolean
  ownershipKey: string
  deviceId: string | null | undefined
}) {
  // Keep the probe identity across picker visibility and unrelated preference changes.
  const executableOverridesKey = useMemo(
    () =>
      JSON.stringify(
        Object.fromEntries(
          preferences.map(preference => [preference.id, preference.executablePath])
        )
      ),
    [preferences]
  )
  const enabledLocalHarnesses = useMemo(
    () => (enabled ? preferences.filter(preference => preference.enabled) : []),
    [enabled, preferences]
  )
  const available = detect && enabledLocalHarnesses.length > 0 && isLocalHarnessAvailable()
  const resource = useMemo(
    () => createHarnessProbe(`${ownershipKey}/${deviceId ?? ''}`, executableOverridesKey),
    [ownershipKey, deviceId, executableOverridesKey]
  )
  // Opening controls the subscription. Keep the scoped result stable while the picker is closed.
  const getSnapshot = enabledLocalHarnesses.length ? resource.getSnapshot : getIdleResourceSnapshot
  const snapshot = useSyncExternalStore(
    available ? resource.subscribe : subscribeIdleResource,
    getSnapshot,
    getSnapshot
  )
  return {
    enabledLocalHarnesses,
    localHarnesses:
      snapshot.status === 'error' ? EMPTY_HARNESSES : (snapshot.data ?? EMPTY_HARNESSES),
    localHarnessesLoading: available && !snapshot.settled,
    localHarnessDetectionFailed: available && snapshot.status === 'error',
  }
}
