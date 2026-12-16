import { useContext } from 'react'
import { AppPreferencesContext, type AppPreferencesState } from './appPreferencesContext'

export function useAppPreferencesState() {
  return useContext(AppPreferencesContext)
}

export function isPersistentModeEnabled(state: AppPreferencesState | null): boolean {
  return state?.loaded === true && state.preferences.persistentModeEnabled === true
}

export function usePersistentModeEnabled(): boolean {
  return isPersistentModeEnabled(useAppPreferencesState())
}
