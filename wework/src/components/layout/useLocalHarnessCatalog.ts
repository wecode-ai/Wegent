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

function createLocalHarnessResource(scope: string, executableOverridesKey: string) {
  const executableOverrides: Partial<Record<LocalHarnessId, string | null>> =
    JSON.parse(executableOverridesKey)
  let previous: LocalHarnessDescriptor[] = []
  return createAsyncResource(
    `${scope}/${executableOverridesKey}`,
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

const EMPTY_HARNESSES: LocalHarnessDescriptor[] = []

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
    () => createLocalHarnessResource(`${ownershipKey}/${deviceId ?? ''}`, executableOverridesKey),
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
    localHarnesses: snapshot.data ?? EMPTY_HARNESSES,
    localHarnessesLoading: available && !snapshot.settled,
    localHarnessDetectionFailed: available && snapshot.status === 'error',
    // The first open subscribes and loads automatically. A selected CLI keeps this subscription.
    refreshLocalHarnesses: available ? resource.reload : undefined,
  }
}
