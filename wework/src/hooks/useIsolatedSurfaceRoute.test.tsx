import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
  ISOLATED_SURFACE_PINNED_TARGET_KEY,
  resetIsolatedSurfacePinnedTargetForTests,
} from '@/lib/isolatedSurfaceRouteState'
import { useIsolatedSurfaceRouteState } from './useIsolatedSurfaceRoute'

const target = '/device-desktop?deviceId=device-1&vncSurface=isolated'

describe('useIsolatedSurfaceRouteState', () => {
  beforeEach(() => {
    resetIsolatedSurfacePinnedTargetForTests()
    sessionStorage.clear()
    window.history.replaceState({}, '', target)
  })

  afterEach(() => {
    window.history.replaceState({}, '', '/')
  })

  test('pins the host-validated target, ignores drift and restores the URL without looping', () => {
    const { result } = renderHook(() => useIsolatedSurfaceRouteState(true, true))
    expect(result.current).toEqual({
      kind: 'surface-ready',
      target: { pathname: '/device-desktop', search: '?deviceId=device-1&vncSurface=isolated' },
    })
    expect(JSON.parse(sessionStorage.getItem(ISOLATED_SURFACE_PINNED_TARGET_KEY) ?? '{}')).toEqual({
      pathname: '/device-desktop',
      search: '?deviceId=device-1&vncSurface=isolated',
    })

    act(() => window.history.pushState({}, '', '/plugins'))
    act(() => window.dispatchEvent(new PopStateEvent('popstate')))
    expect(result.current).toMatchObject({
      kind: 'surface-ready',
      target: { pathname: '/device-desktop' },
    })
    expect(window.location.pathname + window.location.search).toBe(target)

    act(() => window.history.pushState({}, '', '/settings/about'))
    act(() => window.dispatchEvent(new PopStateEvent('popstate')))
    expect(window.location.pathname).toBe('/device-desktop')
    expect(window.location.search).toBe('?deviceId=device-1&vncSurface=isolated')
  })

  test('pins a public fixture policy route the same way', () => {
    window.history.replaceState({}, '', '/isolated-fixture?deviceId=fixture-1&surface=isolated')
    const { result } = renderHook(() => useIsolatedSurfaceRouteState(true, true))
    expect(result.current).toEqual({
      kind: 'surface-ready',
      target: { pathname: '/isolated-fixture', search: '?deviceId=fixture-1&surface=isolated' },
    })
  })

  test('renders the unavailable state when the guest has no valid pinned target', () => {
    window.history.replaceState({}, '', '/login')
    const { result } = renderHook(() => useIsolatedSurfaceRouteState(true, true))
    expect(result.current).toEqual({ kind: 'surface-unavailable' })
  })
})
