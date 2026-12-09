import { useMemo } from 'react'
import { useAppPreferencesState } from '@/features/app-preferences/useAppPreferencesState'
import type { WeworkDshRoute } from './dshRoutes'
import { WEWORK_DSH_SLOTS } from './dshUiSlots'
import { useDshSlotEntries } from './useDshSlotEntries'

export function useAvailableDshRoutes() {
  const state = useAppPreferencesState()
  const routes = useDshSlotEntries<WeworkDshRoute>(WEWORK_DSH_SLOTS.route)
  return useMemo(
    () =>
      routes.filter(
        route =>
          !route.preference || (state?.loaded && state.preferences[route.preference] === true)
      ),
    [routes, state]
  )
}
