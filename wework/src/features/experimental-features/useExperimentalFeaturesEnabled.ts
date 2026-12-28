import { useMemo, useSyncExternalStore } from 'react'
import { useAppPreferencesState } from '@/features/app-preferences/useAppPreferencesState'
import { createAppPreferencesStore } from '@/features/app-preferences/appPreferencesStore'

export interface ExperimentalFeaturesState {
  enabled: boolean
  loaded: boolean
}

const noSubscription = () => () => {}

export function useExperimentalFeaturesState(): ExperimentalFeaturesState {
  const appPreferences = useAppPreferencesState()
  const store = useMemo(() => createAppPreferencesStore(), [])
  const externalState = useSyncExternalStore(
    appPreferences ? noSubscription : store.subscribe,
    store.getSnapshot
  )
  const state = appPreferences ?? externalState
  return { enabled: state.preferences.experimentalFeaturesEnabled === true, loaded: state.loaded }
}

export function useExperimentalFeaturesEnabled(): boolean {
  return useExperimentalFeaturesState().enabled
}
