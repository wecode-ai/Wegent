import { useMemo, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { isLocalHarnessAvailable, listLocalHarnesses } from '@/lib/local-terminal'
import type { LocalHarnessId, LocalHarnessPreference } from '@/lib/local-harness'

export function useLocalHarnessCatalog(
  enabled: boolean,
  preferences: LocalHarnessPreference[],
  detect: boolean
) {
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
  const resource = useMemo(() => {
    const executableOverrides: Partial<Record<LocalHarnessId, string | null>> =
      JSON.parse(executableOverridesKey)
    // Closing the picker unsubscribes, but the executor probe continues.
    let pending: ReturnType<typeof listLocalHarnesses> | undefined
    return createAsyncResource(
      executableOverridesKey,
      () => {
        pending ??= listLocalHarnesses(executableOverrides).finally(() => {
          pending = undefined
        })
        return pending
      },
      {
        failure: error => console.error('Failed to detect local harnesses:', error),
      }
    )
  }, [executableOverridesKey])
  const snapshot = useSyncExternalStore(
    available ? resource.subscribe : subscribeIdleResource,
    available ? resource.getSnapshot : getIdleResourceSnapshot,
    available ? resource.getSnapshot : getIdleResourceSnapshot
  )
  return {
    enabledLocalHarnesses,
    localHarnesses: snapshot.status === 'error' ? [] : (snapshot.data ?? []),
    localHarnessesLoading: available && !snapshot.settled,
    localHarnessDetectionFailed: snapshot.status === 'error',
  }
}
