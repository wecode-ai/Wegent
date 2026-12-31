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
import {
  createInstallationCheck,
  type LocalHarnessId,
  type LocalHarnessPreference,
} from '@/lib/local-harness'

function createLocalHarnessResource(executableOverridesKey: string) {
  const executableOverrides: Partial<Record<LocalHarnessId, string | null>> =
    JSON.parse(executableOverridesKey)
  let previous: LocalHarnessDescriptor[] = []
  return createAsyncResource(
    executableOverridesKey,
    createInstallationCheck(async () => {
      const paths = await listLocalHarnesses(executableOverrides, { pathsOnly: true })
      // Keep the conversation tool index stable when the fixed terminal list is unchanged.
      if (
        paths.length !== previous.length ||
        paths.some(
          (entry, index) =>
            entry.id !== previous[index].id ||
            entry.executable_path !== previous[index].executable_path
        )
      )
        previous = paths
      return previous
    }),
    {
      refreshOnSubscribe: true,
      failure: error => console.error('Failed to detect local harnesses:', error),
    }
  )
}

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
  const resource = useMemo(
    () => createLocalHarnessResource(executableOverridesKey),
    [executableOverridesKey]
  )
  const snapshot = useSyncExternalStore(
    available ? resource.subscribe : subscribeIdleResource,
    available ? resource.getSnapshot : getIdleResourceSnapshot,
    available ? resource.getSnapshot : getIdleResourceSnapshot
  )
  return {
    enabledLocalHarnesses,
    localHarnesses: snapshot.data ?? [],
    localHarnessesLoading: available && !snapshot.settled,
    localHarnessDetectionFailed: snapshot.status === 'error',
    // The first open subscribes and loads automatically. A selected CLI keeps this subscription.
    refreshLocalHarnesses: available ? resource.reload : undefined,
  }
}
