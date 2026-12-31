import { beforeEach, describe, expect, test, vi } from 'vitest'
import { POST_LOGIN_REDIRECT_KEY } from './redirect'
import { createLoginPageSource, resolveLoginRedirectTarget } from './loginPageSource'

const navigateTo = vi.hoisted(() => vi.fn())
vi.mock('@/lib/navigation', () => ({ navigateTo }))

const pinned = '/device-desktop?deviceId=device-1&vncSurface=isolated'

describe('login redirect target', () => {
  beforeEach(() => {
    navigateTo.mockReset()
    sessionStorage.clear()
    window.history.replaceState({}, '', '/login')
  })

  test('prefers the pinned isolated surface target after a drifted 401', () => {
    // A drifted 401 stored another route before redirecting to /login.
    window.history.replaceState({}, '', '/settings/about')
    sessionStorage.setItem(POST_LOGIN_REDIRECT_KEY, '/settings/about')
    window.history.replaceState({}, '', '/login')
    expect(resolveLoginRedirectTarget(pinned)).toBe(pinned)

    const source = createLoginPageSource()
    const unsubscribe = source.subscribe(() => {}, {
      auth: {
        isLoading: false,
        user: { id: 1, user_name: 'alice' },
        login: vi.fn(),
        setupAdminPassword: vi.fn(),
      } as never,
      config: {
        loginMode: 'all',
        apiBaseUrl: 'https://cloud.example/api',
        appBasePath: '',
      } as never,
      redirectTarget: resolveLoginRedirectTarget(pinned),
      translate: key => key,
    })
    expect(navigateTo).toHaveBeenCalledWith(pinned)
    unsubscribe()
  })

  test('OIDC login stores the pinned target even if the stored key drifted', () => {
    sessionStorage.setItem(POST_LOGIN_REDIRECT_KEY, '/settings/about')
    const source = createLoginPageSource()
    const unsubscribe = source.subscribe(() => {}, {
      auth: { isLoading: false, user: null } as never,
      config: {
        loginMode: 'oidc',
        apiBaseUrl: 'https://cloud.example/api',
        appBasePath: '',
      } as never,
      redirectTarget: pinned,
      translate: key => key,
    })
    expect(sessionStorage.getItem(POST_LOGIN_REDIRECT_KEY)).toBe(pinned)
    unsubscribe()
  })
})
