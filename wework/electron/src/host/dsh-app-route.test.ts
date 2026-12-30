import { describe, expect, test } from 'vitest'
import { resolveDshAppRoute } from './dsh-app-route.js'
import { SmartAppWindows } from './smart-app-windows.js'

describe('resolveDshAppRoute', () => {
  test.each([
    ['http://127.0.0.1:8000', 'popout'],
    ['http://127.0.0.1:8000/', '/popout'],
  ])('routes auxiliary windows through the Wework DSH app', (baseUrl, route) => {
    expect(resolveDshAppRoute(baseUrl, route).toString()).toBe(
      'http://127.0.0.1:8000/wework/app/popout'
    )
  })

  test('removes stale query and hash values from the base URL', () => {
    expect(
      resolveDshAppRoute('http://127.0.0.1:8000/?old=value#section', 'system-drag').toString()
    ).toBe('http://127.0.0.1:8000/wework/app/system-drag')
  })

  test('preserves content query and hash when routing through the Wework app', () => {
    expect(
      resolveDshAppRoute(
        'http://127.0.0.1:8000/?old=value#stale',
        '/todo?projectId=project-1&workspaceTab=board-1#activity'
      ).toString()
    ).toBe(
      'http://127.0.0.1:8000/wework/app/todo?projectId=project-1&workspaceTab=board-1#activity'
    )
  })
})

describe('Smart app window ownership', () => {
  test('releases an installation only after its last owning window closes', () => {
    const windows = new SmartAppWindows()
    const main = 1
    for (const detached of [2, 3]) {
      windows.retain(main, 'canvas')
      windows.reserve(
        detached,
        resolveDshAppRoute('https://example.test', '/app/harness-can%76as?workspaceTab=second')
      )
      expect(windows.release(main, 'canvas')).toBe(false)
      expect(windows.unused('canvas')).toBe(false)
      windows.retain(detached, 'canvas')
      windows.retain(detached, 'other')
      expect(windows.release(99, 'canvas')).toBe(false)
      expect(windows.release(main, 'canvas')).toBe(false)
      expect(windows.unused('canvas')).toBe(false)
      expect(windows.restore(detached, new Set(['canvas']))).toEqual(['other'])
      windows.returnPinned(detached, main, [
        { kind: 'smart_app', installationId: 'canvas' },
        { kind: 'smart_app', installationId: 'unrelated' },
      ])
      expect(windows.unused('unrelated')).toBe(true)
      expect(windows.close(detached)).toEqual([])
      expect(windows.release(detached, 'canvas')).toBe(false)
      expect(windows.release(main, 'canvas')).toBe(true)
      expect(windows.release(main, 'canvas')).toBe(false)
      expect(windows.unused('canvas')).toBe(true)
    }
  })
})
