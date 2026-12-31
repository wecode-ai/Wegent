import { beforeEach, describe, expect, test, vi } from 'vitest'
import {
  ISOLATED_SURFACE_PINNED_TARGET_KEY,
  readPinnedIsolatedSurfaceTarget,
  resetIsolatedSurfacePinnedTargetForTests,
  resolveIsolatedSurfaceRouteState,
  writePinnedIsolatedSurfaceTarget,
  type IsolatedSurfaceTargetPredicate,
} from './isolatedSurfaceRouteState'

const isDeviceSurface: IsolatedSurfaceTargetPredicate = (pathname, search) => {
  const params = new URLSearchParams(search)
  return (
    pathname === '/device-desktop' &&
    params.get('deviceId') === 'device-1' &&
    params.get('vncSurface') === 'isolated'
  )
}
const pinned = { pathname: '/device-desktop', search: '?deviceId=device-1&vncSurface=isolated' }

function memoryStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() {
      return values.size
    },
    clear: () => values.clear(),
    getItem: key => values.get(key) ?? null,
    key: index => [...values.keys()][index] ?? null,
    removeItem: key => void values.delete(key),
    setItem: (key, value) => void values.set(key, value),
  }
}

describe('isolated surface route state', () => {
  beforeEach(() => {
    resetIsolatedSurfacePinnedTargetForTests()
  })

  test('pins the first valid target to sessionStorage and ignores later drift', () => {
    const storage = memoryStorage()
    const first = resolveIsolatedSurfaceRouteState({
      location: pinned,
      pinnedTarget: null,
      isValidTarget: isDeviceSurface,
    })
    expect(first).toMatchObject({
      state: { kind: 'surface-ready', target: pinned },
      pinnedTarget: pinned,
      shouldPersistTarget: true,
      shouldRestoreLocation: false,
    })
    writePinnedIsolatedSurfaceTarget(pinned, storage)
    expect(readPinnedIsolatedSurfaceTarget(isDeviceSurface, storage)).toEqual(pinned)
    expect(JSON.parse(storage.getItem(ISOLATED_SURFACE_PINNED_TARGET_KEY) ?? '{}')).toEqual(pinned)

    for (const drifted of [
      { pathname: '/settings/about', search: '' },
      { pathname: '/plugins', search: '' },
      { pathname: '/device-desktop', search: '?deviceId=other&vncSurface=isolated' },
    ]) {
      const resolution = resolveIsolatedSurfaceRouteState({
        location: drifted,
        pinnedTarget: readPinnedIsolatedSurfaceTarget(isDeviceSurface, storage),
        isValidTarget: isDeviceSurface,
      })
      expect(resolution).toMatchObject({
        state: { kind: 'surface-ready', target: pinned },
        pinnedTarget: pinned,
        shouldPersistTarget: false,
        shouldRestoreLocation: true,
      })
    }
  })

  test('survives a full reload and restores the pinned target after an OIDC round trip', () => {
    const storage = memoryStorage()
    writePinnedIsolatedSurfaceTarget(pinned, storage)
    for (const authPath of ['/login', '/login/oidc', '/auth/wework/authorize']) {
      const resolution = resolveIsolatedSurfaceRouteState({
        location: { pathname: authPath, search: '?code=abc&state=xyz' },
        pinnedTarget: readPinnedIsolatedSurfaceTarget(isDeviceSurface, storage),
        isValidTarget: isDeviceSurface,
      })
      expect(resolution.state).toEqual({ kind: 'auth-recovery', target: pinned })
      expect(resolution.shouldRestoreLocation).toBe(false)
      expect(resolution.shouldPersistTarget).toBe(false)
    }
    // The login page must not overwrite the stored target with the drifted URL.
    expect(readPinnedIsolatedSurfaceTarget(isDeviceSurface, storage)).toEqual(pinned)
  })

  test('keeps the pin in memory when guest storage rejects writes', () => {
    const broken = {
      get length() {
        return 0
      },
      clear: () => {},
      getItem: () => null,
      key: () => null,
      removeItem: () => {},
      setItem: () => {
        throw new Error('quota')
      },
    } as unknown as Storage
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      writePinnedIsolatedSurfaceTarget(pinned, broken)
      expect(readPinnedIsolatedSurfaceTarget(isDeviceSurface, broken)).toEqual(pinned)
      const resolution = resolveIsolatedSurfaceRouteState({
        location: { pathname: '/settings/about', search: '' },
        pinnedTarget: readPinnedIsolatedSurfaceTarget(isDeviceSurface, broken),
        isValidTarget: isDeviceSurface,
      })
      expect(resolution.state).toEqual({ kind: 'surface-ready', target: pinned })
    } finally {
      warn.mockRestore()
    }
  })

  test('keeps storage failures local instead of throwing at the route hook', () => {
    const broken = {
      get length() {
        return 0
      },
      clear: () => {
        throw new Error('denied')
      },
      getItem: () => {
        throw new Error('denied')
      },
      key: () => null,
      removeItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('quota')
      },
    } as unknown as Storage
    expect(readPinnedIsolatedSurfaceTarget(isDeviceSurface, broken)).toBeNull()
    expect(() => writePinnedIsolatedSurfaceTarget(pinned, broken)).not.toThrow()
  })

  test('shows the unavailable state instead of a workbench when no valid target exists', () => {
    const storage = memoryStorage()
    storage.setItem(
      ISOLATED_SURFACE_PINNED_TARGET_KEY,
      JSON.stringify({ pathname: '/login', search: '' })
    )
    const resolution = resolveIsolatedSurfaceRouteState({
      location: { pathname: '/settings/about', search: '' },
      pinnedTarget: readPinnedIsolatedSurfaceTarget(isDeviceSurface, storage),
      isValidTarget: isDeviceSurface,
    })
    expect(resolution.state).toEqual({ kind: 'surface-unavailable' })
    expect(resolution.pinnedTarget).toBeNull()
  })
})
