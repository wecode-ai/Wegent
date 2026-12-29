import { useResolvedAppPreferences } from '@/features/app-preferences/useAppPreferencesState'

export interface ExperimentalFeaturesState {
  enabled: boolean
  loaded: boolean
}

export function useExperimentalFeaturesState(): ExperimentalFeaturesState {
  const state = useResolvedAppPreferences()
  return { enabled: state.preferences.experimentalFeaturesEnabled === true, loaded: state.loaded }
}

export function useExperimentalFeaturesEnabled(): boolean {
  return useExperimentalFeaturesState().enabled
}
