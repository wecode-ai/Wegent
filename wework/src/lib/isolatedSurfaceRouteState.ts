export const ISOLATED_SURFACE_AUTH_PATHS = new Set([
  '/login',
  '/login/oidc',
  '/auth/wework/authorize',
])
// Guest sessionStorage is isolated per WebContents and survives full-page OIDC
// navigations, so the pinned surface target outlives React state.
export const ISOLATED_SURFACE_PINNED_TARGET_KEY = 'wework.isolatedSurfacePinnedTarget'

export interface IsolatedSurfaceLocation {
  pathname: string
  search: string
}

export type IsolatedSurfaceRouteState =
  | { kind: 'surface-ready'; target: IsolatedSurfaceLocation }
  | { kind: 'auth-recovery'; target: IsolatedSurfaceLocation }
  | { kind: 'surface-unavailable' }

export type IsolatedSurfaceTargetPredicate = (pathname: string, search: string) => boolean

export interface IsolatedSurfaceResolution {
  state: IsolatedSurfaceRouteState
  pinnedTarget: IsolatedSurfaceLocation | null
  shouldPersistTarget: boolean
  shouldRestoreLocation: boolean
}

export function isIsolatedSurfaceAuthPath(pathname: string): boolean {
  return ISOLATED_SURFACE_AUTH_PATHS.has(pathname)
}

/**
 * The host only attaches the isolated-surface label after it validates the trusted
 * policy for the initial URL, so any non-auth internal path is a valid surface target.
 * Route existence is resolved later against the registered DSH routes.
 */
export function isIsolatedSurfaceTarget(pathname: string): boolean {
  return pathname.length > 1 && pathname.startsWith('/') && !isIsolatedSurfaceAuthPath(pathname)
}

export function formatIsolatedSurfaceTarget(target: IsolatedSurfaceLocation): string {
  return `${target.pathname}${target.search}`
}

export function normalizeIsolatedSurfaceLocation(
  pathname: string,
  search: string
): IsolatedSurfaceLocation {
  const normalizedSearch = search && !search.startsWith('?') ? `?${search}` : search
  return { pathname, search: normalizedSearch }
}

export function parseIsolatedSurfacePinnedTarget(
  value: string | null | undefined
): IsolatedSurfaceLocation | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>
    if (typeof parsed?.pathname !== 'string' || !parsed.pathname.startsWith('/')) return null
    if (typeof parsed.search !== 'string') return null
    if (parsed.search && !parsed.search.startsWith('?')) return null
    return { pathname: parsed.pathname, search: parsed.search }
  } catch {
    return null
  }
}

// Guest storage can be unavailable or quota-limited. Keep the validated pin in
// memory for this JS context so a failed write never drops the surface state.
let inMemoryPinnedTarget: IsolatedSurfaceLocation | null = null

/** Clear the in-memory pin between tests; a real guest owns one JS lifetime. */
export function resetIsolatedSurfacePinnedTargetForTests(): void {
  inMemoryPinnedTarget = null
}

export function readPinnedIsolatedSurfaceTarget(
  isValidTarget: IsolatedSurfaceTargetPredicate,
  storage: Storage | undefined = typeof window === 'undefined' ? undefined : window.sessionStorage
): IsolatedSurfaceLocation | null {
  let stored: string | null = null
  if (storage) {
    try {
      stored = storage.getItem(ISOLATED_SURFACE_PINNED_TARGET_KEY)
    } catch (error) {
      console.warn('[Wework] Failed to read the isolated surface target', error)
    }
  }
  const persisted = parseIsolatedSurfacePinnedTarget(stored)
  if (persisted && isValidTarget(persisted.pathname, persisted.search)) return persisted
  if (
    inMemoryPinnedTarget &&
    isValidTarget(inMemoryPinnedTarget.pathname, inMemoryPinnedTarget.search)
  )
    return inMemoryPinnedTarget
  return null
}

export function writePinnedIsolatedSurfaceTarget(
  target: IsolatedSurfaceLocation,
  storage: Storage | undefined = typeof window === 'undefined' ? undefined : window.sessionStorage
): void {
  if (!isIsolatedSurfaceTarget(target.pathname)) return
  inMemoryPinnedTarget = target
  if (!storage) return
  try {
    const existing = parseIsolatedSurfacePinnedTarget(
      storage.getItem(ISOLATED_SURFACE_PINNED_TARGET_KEY)
    )
    if (existing?.pathname === target.pathname && existing.search === target.search) return
    storage.setItem(ISOLATED_SURFACE_PINNED_TARGET_KEY, JSON.stringify(target))
  } catch (error) {
    // Persistence is best effort; the in-memory pin still drives this guest,
    // and a full reload with unavailable storage falls back to unavailable.
    console.warn('[Wework] Failed to persist the isolated surface target', error)
  }
}

/**
 * The window role is fixed for the WebContents lifetime. Only the pinned surface
 * target, auth recovery pages, and an explicit unavailable state are reachable.
 * Drifting locations are reported for convergence back to the pinned target and
 * never become the rendered page.
 */
export function resolveIsolatedSurfaceRouteState(input: {
  location: IsolatedSurfaceLocation
  pinnedTarget: IsolatedSurfaceLocation | null
  isValidTarget: IsolatedSurfaceTargetPredicate
}): IsolatedSurfaceResolution {
  const { location, isValidTarget } = input
  const locationTarget = normalizeIsolatedSurfaceLocation(location.pathname, location.search)
  const storedTarget =
    input.pinnedTarget && isValidTarget(input.pinnedTarget.pathname, input.pinnedTarget.search)
      ? input.pinnedTarget
      : null
  if (isIsolatedSurfaceAuthPath(locationTarget.pathname)) {
    return storedTarget
      ? {
          state: { kind: 'auth-recovery', target: storedTarget },
          pinnedTarget: storedTarget,
          shouldPersistTarget: false,
          shouldRestoreLocation: false,
        }
      : {
          state: { kind: 'surface-unavailable' },
          pinnedTarget: null,
          shouldPersistTarget: false,
          shouldRestoreLocation: false,
        }
  }
  if (storedTarget) {
    const shouldRestoreLocation =
      formatIsolatedSurfaceTarget(storedTarget) !== formatIsolatedSurfaceTarget(locationTarget)
    return {
      state: { kind: 'surface-ready', target: storedTarget },
      pinnedTarget: storedTarget,
      shouldPersistTarget: false,
      shouldRestoreLocation,
    }
  }
  if (isValidTarget(locationTarget.pathname, locationTarget.search)) {
    return {
      state: { kind: 'surface-ready', target: locationTarget },
      pinnedTarget: locationTarget,
      shouldPersistTarget: true,
      shouldRestoreLocation: false,
    }
  }
  return {
    state: { kind: 'surface-unavailable' },
    pinnedTarget: null,
    shouldPersistTarget: false,
    shouldRestoreLocation: false,
  }
}
