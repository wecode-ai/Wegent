import { afterEach, describe, expect, test, vi } from 'vitest'
import { createIsolatedSurfaceRouteService } from './isolatedSurfaceRouteService'

const target = '/device-desktop?deviceId=device-1&vncSurface=isolated'

function throwingStorage(): Storage {
  return {
    get length() {
      return 0
    },
    clear: () => {},
    getItem: () => {
      throw new Error('denied')
    },
    key: () => null,
    removeItem: () => {},
    setItem: () => {
      throw new Error('quota')
    },
  } as unknown as Storage
}

afterEach(() => {
  window.history.replaceState({}, '', '/')
  window.sessionStorage.clear()
})

describe('isolatedSurfaceRouteService storage isolation', () => {
  test('keeps the in-memory pin and converges drift when storage setItem throws', () => {
    window.history.replaceState({}, '', target)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const service = createIsolatedSurfaceRouteService({ storage: throwingStorage() })
    const listener = vi.fn()
    let stop = () => {}
    try {
      expect(() => {
        stop = service.subscribe(listener)
      }).not.toThrow()
      expect(service.getSnapshot()).toEqual({
        kind: 'surface-ready',
        target: { pathname: '/device-desktop', search: '?deviceId=device-1&vncSurface=isolated' },
      })
      window.history.pushState({}, '', '/settings/about')
      window.dispatchEvent(new PopStateEvent('popstate'))
      expect(service.getSnapshot()).toEqual({
        kind: 'surface-ready',
        target: { pathname: '/device-desktop', search: '?deviceId=device-1&vncSurface=isolated' },
      })
      expect(window.location.pathname + window.location.search).toBe(target)
    } finally {
      stop()
      warn.mockRestore()
    }
  })

  test('survives getItem/setItem exceptions and exposes a stable snapshot reference when unchanged', () => {
    window.history.replaceState({}, '', '/login')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const service = createIsolatedSurfaceRouteService({ storage: throwingStorage() })
      expect(() => service.subscribe(() => {})()).not.toThrow()
      expect(service.getSnapshot()).toEqual({ kind: 'surface-unavailable' })
      const before = service.getSnapshot()
      window.dispatchEvent(new PopStateEvent('popstate'))
      expect(service.getSnapshot()).toBe(before)
    } finally {
      warn.mockRestore()
    }
  })
})
