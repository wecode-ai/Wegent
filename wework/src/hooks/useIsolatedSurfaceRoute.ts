import { useCallback, useSyncExternalStore } from 'react'
import {
  isolatedSurfaceRouteService,
  type IsolatedSurfaceRouteService,
} from '@/desktop/isolatedSurfaceRouteService'
import type { IsolatedSurfaceRouteState } from '@/lib/isolatedSurfaceRouteState'

const DISABLED_STATE: IsolatedSurfaceRouteState = { kind: 'surface-unavailable' }
const NOOP_SUBSCRIBE = () => () => {}

/** Subscribe to the isolated route domain service without owning effects. */
export function useIsolatedSurfaceRouteState(
  enabled: boolean,
  service: IsolatedSurfaceRouteService = isolatedSurfaceRouteService
): IsolatedSurfaceRouteState {
  const subscribe = useCallback(
    (listener: () => void) => (enabled ? service.subscribe(listener) : NOOP_SUBSCRIBE()),
    [enabled, service]
  )
  const getSnapshot = useCallback(
    () => (enabled ? service.getSnapshot() : DISABLED_STATE),
    [enabled, service]
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
