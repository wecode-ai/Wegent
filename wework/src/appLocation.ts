import { useState } from 'react'
import { useWindowEvent } from '@wegent/collaboration/dom-events'
import { stripAppBasePath } from '@/config/runtime'

export function useCurrentRoute(select: (pathname: string, search: string) => string) {
  const read = () => select(stripAppBasePath(window.location.pathname), window.location.search)
  const [route, setRoute] = useState(read)
  useWindowEvent('popstate', () => setRoute(read()), { capture: true })
  return route
}

export function useCurrentLocation() {
  const route = useCurrentRoute((pathname, search) => pathname + search)
  const queryStart = route.indexOf('?')
  return queryStart === -1
    ? { pathname: route, search: '' }
    : { pathname: route.slice(0, queryStart), search: route.slice(queryStart) }
}
