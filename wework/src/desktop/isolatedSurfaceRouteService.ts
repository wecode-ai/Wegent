import { stripAppBasePath } from '@/config/runtime'
import { replaceTo } from '@/lib/navigation'
import {
  formatIsolatedSurfaceTarget,
  isIsolatedSurfaceTarget,
  normalizeIsolatedSurfaceLocation,
  parseIsolatedSurfacePinnedTarget,
  resolveIsolatedSurfaceRouteState,
  type IsolatedSurfaceLocation,
  type IsolatedSurfaceRouteState,
  type IsolatedSurfaceTargetPredicate,
} from '@/lib/isolatedSurfaceRouteState'

export const ISOLATED_SURFACE_PINNED_TARGET_KEY = 'wework.isolatedSurfacePinnedTarget'

export interface IsolatedSurfaceRouteService {
  subscribe(listener: () => void): () => void
  getSnapshot(): IsolatedSurfaceRouteState
}

interface ServiceOptions {
  storage?: Storage | null
  isValidTarget?: IsolatedSurfaceTargetPredicate
  readLocation?: () => IsolatedSurfaceLocation
}

function sameTarget(a: IsolatedSurfaceLocation | null, b: IsolatedSurfaceLocation | null): boolean {
  return a?.pathname === b?.pathname && a?.search === b?.search
}

function sameState(a: IsolatedSurfaceRouteState, b: IsolatedSurfaceRouteState): boolean {
  if (a.kind !== b.kind) return false
  return a.kind === 'surface-unavailable' || ('target' in b && sameTarget(a.target, b.target))
}

function defaultLocation(): IsolatedSurfaceLocation {
  if (typeof window === 'undefined') return { pathname: '/', search: '' }
  return normalizeIsolatedSurfaceLocation(
    stripAppBasePath(window.location.pathname),
    window.location.search
  )
}

function resolveStorage(configured: Storage | null | undefined): Storage | null {
  if (configured !== undefined) return configured
  if (typeof window === 'undefined') return null
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

/**
 * Owns the pinned target and browser-history convergence for an isolated window.
 * Pure transitions live in isolatedSurfaceRouteState.ts; React only subscribes.
 */
export function createIsolatedSurfaceRouteService(
  options: ServiceOptions = {}
): IsolatedSurfaceRouteService {
  const isValidTarget = options.isValidTarget ?? isIsolatedSurfaceTarget
  const readLocation = options.readLocation ?? defaultLocation
  let pinnedTarget: IsolatedSurfaceLocation | null = readPersisted()

  function readPersisted(): IsolatedSurfaceLocation | null {
    try {
      const value = resolveStorage(options.storage)?.getItem(ISOLATED_SURFACE_PINNED_TARGET_KEY)
      const target = parseIsolatedSurfacePinnedTarget(value)
      if (target && isValidTarget(target.pathname, target.search)) return target
    } catch (error) {
      console.warn('[Wework] Failed to read the isolated surface target', error)
    }
    return null
  }

  function writePersisted(target: IsolatedSurfaceLocation) {
    try {
      const storage = resolveStorage(options.storage)
      if (!storage) return
      const current = parseIsolatedSurfacePinnedTarget(
        storage.getItem(ISOLATED_SURFACE_PINNED_TARGET_KEY)
      )
      if (!sameTarget(current, target)) {
        storage.setItem(ISOLATED_SURFACE_PINNED_TARGET_KEY, JSON.stringify(target))
      }
    } catch (error) {
      console.warn('[Wework] Failed to persist the isolated surface target', error)
    }
  }

  function compute() {
    return resolveIsolatedSurfaceRouteState({
      location: readLocation(),
      pinnedTarget,
      isValidTarget,
    })
  }

  let snapshot: IsolatedSurfaceRouteState = compute().state
  let started = false
  let converging = false
  const listeners = new Set<() => void>()

  function publish(next: IsolatedSurfaceRouteState) {
    if (sameState(snapshot, next)) return
    snapshot = next
    listeners.forEach(listener => listener())
  }

  function synchronize() {
    const resolution = compute()
    if (resolution.pinnedTarget && !sameTarget(pinnedTarget, resolution.pinnedTarget)) {
      pinnedTarget = resolution.pinnedTarget
      writePersisted(pinnedTarget)
    } else if (resolution.shouldPersistTarget && resolution.pinnedTarget) {
      pinnedTarget = resolution.pinnedTarget
      writePersisted(pinnedTarget)
    }
    publish(resolution.state)
    if (resolution.state.kind === 'surface-ready' && resolution.shouldRestoreLocation) {
      converging = true
      try {
        replaceTo(formatIsolatedSurfaceTarget(resolution.state.target))
      } finally {
        converging = false
      }
    }
  }

  function onPopState() {
    if (!converging) synchronize()
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      if (!started && typeof window !== 'undefined') {
        started = true
        window.addEventListener('popstate', onPopState, true)
        synchronize()
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0 && started && typeof window !== 'undefined') {
          window.removeEventListener('popstate', onPopState, true)
          started = false
        }
      }
    },
    getSnapshot() {
      return snapshot
    },
  }
}

let defaultService: IsolatedSurfaceRouteService | null = null

function getDefaultService(): IsolatedSurfaceRouteService {
  defaultService ??= createIsolatedSurfaceRouteService()
  return defaultService
}

/** Lazy default instance so non-isolated windows never touch storage or location. */
export const isolatedSurfaceRouteService: IsolatedSurfaceRouteService = {
  subscribe: listener => getDefaultService().subscribe(listener),
  getSnapshot: () => getDefaultService().getSnapshot(),
}
