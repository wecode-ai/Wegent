import { defaultQuickPhrases, type QuickPhraseEntry } from '@/desktop/appPreferences'
import { useAppPreferencesState } from '@/features/app-preferences/useAppPreferencesState'

export function useQuickPhrases(): QuickPhraseEntry[] {
  return useAppPreferencesState()?.preferences.quickPhrases ?? defaultQuickPhrases
}
