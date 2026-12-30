import { createAppPreferencesStore } from './appPreferencesStore'
import { useContext, useState, useSyncExternalStore } from 'react'
import { AppPreferencesContext, type AppPreferencesState } from './appPreferencesContext'

export function useAppPreferencesState() {
  return useContext(AppPreferencesContext)
}

const noSubscription = () => () => {}

// Standalone surfaces own preferences only when rendered outside the window provider.
export function useResolvedAppPreferences() {
  const provided = useAppPreferencesState()
  const [store] = useState(createAppPreferencesStore)
  const local = useSyncExternalStore(provided ? noSubscription : store.subscribe, store.getSnapshot)
  return provided ?? local
}

export function isPersistentModeEnabled(state: AppPreferencesState | null): boolean {
  return state?.loaded === true && state.preferences.persistentModeEnabled === true
}

export function usePersistentModeEnabled(): boolean {
  return isPersistentModeEnabled(useAppPreferencesState())
}
