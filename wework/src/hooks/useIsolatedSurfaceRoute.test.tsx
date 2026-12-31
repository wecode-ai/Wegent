import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  createIsolatedSurfaceRouteService,
  ISOLATED_SURFACE_PINNED_TARGET_KEY,
} from '@/desktop/isolatedSurfaceRouteService'
import { useIsolatedSurfaceRouteState } from './useIsolatedSurfaceRoute'

const target = '/device-desktop?deviceId=device-1&vncSurface=isolated'

describe('useIsolatedSurfaceRouteState', () => {
  beforeEach(() => {
    window.sessionStorage.clear()
    window.history.replaceState({}, '', target)
  })

  afterEach(() => {
    window.history.replaceState({}, '', '/')
  })

  test('subscribes to the service which pins, ignores drift and restores the URL without looping', () => {
    const service = createIsolatedSurfaceRouteService({ storage: window.sessionStorage })
    const { result, unmount } = renderHook(() => useIsolatedSurfaceRouteState(true, service))
    try {
      expect(result.current).toEqual({
        kind: 'surface-ready',
        target: { pathname: '/device-desktop', search: '?deviceId=device-1&vncSurface=isolated' },
      })
      expect(
        JSON.parse(window.sessionStorage.getItem(ISOLATED_SURFACE_PINNED_TARGET_KEY) ?? '{}')
      ).toMatchObject({ pathname: '/device-desktop' })

      act(() => window.history.pushState({}, '', '/plugins'))
      act(() => window.dispatchEvent(new PopStateEvent('popstate')))
      expect(result.current).toMatchObject({
        kind: 'surface-ready',
        target: { pathname: '/device-desktop' },
      })
      expect(window.location.pathname + window.location.search).toBe(target)

      act(() => window.history.pushState({}, '', '/settings/about'))
      act(() => window.dispatchEvent(new PopStateEvent('popstate')))
      expect(window.location.pathname + window.location.search).toBe(target)
    } finally {
      unmount()
    }
  })

  test('recovers pinned target from sessionStorage in a fresh service after a login redirect', () => {
    const first = createIsolatedSurfaceRouteService({ storage: window.sessionStorage })
    const stop = first.subscribe(() => {})
    stop()
    window.history.replaceState({}, '', '/login/oidc?access_token=t&login_success=true')
    const reloaded = createIsolatedSurfaceRouteService({ storage: window.sessionStorage })
    const { result, unmount } = renderHook(() => useIsolatedSurfaceRouteState(true, reloaded))
    try {
      expect(result.current).toEqual({
        kind: 'auth-recovery',
        target: { pathname: '/device-desktop', search: '?deviceId=device-1&vncSurface=isolated' },
      })
      expect(window.location.pathname).toBe('/login/oidc')
    } finally {
      unmount()
    }
  })

  test('pins a public fixture policy route and reports unavailable for an unpinned login URL', () => {
    window.history.replaceState({}, '', '/isolated-fixture?deviceId=fixture-1&surface=isolated')
    const service = createIsolatedSurfaceRouteService({ storage: window.sessionStorage })
    const { result, unmount } = renderHook(() => useIsolatedSurfaceRouteState(true, service))
    unmount()
    expect(result.current).toEqual({
      kind: 'surface-ready',
      target: { pathname: '/isolated-fixture', search: '?deviceId=fixture-1&surface=isolated' },
    })

    window.sessionStorage.clear()
    window.history.replaceState({}, '', '/login')
    const noPinService = createIsolatedSurfaceRouteService({ storage: window.sessionStorage })
    const second = renderHook(() => useIsolatedSurfaceRouteState(true, noPinService))
    expect(second.result.current).toEqual({ kind: 'surface-unavailable' })
    second.unmount()
  })

  test('a disabled hook never starts or subscribes to the domain service', () => {
    const service = {
      subscribe: vi.fn(() => () => {}),
      getSnapshot: vi.fn(() => ({
        kind: 'surface-ready' as const,
        target: { pathname: '/x', search: '' },
      })),
    }
    const { result } = renderHook(() => useIsolatedSurfaceRouteState(false, service))
    expect(result.current).toEqual({ kind: 'surface-unavailable' })
    expect(service.subscribe).not.toHaveBeenCalled()
    expect(service.getSnapshot).not.toHaveBeenCalled()
  })
})
