import { useLayoutEffect, useMemo } from 'react'
import { useCurrentLocation } from '@/appLocation'
import { replaceTo } from '@/lib/navigation'
import {
  formatIsolatedSurfaceTarget,
  isIsolatedSurfaceTarget,
  readPinnedIsolatedSurfaceTarget,
  resolveIsolatedSurfaceRouteState,
  writePinnedIsolatedSurfaceTarget,
  type IsolatedSurfaceResolution,
  type IsolatedSurfaceRouteState,
  type IsolatedSurfaceTargetPredicate,
} from '@/lib/isolatedSurfaceRouteState'

const EMPTY_RESOLUTION: IsolatedSurfaceResolution = {
  state: { kind: 'surface-unavailable' },
  pinnedTarget: null,
  shouldPersistTarget: false,
  shouldRestoreLocation: false,
}

/**
 * Resolve the isolated surface state, persist its pinned target, and converge URL drift.
 * The pinned target lives in the guest's own sessionStorage so it survives full-page
 * auth round trips; reading it during resolution keeps render free of derived state.
 */
export function useIsolatedSurfaceRouteState(
  enabled: boolean,
  ownsPinnedTarget = enabled,
  isValidTarget: IsolatedSurfaceTargetPredicate = isIsolatedSurfaceTarget
): IsolatedSurfaceRouteState {
  const location = useCurrentLocation()
  const resolution: IsolatedSurfaceResolution = useMemo(
    () =>
      enabled
        ? resolveIsolatedSurfaceRouteState({
            location,
            pinnedTarget: ownsPinnedTarget ? readPinnedIsolatedSurfaceTarget(isValidTarget) : null,
            isValidTarget,
          })
        : EMPTY_RESOLUTION,
    [enabled, ownsPinnedTarget, location, isValidTarget]
  )
  // Layout effects run before child passive effects (network work), and the write
  // is idempotent, so a quick 401 still finds the pinned target after a reload.
  useLayoutEffect(() => {
    if (!ownsPinnedTarget || !resolution.shouldPersistTarget || !resolution.pinnedTarget) return
    writePinnedIsolatedSurfaceTarget(resolution.pinnedTarget)
  }, [ownsPinnedTarget, resolution])
  useLayoutEffect(() => {
    if (!enabled || resolution.state.kind !== 'surface-ready') return
    if (!resolution.shouldRestoreLocation) return
    const target = formatIsolatedSurfaceTarget(resolution.state.target)
    if (`${location.pathname}${location.search}` === target) return
    replaceTo(target)
  }, [enabled, location, resolution])
  return resolution.state
}
