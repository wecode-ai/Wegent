import { useMemo } from 'react'
import type { AppPreferencesState } from '@/features/app-preferences/appPreferencesContext'
import { useAppPreferencesState } from '@/features/app-preferences/useAppPreferencesState'
import type { WeworkDshRoute } from './dshRoutes'
import { WEWORK_DSH_SLOTS } from './dshUiSlots'
import { useDshSlotEntries } from './useDshSlotEntries'

function available(route: WeworkDshRoute, state: AppPreferencesState | null) {
  return !route.preference || (state?.loaded && state.preferences[route.preference] === true)
}

// Share the registration index across remounts, but always check the current user's preferences.
const routeIndexes = new WeakMap<readonly WeworkDshRoute[], Map<string, WeworkDshRoute>>()

export function useAvailableDshRoute(id: string) {
  const state = useAppPreferencesState()
  const routes = useDshSlotEntries<WeworkDshRoute>(WEWORK_DSH_SLOTS.route)
  let index = routeIndexes.get(routes)
  if (!index) {
    index = new Map()
    for (const route of routes) if (!index.has(route.id)) index.set(route.id, route)
    routeIndexes.set(routes, index)
  }
  const route = index.get(id)
  return route && available(route, state) ? route : undefined
}

export function useAvailableDshRoutes() {
  const state = useAppPreferencesState()
  const routes = useDshSlotEntries<WeworkDshRoute>(WEWORK_DSH_SLOTS.route)
  return useMemo(() => routes.filter(route => available(route, state)), [routes, state])
}
