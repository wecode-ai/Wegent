import { describe, expect, test } from 'vitest'
import {
  isIsolatedSurfaceTarget,
  parseIsolatedSurfacePinnedTarget,
  resolveIsolatedSurfaceRouteState,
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

describe('isolated surface pure route state', () => {
  test('pins the first valid target and ignores later drift', () => {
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

    for (const drifted of [
      { pathname: '/settings/about', search: '' },
      { pathname: '/plugins', search: '' },
      { pathname: '/device-desktop', search: '?deviceId=other&vncSurface=isolated' },
    ]) {
      const resolution = resolveIsolatedSurfaceRouteState({
        location: drifted,
        pinnedTarget: first.pinnedTarget,
        isValidTarget: isDeviceSurface,
      })
      expect(resolution).toMatchObject({
        state: { kind: 'surface-ready', target: pinned },
        shouldPersistTarget: false,
        shouldRestoreLocation: true,
      })
    }
  })

  test('enters auth recovery on every allowed auth path with a pinned target', () => {
    for (const authPath of ['/login', '/login/oidc', '/auth/wework/authorize']) {
      const resolution = resolveIsolatedSurfaceRouteState({
        location: { pathname: authPath, search: '?code=abc&state=xyz' },
        pinnedTarget: pinned,
        isValidTarget: isDeviceSurface,
      })
      expect(resolution.state).toEqual({ kind: 'auth-recovery', target: pinned })
      expect(resolution.shouldRestoreLocation).toBe(false)
      expect(resolution.shouldPersistTarget).toBe(false)
    }
  })

  test('parses only well-formed stored targets and rejects auth targets', () => {
    expect(parseIsolatedSurfacePinnedTarget(JSON.stringify(pinned))).toEqual(pinned)
    expect(parseIsolatedSurfacePinnedTarget('not-json')).toBeNull()
    expect(parseIsolatedSurfacePinnedTarget(JSON.stringify({ pathname: 'relative' }))).toBeNull()
    expect(isIsolatedSurfaceTarget('/login')).toBe(false)
    expect(isIsolatedSurfaceTarget('/')).toBe(false)
    expect(isIsolatedSurfaceTarget('/isolated-fixture')).toBe(true)
  })

  test('returns surface-unavailable instead of a workbench when target is missing or invalid', () => {
    const resolution = resolveIsolatedSurfaceRouteState({
      location: { pathname: '/settings/about', search: '' },
      pinnedTarget: null,
      isValidTarget: isDeviceSurface,
    })
    expect(resolution.state).toEqual({ kind: 'surface-unavailable' })
    expect(resolution.pinnedTarget).toBeNull()

    const authWithoutPin = resolveIsolatedSurfaceRouteState({
      location: { pathname: '/login', search: '' },
      pinnedTarget: null,
      isValidTarget: isDeviceSurface,
    })
    expect(authWithoutPin.state).toEqual({ kind: 'surface-unavailable' })
  })
})
