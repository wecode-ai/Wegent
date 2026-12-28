import { useState } from 'react'
import { useWindowEvent } from '@wegent/collaboration/dom-events'
import { stripAppBasePath } from '@/config/runtime'

function readCurrentRoute() {
  return stripAppBasePath(window.location.pathname) + window.location.search
}

export function useCurrentPath() {
  return useCurrentLocation().pathname
}

export function useCurrentLocation() {
  const [route, setRoute] = useState(readCurrentRoute)
  useWindowEvent('popstate', () => setRoute(readCurrentRoute()), { capture: true })
  const queryStart = route.indexOf('?')
  return queryStart === -1
    ? { pathname: route, search: '' }
    : { pathname: route.slice(0, queryStart), search: route.slice(queryStart) }
}
