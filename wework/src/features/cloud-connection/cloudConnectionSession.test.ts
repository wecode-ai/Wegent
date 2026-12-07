import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TFunction } from 'i18next'
import type { User } from '@/types/api'

const updateAppPreferencesMock = vi.fn()
const getAppPreferencesMock = vi.fn()
const prepareDesktopCloudAuthorizationMock = vi.fn()
const commitDesktopCloudAuthorizationMock = vi.fn()
const discardDesktopCloudAuthorizationMock = vi.fn()
const clearDesktopCloudCredentialsMock = vi.fn()
const checkCloudHealthMock = vi.fn()
const fetchCloudConfigMock = vi.fn()
const createWeworkAuthSessionMock = vi.fn()
const pollWeworkAuthSessionMock = vi.fn()
const fetchCloudUserMock = vi.fn()

vi.mock('@/desktop/appPreferences', () => ({
  getAppPreferences: (...args: unknown[]) => getAppPreferencesMock(...args),
  updateAppPreferences: (...args: unknown[]) => updateAppPreferencesMock(...args),
}))

vi.mock('@/desktop/cloudCredentials', () => ({
  prepareDesktopCloudAuthorization: (...args: unknown[]) =>
    prepareDesktopCloudAuthorizationMock(...args),
  commitDesktopCloudAuthorization: (...args: unknown[]) =>
    commitDesktopCloudAuthorizationMock(...args),
  discardDesktopCloudAuthorization: (...args: unknown[]) =>
    discardDesktopCloudAuthorizationMock(...args),
  clearDesktopCloudCredentials: (...args: unknown[]) => clearDesktopCloudCredentialsMock(...args),
  refreshDesktopCloudAccessToken: vi.fn(),
  DesktopCloudCredentialError: class DesktopCloudCredentialError extends Error {
    code: string
    status: number | null
    constructor(code: string, message: string, status: number | null = null) {
      super(message)
      this.code = code
      this.status = status
    }
  },
}))

vi.mock('@/desktop/systemResume', () => ({
  subscribeSystemResume: () => () => {},
}))

vi.mock('@/telemetry/client', () => ({
  track: vi.fn(),
}))

vi.mock('./cloudConnectionRequests', () => ({
  checkCloudHealth: (...args: unknown[]) => checkCloudHealthMock(...args),
  fetchCloudConfig: (...args: unknown[]) => fetchCloudConfigMock(...args),
  createWeworkAuthSession: (...args: unknown[]) => createWeworkAuthSessionMock(...args),
  pollWeworkAuthSession: (...args: unknown[]) => pollWeworkAuthSessionMock(...args),
  fetchCloudUser: (...args: unknown[]) => fetchCloudUserMock(...args),
  rawErrorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

import { createCloudConnectionSession } from './cloudConnectionSession'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const TEST_USER: User = {
  id: 7,
  user_name: 'example-user',
  email: 'example@example.test',
  is_active: true,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
}

const translate = ((key: string, fallback?: string) => fallback ?? key) as unknown as TFunction

describe('createCloudConnectionSession', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    getAppPreferencesMock.mockResolvedValue({ cloudConnection: null })
    updateAppPreferencesMock.mockResolvedValue({})
    prepareDesktopCloudAuthorizationMock.mockResolvedValue({
      authorizationId: 'auth-1',
      publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'test-key' },
    })
    commitDesktopCloudAuthorizationMock.mockResolvedValue(undefined)
    discardDesktopCloudAuthorizationMock.mockResolvedValue(undefined)
    clearDesktopCloudCredentialsMock.mockResolvedValue(undefined)
    checkCloudHealthMock.mockResolvedValue(undefined)
    fetchCloudConfigMock.mockResolvedValue({ webUrl: 'http://127.0.0.1:3000' })
    createWeworkAuthSessionMock.mockResolvedValue({
      session_id: 'session-1',
      poll_token: 'poll-1',
      authorize_url: 'http://127.0.0.1:3000/authorize',
      web_url: 'http://127.0.0.1:3000',
      expires_at: Math.floor(Date.now() / 1000) + 60,
      poll_interval_seconds: 0.001,
    })
    pollWeworkAuthSessionMock.mockResolvedValue({
      status: 'approved',
      accessToken: 'access-token-1',
      credentialMode: 'desktop_refresh',
    })
    fetchCloudUserMock.mockResolvedValue(TEST_USER)
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('awaits desktop app preference persistence before publishing connected state', async () => {
    const preferenceWrite = deferred<Record<string, unknown>>()
    updateAppPreferencesMock.mockReturnValueOnce(preferenceWrite.promise)

    const session = createCloudConnectionSession(translate)
    const unsubscribe = session.subscribe(() => {})
    try {
      const loginPromise = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8000')

      await vi.waitFor(() => {
        expect(updateAppPreferencesMock).toHaveBeenCalledTimes(1)
      })
      expect(updateAppPreferencesMock).toHaveBeenCalledWith({
        cloudConnection: expect.objectContaining({
          backendUrl: 'http://127.0.0.1:8000',
          credentialMode: 'desktop_refresh',
          user: TEST_USER,
        }),
      })
      // Connected UI state must not appear before app-preferences.json write finishes.
      expect(session.getSnapshot().isConnected).toBe(false)

      preferenceWrite.resolve({})
      await expect(loginPromise).resolves.toEqual(TEST_USER)
      expect(session.getSnapshot().isConnected).toBe(true)
      expect(session.getSnapshot().user).toEqual(TEST_USER)
    } finally {
      unsubscribe()
    }
  })

  it('clears persisted cloud connection if disconnected while preference write is in flight', async () => {
    const preferenceWrite = deferred<Record<string, unknown>>()
    updateAppPreferencesMock.mockReturnValueOnce(preferenceWrite.promise).mockResolvedValue({})

    const session = createCloudConnectionSession(translate)
    const unsubscribe = session.subscribe(() => {})
    try {
      const loginPromise = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8000')

      await vi.waitFor(() => {
        expect(updateAppPreferencesMock).toHaveBeenCalledTimes(1)
      })
      session.getSnapshot().disconnect()
      preferenceWrite.resolve({})

      await expect(loginPromise).rejects.toThrow('Cloud connection was cancelled')
      expect(session.getSnapshot().isConnected).toBe(false)
      expect(updateAppPreferencesMock).toHaveBeenLastCalledWith({ cloudConnection: null })
    } finally {
      unsubscribe()
    }
  })
})
