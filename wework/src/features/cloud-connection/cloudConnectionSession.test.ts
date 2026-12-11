import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TFunction } from 'i18next'
import type { User } from '@/types/api'
import { PreferencesStore } from '../../../electron/src/host/preferences-store'
import {
  CLOUD_CONNECTION_INVALIDATED_AT_KEY,
  readCloudConnection,
} from '../../../electron/src/host/cloud-connection-profile'
import { RendererStorageStore } from '../../../electron/src/host/renderer-storage-store'

const invokeDesktopHostMock = vi.fn()
const isElectronRuntimeMock = vi.fn(() => false)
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

vi.mock('@/api/dsh/desktopHost', () => ({
  invokeDesktopHost: (...args: unknown[]) => invokeDesktopHostMock(...args),
}))

vi.mock('@/lib/runtime-environment', () => ({
  isElectronRuntime: () => isElectronRuntimeMock(),
}))

vi.mock('@/desktop/appPreferences', () => ({
  getAppPreferences: (...args: unknown[]) => getAppPreferencesMock(...args),
  getReadableAppPreferences: (...args: unknown[]) => getAppPreferencesMock(...args),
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
import {
  readCommittedCloudConnectionPreferenceInvalidated,
  readStoredCloudConnection,
} from './cloudConnectionStorage'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function expectConfirmedDisconnect(result: Promise<boolean>): Promise<void> {
  const settled = vi.fn()
  void result.then(settled, settled)
  await vi.waitFor(() => expect(settled).toHaveBeenCalledExactlyOnceWith(true))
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
    isElectronRuntimeMock.mockReturnValue(false)
    invokeDesktopHostMock.mockReset()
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
    const unsubscribe = session.subscribe(() => {}, translate)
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
    const unsubscribe = session.subscribe(() => {}, translate)
    try {
      const loginPromise = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8000')

      await vi.waitFor(() => {
        expect(updateAppPreferencesMock).toHaveBeenCalledTimes(1)
      })
      const disconnect = session.getSnapshot().disconnect()
      expect(session.getSnapshot().status).toBe('disconnecting')
      // Disconnect clear must wait behind the in-flight preference write rather than racing it.
      expect(updateAppPreferencesMock).toHaveBeenCalledTimes(1)
      preferenceWrite.resolve({})

      await expect(loginPromise).rejects.toThrow('Cloud connection was cancelled')
      expect(session.getSnapshot().isConnected).toBe(false)
      await vi.waitFor(() => {
        expect(updateAppPreferencesMock).toHaveBeenLastCalledWith({ cloudConnection: null })
      })
      expect(updateAppPreferencesMock).toHaveBeenCalledTimes(2)
      await expect(disconnect).resolves.toBe(true)
      expect(session.getSnapshot().status).toBe('disconnected')
    } finally {
      unsubscribe()
    }
  })

  it('does not let a cancelled login overwrite a newer sign-in after disconnect and reconnect', async () => {
    const secondUser: User = {
      ...TEST_USER,
      id: 8,
      user_name: 'second-user',
      email: 'second@example.test',
    }
    const firstWrite = deferred<Record<string, unknown>>()
    const secondWrite = deferred<Record<string, unknown>>()
    const persistedWrites: Array<{ cloudConnection: unknown }> = []
    updateAppPreferencesMock.mockImplementation((patch: { cloudConnection: unknown }) => {
      persistedWrites.push(patch)
      if (persistedWrites.length === 1) return firstWrite.promise
      if (persistedWrites.length === 2) return secondWrite.promise
      return Promise.resolve({})
    })
    prepareDesktopCloudAuthorizationMock
      .mockResolvedValueOnce({
        authorizationId: 'auth-1',
        publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'test-key-1' },
      })
      .mockResolvedValueOnce({
        authorizationId: 'auth-2',
        publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'test-key-2' },
      })
    pollWeworkAuthSessionMock
      .mockResolvedValueOnce({
        status: 'approved',
        accessToken: 'access-token-1',
        credentialMode: 'desktop_refresh',
      })
      .mockResolvedValueOnce({
        status: 'approved',
        accessToken: 'access-token-2',
        credentialMode: 'desktop_refresh',
      })
    fetchCloudUserMock.mockResolvedValueOnce(TEST_USER).mockResolvedValueOnce(secondUser)

    const session = createCloudConnectionSession(translate)
    const unsubscribe = session.subscribe(() => {}, translate)
    try {
      const firstLogin = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8000')
      await vi.waitFor(() => {
        expect(persistedWrites).toHaveLength(1)
      })

      // Disconnect while the first login's preference write is still in flight,
      // then immediately start and commit a second login.
      const disconnected = session.getSnapshot().disconnect()
      const secondLogin = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8001')

      await vi.waitFor(() => {
        expect(commitDesktopCloudAuthorizationMock).toHaveBeenCalledTimes(2)
      })
      // Second login is waiting for its own serialized preference write.
      expect(session.getSnapshot().isConnected).toBe(false)

      firstWrite.resolve({})
      await expect(firstLogin).rejects.toThrow('Cloud connection was cancelled')

      await vi.waitFor(() => {
        expect(persistedWrites).toHaveLength(2)
      })
      // Superseded disconnect clear is skipped and the stale login must never clear the new login.
      expect(persistedWrites[1]).toEqual({
        cloudConnection: expect.objectContaining({
          backendUrl: 'http://127.0.0.1:8001',
          user: secondUser,
        }),
      })
      expect(session.getSnapshot().isConnected).toBe(false)

      secondWrite.resolve({})
      await expect(secondLogin).resolves.toEqual(secondUser)
      await expect(disconnected).resolves.toBe(false)
      await Promise.resolve()
      expect(session.getSnapshot().isConnected).toBe(true)
      expect(session.getSnapshot().backendUrl).toBe('http://127.0.0.1:8001')
      expect(session.getSnapshot().user).toEqual(secondUser)
      // Every preference write after the superseded first write belongs to the new sign-in;
      // neither disconnect nor the stale login may clear or overwrite it with null.
      expect(persistedWrites.length).toBeGreaterThanOrEqual(2)
      for (const write of persistedWrites.slice(1)) {
        expect(write).toEqual({
          cloudConnection: expect.objectContaining({
            backendUrl: 'http://127.0.0.1:8001',
            user: secondUser,
          }),
        })
      }
    } finally {
      unsubscribe()
    }
  })

  it('clears the old login while a reconnect is still polling, then persists the new login in order', async () => {
    const secondUser: User = {
      ...TEST_USER,
      id: 9,
      user_name: 'third-user',
      email: 'third@example.test',
    }
    const firstWrite = deferred<Record<string, unknown>>()
    const clearWrite = deferred<Record<string, unknown>>()
    const secondPoll = deferred<{
      status: 'approved'
      accessToken: string
      credentialMode: 'desktop_refresh'
    }>()
    const persistedWrites: Array<{ cloudConnection: unknown }> = []
    updateAppPreferencesMock.mockImplementation((patch: { cloudConnection: unknown }) => {
      persistedWrites.push(patch)
      if (persistedWrites.length === 1) return firstWrite.promise
      if (persistedWrites.length === 2) return clearWrite.promise
      return Promise.resolve({})
    })
    pollWeworkAuthSessionMock
      .mockResolvedValueOnce({
        status: 'approved',
        accessToken: 'access-token-1',
        credentialMode: 'desktop_refresh',
      })
      .mockReturnValueOnce(secondPoll.promise)
    fetchCloudUserMock.mockResolvedValueOnce(TEST_USER).mockResolvedValueOnce(secondUser)

    const session = createCloudConnectionSession(translate)
    const unsubscribe = session.subscribe(() => {}, translate)
    try {
      const firstLogin = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8000')
      await vi.waitFor(() => {
        expect(persistedWrites).toHaveLength(1)
      })

      const disconnect = session.getSnapshot().disconnect()
      await expectConfirmedDisconnect(disconnect)
      expect(session.getSnapshot().status).toBe('disconnected')
      // The browser marker has confirmed disconnect, even as the old
      // preference write still blocks the durable clear.
      expect(persistedWrites).toHaveLength(1)
      const secondLogin = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8002')
      await vi.waitFor(() => {
        expect(pollWeworkAuthSessionMock).toHaveBeenCalledTimes(2)
      })

      // Old write finishes before the second login commits: disconnect clear must land first.
      firstWrite.resolve({})
      await expect(firstLogin).rejects.toThrow('Cloud connection was cancelled')
      await vi.waitFor(() => {
        expect(persistedWrites).toHaveLength(2)
      })
      expect(persistedWrites[1]).toEqual({ cloudConnection: null })

      // Second login commits while the disconnect clear is still in flight; its write runs after clear.
      secondPoll.resolve({
        status: 'approved',
        accessToken: 'access-token-2',
        credentialMode: 'desktop_refresh',
      })
      await vi.waitFor(() => {
        expect(commitDesktopCloudAuthorizationMock).toHaveBeenCalledTimes(2)
      })
      expect(persistedWrites).toHaveLength(2)
      expect(session.getSnapshot().isConnected).toBe(false)

      clearWrite.resolve({})
      await expect(secondLogin).resolves.toEqual(secondUser)
      await Promise.resolve()
      expect(session.getSnapshot().isConnected).toBe(true)
      expect(session.getSnapshot().user).toEqual(secondUser)
      expect(persistedWrites.length).toBeGreaterThanOrEqual(3)
      for (const write of persistedWrites.slice(2)) {
        expect(write).toEqual({
          cloudConnection: expect.objectContaining({
            backendUrl: 'http://127.0.0.1:8002',
            user: secondUser,
          }),
        })
      }
    } finally {
      firstWrite.resolve({})
      clearWrite.resolve({})
      secondPoll.resolve({
        status: 'approved',
        accessToken: 'access-token-2',
        credentialMode: 'desktop_refresh',
      })
      unsubscribe()
    }
  })

  it('clears the disconnected candidate before preparing a reconnect while native commit is pending', async () => {
    const firstCommit = deferred<void>()
    let candidate = ''
    let preparation = 0
    prepareDesktopCloudAuthorizationMock.mockImplementation(async () => {
      candidate = `auth-${++preparation}`
      return { authorizationId: candidate, publicKey: { kty: 'EC' } }
    })
    clearDesktopCloudCredentialsMock.mockImplementation(async (authorizationId?: string) => {
      if (!authorizationId) candidate = ''
    })
    commitDesktopCloudAuthorizationMock.mockImplementation(async (authorizationId: string) => {
      if (authorizationId === 'auth-1') await firstCommit.promise
      else if (candidate !== authorizationId) throw new Error('Cloud authorization was cancelled')
    })
    const session = createCloudConnectionSession(translate)
    const unsubscribe = session.subscribe(() => {}, translate)
    try {
      const oldLogin = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8000')
      const cancelled = expect(oldLogin).rejects.toThrow('Cloud connection was cancelled')
      await vi.waitFor(() => expect(commitDesktopCloudAuthorizationMock).toHaveBeenCalledTimes(1))
      session.getSnapshot().disconnect()
      const newLogin = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8001')
      await vi.waitFor(() => expect(candidate).toBe('auth-2'))
      firstCommit.resolve()
      await cancelled
      await expect(newLogin).resolves.toEqual(TEST_USER)
      expect(session.getSnapshot().backendUrl).toBe('http://127.0.0.1:8001')
      expect(session.getSnapshot().isConnected).toBe(true)
    } finally {
      firstCommit.resolve()
      unsubscribe()
    }
  })

  it('does not let a superseded login publish or overwrite preferences when a second login commits without disconnect', async () => {
    const secondUser: User = {
      ...TEST_USER,
      id: 10,
      user_name: 'replacement-user',
      email: 'replacement@example.test',
    }
    const firstWrite = deferred<Record<string, unknown>>()
    const secondWrite = deferred<Record<string, unknown>>()
    const persistedWrites: Array<{ cloudConnection: unknown }> = []
    updateAppPreferencesMock.mockImplementation((patch: { cloudConnection: unknown }) => {
      persistedWrites.push(patch)
      if (persistedWrites.length === 1) return firstWrite.promise
      if (persistedWrites.length === 2) return secondWrite.promise
      return Promise.resolve({})
    })
    fetchCloudUserMock.mockResolvedValueOnce(TEST_USER).mockResolvedValueOnce(secondUser)

    const session = createCloudConnectionSession(translate)
    const unsubscribe = session.subscribe(() => {}, translate)
    try {
      const firstLogin = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8000')
      await vi.waitFor(() => {
        expect(persistedWrites).toHaveLength(1)
      })

      // Start a second login directly (without disconnect) while the first write is in flight.
      const secondLogin = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8003')
      await vi.waitFor(() => {
        expect(commitDesktopCloudAuthorizationMock).toHaveBeenCalledTimes(2)
      })

      // First write settles while second login's write is still pending: first login must NOT publish stale user.
      firstWrite.resolve({})
      await expect(firstLogin).resolves.toEqual(TEST_USER)
      expect(session.getSnapshot().isConnected).toBe(false)
      await vi.waitFor(() => {
        expect(persistedWrites).toHaveLength(2)
      })

      secondWrite.resolve({})
      await expect(secondLogin).resolves.toEqual(secondUser)
      await Promise.resolve()
      expect(session.getSnapshot().isConnected).toBe(true)
      expect(session.getSnapshot().backendUrl).toBe('http://127.0.0.1:8003')
      expect(session.getSnapshot().user).toEqual(secondUser)
      for (const write of persistedWrites.slice(1)) {
        expect(write).toEqual({
          cloudConnection: expect.objectContaining({
            backendUrl: 'http://127.0.0.1:8003',
            user: secondUser,
          }),
        })
      }
    } finally {
      unsubscribe()
    }
  })

  it('fails closed when desktop preference persistence rejects and recovers on retry', async () => {
    const secondUser: User = {
      ...TEST_USER,
      id: 11,
      user_name: 'recovered-user',
      email: 'recovered@example.test',
    }
    const diskError = new Error('disk full')
    const clearGate = deferred<Record<string, unknown>>()
    let secondAccountAttempts = 0
    updateAppPreferencesMock.mockImplementation(
      (patch: { cloudConnection?: { backendUrl?: string } | null }) => {
        if (patch.cloudConnection === null) return clearGate.promise
        if (patch.cloudConnection?.backendUrl === 'http://127.0.0.1:8004') {
          secondAccountAttempts += 1
          if (secondAccountAttempts === 1) {
            return Promise.reject(diskError)
          }
        }
        return Promise.resolve({})
      }
    )
    fetchCloudUserMock
      .mockResolvedValueOnce(TEST_USER)
      .mockResolvedValueOnce(secondUser)
      .mockResolvedValueOnce(secondUser)

    const session = createCloudConnectionSession(translate)
    const unsubscribe = session.subscribe(() => {}, translate)
    try {
      // First sign-in succeeds and persists the initial account.
      await expect(
        session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8000')
      ).resolves.toEqual(TEST_USER)
      expect(session.getSnapshot().isConnected).toBe(true)
      expect(session.getSnapshot().user).toEqual(TEST_USER)

      // Switching to a second account fails when app-preferences.json cannot be written:
      // must reject, clear stale browser/native credentials, and reset snapshot out of User A
      // so background refresh cannot silently reconnect stale identity.
      const failed = vi.fn()
      const failedLogin = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8004')
      void failedLogin.then(failed, failed)
      // The native cleanup and durable marker settle while the queued
      // preference clear stays pending.
      await vi.waitFor(() => expect(failed).toHaveBeenCalledExactlyOnceWith(diskError))
      expect(session.getSnapshot().isConnected).toBe(false)
      expect(session.getSnapshot().status).toBe('error')
      expect(session.getSnapshot().user).toBeNull()
      expect(session.getSnapshot().backendUrl).toBeUndefined()
      expect(session.getSnapshot().apiBaseUrl).toBeUndefined()
      expect(readStoredCloudConnection()).toBeNull()
      expect(clearDesktopCloudCredentialsMock).toHaveBeenCalledTimes(1)
      await expect(session.getSnapshot().refreshUser()).resolves.toBeNull()
      expect(session.getSnapshot().isConnected).toBe(false)

      // Retrying after storage recovers persists the new account and connects cleanly.
      const retry = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8004')
      await vi.waitFor(() => expect(commitDesktopCloudAuthorizationMock).toHaveBeenCalledTimes(3))
      expect(updateAppPreferencesMock).toHaveBeenLastCalledWith({ cloudConnection: null })
      expect(session.getSnapshot().isConnected).toBe(false)
      clearGate.resolve({})
      await expect(retry).resolves.toEqual(secondUser)
      expect(session.getSnapshot().isConnected).toBe(true)
      expect(session.getSnapshot().user).toEqual(secondUser)
      expect(updateAppPreferencesMock).toHaveBeenLastCalledWith({
        cloudConnection: expect.objectContaining({
          backendUrl: 'http://127.0.0.1:8004',
          user: secondUser,
        }),
      })
    } finally {
      clearGate.resolve({})
      unsubscribe()
    }
  })

  it.each([false, true])(
    'transitions out of stale connected state while another login is polling (rollback fails: %s)',
    async failRollback => {
      const secondUser: User = {
        ...TEST_USER,
        id: 12,
        user_name: 'failed-persist-user',
        email: 'failed-persist@example.test',
      }
      const failingWrite = deferred<Record<string, unknown>>()
      const secondPoll = deferred<{ status: 'declined' }>()
      if (failRollback) {
        isElectronRuntimeMock.mockReturnValue(true)
        invokeDesktopHostMock.mockImplementation(async (method: string) => {
          if (method === 'rendererStorage.readValue') return null
          if (method === 'rendererStorage.update') throw new Error('marker unavailable')
          throw new Error(`Unexpected desktop host method: ${method}`)
        })
      }
      updateAppPreferencesMock.mockImplementation(
        (patch: { cloudConnection?: { backendUrl?: string } | null }) => {
          if (patch.cloudConnection?.backendUrl === 'http://127.0.0.1:8005') {
            return failingWrite.promise
          }
          if (failRollback && patch.cloudConnection === null) {
            return Promise.reject(new Error('preferences unavailable'))
          }
          return Promise.resolve({})
        }
      )
      fetchCloudUserMock.mockResolvedValueOnce(TEST_USER).mockResolvedValueOnce(secondUser)

      const session = createCloudConnectionSession(translate)
      const unsubscribe = session.subscribe(() => {}, translate)
      try {
        await expect(
          session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8000')
        ).resolves.toEqual(TEST_USER)
        expect(session.getSnapshot().isConnected).toBe(true)

        const firstSwitch = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8005')
        await vi.waitFor(() => {
          expect(commitDesktopCloudAuthorizationMock).toHaveBeenCalledTimes(2)
        })

        // Start a third login that blocks during polling before the second login's preference write rejects.
        pollWeworkAuthSessionMock.mockImplementationOnce(() => secondPoll.promise)
        const thirdLogin = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8006')
        await vi.waitFor(() => {
          expect(pollWeworkAuthSessionMock).toHaveBeenCalledTimes(3)
        })

        failingWrite.reject(new Error('disk full'))
        await expect(firstSwitch).rejects.toThrow('disk full')
        expect(session.getSnapshot().isConnected).toBe(false)
        expect(session.getSnapshot().status).toBe('connecting')
        expect(session.getSnapshot().user).toBeNull()

        // Cancelling the polling login must NOT restore stale User A as connected.
        secondPoll.resolve({ status: 'declined' })
        await expect(thirdLogin).rejects.toThrow()
        expect(session.getSnapshot().isConnected).toBe(false)
        expect(session.getSnapshot().status).toBe(failRollback ? 'disconnect_failed' : 'error')
        expect(session.getSnapshot().user).toBeNull()
      } finally {
        unsubscribe()
      }
    }
  )

  it.each([false, true])(
    'does not restore stale legacy account after failed switch and durable cleanup (marker initially fails: %s)',
    async failMarker => {
      const root = await mkdtemp(join(tmpdir(), 'wework-cloud-restart-'))
      let hostStore = new RendererStorageStore(root)
      let preferences = new PreferencesStore(root)
      let markerWritable = !failMarker
      isElectronRuntimeMock.mockReturnValue(true)
      invokeDesktopHostMock.mockImplementation(async (method: string, params: unknown) => {
        if (method === 'rendererStorage.initialize') {
          const { entries } = params as { entries: Record<string, string> }
          return hostStore.initialize(entries)
        }
        if (method === 'rendererStorage.readValue') {
          return hostStore.readValue((params as { key: string }).key)
        }
        if (method === 'rendererStorage.update') {
          if (!markerWritable) throw new Error('marker read-only')
          await hostStore.update(
            params as { clear: boolean; changes: Record<string, string | null> }
          )
          return { persisted: true }
        }
        throw new Error(`Unexpected desktop host method: ${method}`)
      })
      const legacyExpiry = Date.now() + 3_600_000
      const staleLegacyPreference = {
        backendUrl: 'http://127.0.0.1:8000',
        apiBaseUrl: 'http://127.0.0.1:8000/api',
        socketBaseUrl: 'http://127.0.0.1:8000',
        socketPath: '/socket.io',
        webUrl: 'http://127.0.0.1:3000',
        credentialMode: 'legacy_access_token' as const,
        token: 'unexpired-legacy-token',
        tokenExpiresAt: legacyExpiry,
        user: TEST_USER,
        connectedAt: new Date(Date.now() + (failMarker ? 60_000 : -60_000)).toISOString(),
      }
      const secondUser: User = {
        ...TEST_USER,
        id: 13,
        user_name: 'switch-target-user',
        email: 'switch-target@example.test',
      }
      let diskWritable = false
      getAppPreferencesMock.mockImplementation(() => preferences.read())
      updateAppPreferencesMock.mockImplementation(
        async (patch: { cloudConnection?: Record<string, unknown> | null }) => {
          if (!diskWritable) {
            throw new Error('disk read-only')
          }
          return preferences.update(patch)
        }
      )
      fetchCloudUserMock.mockResolvedValueOnce(TEST_USER).mockResolvedValueOnce(secondUser)
      prepareDesktopCloudAuthorizationMock.mockResolvedValueOnce({
        authorizationId: 'auth-failed-switch',
        publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'test-key' },
      })

      try {
        await preferences.update({ cloudConnection: staleLegacyPreference })
        await hostStore.initialize({})
        // Start from the existing legacy account on disk.
        const firstSession = createCloudConnectionSession(translate)
        const unsubscribeFirst = firstSession.subscribe(() => {}, translate)
        try {
          await vi.waitFor(() => {
            expect(firstSession.getSnapshot().isConnected).toBe(true)
          })
          expect(firstSession.getSnapshot().user).toEqual(TEST_USER)

          // Account switch fails both persisting Account B and clearing app-preferences.json.
          await expect(
            firstSession.getSnapshot().connectWithAuthorization('http://127.0.0.1:8007')
          ).rejects.toThrow('disk read-only')
          expect(firstSession.getSnapshot().isConnected).toBe(false)
          expect(clearDesktopCloudCredentialsMock).toHaveBeenCalledTimes(1)
          expect(clearDesktopCloudCredentialsMock).toHaveBeenCalledWith('auth-failed-switch')
          expect((await preferences.read()).cloudConnection).toEqual(staleLegacyPreference)
          if (failMarker) {
            expect(firstSession.getSnapshot()).toMatchObject({
              status: 'disconnect_failed',
              connectedAt: staleLegacyPreference.connectedAt,
              error: 'workbench.cloud_connection_disconnect_failed_desc',
              user: null,
            })
            expect(await readCloudConnection(preferences, hostStore)).toEqual(staleLegacyPreference)
            // A newer, declined authorization cannot turn the pending cleanup
            // warning back into an ordinary login failure.
            pollWeworkAuthSessionMock.mockResolvedValueOnce({ status: 'declined' })
            await expect(
              firstSession.getSnapshot().connectWithAuthorization('http://127.0.0.1:8008')
            ).rejects.toThrow()
            expect(firstSession.getSnapshot().status).toBe('disconnect_failed')
            localStorage.removeItem(CLOUD_CONNECTION_INVALIDATED_AT_KEY)
            markerWritable = true
            await expect(firstSession.getSnapshot().disconnect()).resolves.toBe(true)
            expect(firstSession.getSnapshot().status).toBe('disconnected')
          } else {
            expect(firstSession.getSnapshot().status).toBe('error')
          }
          expect(await readCloudConnection(preferences, hostStore)).toBeNull()
        } finally {
          unsubscribeFirst()
        }

        // Close host store, clear browser localStorage, and re-open a fresh RendererStorageStore
        // from disk to simulate a real Electron restart with stale app-preferences.json still on disk.
        await hostStore.close()
        await preferences.close()
        localStorage.clear()
        hostStore = new RendererStorageStore(root)
        preferences = new PreferencesStore(root)
        expect(await hostStore.read()).toHaveProperty('wework.cloudConnection.invalidatedAt')

        diskWritable = true
        const restartedSession = createCloudConnectionSession(translate)
        const unsubscribeRestarted = restartedSession.subscribe(() => {}, translate)
        try {
          await vi.waitFor(async () => {
            expect((await preferences.read()).cloudConnection).toBeNull()
          })
          expect(restartedSession.getSnapshot().isConnected).toBe(false)
          expect(restartedSession.getSnapshot().status).toBe('disconnected')
          expect(restartedSession.getSnapshot().user).toBeNull()
          expect(readStoredCloudConnection()).toBeNull()
        } finally {
          unsubscribeRestarted()
        }
      } finally {
        await hostStore.close()
        await preferences.close()
        await rm(root, { recursive: true, force: true })
      }
    }
  )

  it.each([
    { failPreference: true, failMarker: true },
    { failPreference: true, failMarker: false },
    { failPreference: false, failMarker: true },
  ])(
    'confirms the first durable disconnect with preference failure $failPreference and marker failure $failMarker',
    async ({ failPreference, failMarker }) => {
      const root = await mkdtemp(join(tmpdir(), 'wework-cloud-disconnect-'))
      let preferences = new PreferencesStore(root)
      let storage = new RendererStorageStore(root)
      const profile = {
        backendUrl: 'http://127.0.0.1:8000',
        apiBaseUrl: 'http://127.0.0.1:8000/api',
        socketBaseUrl: 'http://127.0.0.1:8000',
        socketPath: '/socket.io',
        credentialMode: 'legacy_access_token',
        token: 'legacy-token',
        tokenExpiresAt: Date.now() + 3_600_000,
        user: TEST_USER,
        connectedAt: new Date(Date.now() - 60_000).toISOString(),
      }
      const preferenceGate = deferred<void>()
      const markerGate = deferred<void>()
      const preferenceStarted = deferred<void>()
      const preferenceFinished = deferred<void>()
      const markerStarted = deferred<void>()
      const markerFinished = deferred<void>()
      const config = deferred<{ webUrl: string }>()
      const user = deferred<User>()
      let failWrites = true
      isElectronRuntimeMock.mockReturnValue(true)
      fetchCloudConfigMock.mockReturnValue(config.promise)
      fetchCloudUserMock.mockReturnValue(user.promise)
      getAppPreferencesMock.mockImplementation(() => preferences.read())
      updateAppPreferencesMock.mockImplementation(async (patch: Record<string, unknown>) => {
        if (patch.cloudConnection === null) {
          preferenceStarted.resolve()
          try {
            await preferenceGate.promise
            if (failWrites && failPreference) throw new Error('preferences write failed')
            return await preferences.update(patch)
          } finally {
            preferenceFinished.resolve()
          }
        }
        return preferences.update(patch)
      })
      invokeDesktopHostMock.mockImplementation(async (method: string, params: unknown) => {
        if (method === 'rendererStorage.readValue') {
          return storage.readValue((params as { key: string }).key)
        }
        if (method === 'rendererStorage.update') {
          markerStarted.resolve()
          try {
            await markerGate.promise
            if (failWrites && failMarker) throw new Error('marker write failed')
            await storage.update(
              params as { clear: boolean; changes: Record<string, string | null> }
            )
            return { persisted: true }
          } finally {
            markerFinished.resolve()
          }
        }
        throw new Error(`Unexpected desktop host method: ${method}`)
      })
      try {
        await preferences.update({ cloudConnection: profile })
        await storage.initialize({})
        const session = createCloudConnectionSession(translate)
        const unsubscribe = session.subscribe(() => {}, translate)
        try {
          await vi.waitFor(() => expect(session.getSnapshot().isConnected).toBe(true))
          const disconnect = session.getSnapshot().disconnect()
          expect(session.getSnapshot()).toMatchObject({
            status: 'disconnecting',
            isConnected: false,
            token: null,
          })
          expect(session.getSnapshot().disconnect()).toBe(disconnect)
          expect(readStoredCloudConnection()).toBeNull()
          await Promise.all([preferenceStarted.promise, markerStarted.promise])
          const failed = failPreference && failMarker
          if (!failPreference) {
            preferenceGate.resolve()
          } else {
            markerGate.resolve()
          }
          if (!failed) {
            // Leave the failing write blocked while the successful write
            // confirms disconnect, including the host's actual restore path.
            await expectConfirmedDisconnect(disconnect)
            expect(session.getSnapshot().status).toBe('disconnected')
            expect(await readCloudConnection(preferences, storage)).toBeNull()
            expect(session.getSnapshot().disconnect()).toBe(disconnect)
          } else {
            // One failure cannot report a terminal error while the other
            // durable write still has a chance to succeed.
            await markerFinished.promise
            expect(session.getSnapshot().status).toBe('disconnecting')
            expect(session.getSnapshot().disconnect()).toBe(disconnect)
          }
          preferenceGate.resolve()
          markerGate.resolve()
          await Promise.all([preferenceFinished.promise, markerFinished.promise])
          await readCommittedCloudConnectionPreferenceInvalidated()
          if (failed) {
            await expect(disconnect).resolves.toBe(false)
            expect(session.getSnapshot()).toMatchObject({
              status: 'disconnect_failed',
              isConnected: false,
              error: 'workbench.cloud_connection_disconnect_failed_desc',
            })
            expect(await readCloudConnection(preferences, storage)).toEqual(profile)
            failWrites = false
            await expect(session.getSnapshot().disconnect()).resolves.toBe(true)
            await readCommittedCloudConnectionPreferenceInvalidated()
          }
          expect(session.getSnapshot().status).toBe('disconnected')
          expect(await readCloudConnection(preferences, storage)).toBeNull()
        } finally {
          config.resolve({ webUrl: 'http://127.0.0.1:3000' })
          user.resolve(TEST_USER)
          unsubscribe()
        }

        await preferences.close()
        await storage.close()
        localStorage.clear()
        preferences = new PreferencesStore(root)
        storage = new RendererStorageStore(root)
        failWrites = false
        const restarted = createCloudConnectionSession(translate)
        const restoredUsers: Array<User | null> = []
        const unsubscribeRestarted = restarted.subscribe(
          () => restoredUsers.push(restarted.getSnapshot().user),
          translate
        )
        try {
          await vi.waitFor(() => expect(restarted.getSnapshot().status).toBe('disconnected'))
          expect(restoredUsers.every(value => value === null)).toBe(true)
          expect(readStoredCloudConnection()).toBeNull()
        } finally {
          unsubscribeRestarted()
        }
      } finally {
        preferenceGate.resolve()
        markerGate.resolve()
        config.resolve({ webUrl: 'http://127.0.0.1:3000' })
        user.resolve(TEST_USER)
        await readCommittedCloudConnectionPreferenceInvalidated()
        await preferences.close()
        await storage.close()
        await rm(root, { recursive: true, force: true })
      }
    }
  )

  it('allows a synchronous subscriber to retry after both disconnect writes fail', async () => {
    let failWrites = true
    const retry = vi.fn<() => Promise<boolean>>()
    isElectronRuntimeMock.mockReturnValue(true)
    updateAppPreferencesMock.mockImplementation(async patch => {
      if (failWrites && patch.cloudConnection === null) throw new Error('preferences write failed')
      return {}
    })
    invokeDesktopHostMock.mockImplementation(async (method: string) => {
      if (method === 'rendererStorage.readValue') return null
      if (method === 'rendererStorage.update') {
        if (failWrites) throw new Error('marker write failed')
        return { persisted: true }
      }
      throw new Error(`Unexpected desktop host method: ${method}`)
    })
    const session = createCloudConnectionSession(translate)
    retry.mockImplementation(() => {
      failWrites = false
      return session.getSnapshot().disconnect()
    })
    const unsubscribe = session.subscribe(() => {
      if (session.getSnapshot().status === 'disconnect_failed') retry()
    }, translate)
    try {
      await session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8000')
      const disconnect = session.getSnapshot().disconnect()
      await expect(disconnect).resolves.toBe(false)
      expect(retry).toHaveBeenCalledTimes(1)
      const retryResult = retry.mock.results[0].value
      expect(retryResult).not.toBe(disconnect)
      await expect(retryResult).resolves.toBe(true)
      expect(session.getSnapshot().status).toBe('disconnected')
    } finally {
      await readCommittedCloudConnectionPreferenceInvalidated()
      unsubscribe()
    }
  })

  it.each(['disconnect', 'rollback'])(
    'waits for a pending %s marker before committing a new login after preference success',
    async source => {
      const markerTime = Date.now() + 60_000
      const markerGate = deferred<void>()
      const markerStarted = deferred<void>()
      const userFetched = deferred<void>()
      const diskError = new Error('profile write failed')
      let marker: string | null = null
      let profile: Record<string, unknown> | null = {
        backendUrl: 'http://127.0.0.1:8000',
        apiBaseUrl: 'http://127.0.0.1:8000/api',
        socketBaseUrl: 'http://127.0.0.1:8000',
        socketPath: '/socket.io',
        credentialMode: 'legacy_access_token',
        token: 'previous-token',
        tokenExpiresAt: Date.now() + 3_600_000,
        user: TEST_USER,
        connectedAt: new Date(markerTime).toISOString(),
      }
      const secondUser = { ...TEST_USER, id: 8 }
      isElectronRuntimeMock.mockReturnValue(true)
      getAppPreferencesMock.mockImplementation(async () => ({ cloudConnection: profile }))
      updateAppPreferencesMock.mockImplementation(async patch => {
        if (patch.cloudConnection?.backendUrl === 'http://127.0.0.1:8002') throw diskError
        profile = patch.cloudConnection
        return {}
      })
      invokeDesktopHostMock.mockImplementation(async (method: string, params: unknown) => {
        if (method === 'rendererStorage.readValue') return marker
        if (method === 'rendererStorage.update') {
          markerStarted.resolve()
          await markerGate.promise
          marker = (params as { changes: Record<string, string | null> }).changes[
            CLOUD_CONNECTION_INVALIDATED_AT_KEY
          ]
          return { persisted: true }
        }
        throw new Error(`Unexpected desktop host method: ${method}`)
      })
      if (source === 'rollback') {
        commitDesktopCloudAuthorizationMock.mockResolvedValueOnce(undefined)
      }
      commitDesktopCloudAuthorizationMock.mockImplementation(async () => {
        expect(marker).toBe(String(markerTime))
      })
      const session = createCloudConnectionSession(translate)
      const unsubscribe = session.subscribe(() => {}, translate)
      try {
        await vi.waitFor(() => expect(session.getSnapshot().isConnected).toBe(true))
        if (source === 'rollback') {
          const failed = vi.fn()
          const login = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8002')
          void login.then(failed, failed)
          await markerStarted.promise
          await vi.waitFor(() => expect(failed).toHaveBeenCalledExactlyOnceWith(diskError))
          expect(session.getSnapshot().status).toBe('error')
          expect(clearDesktopCloudCredentialsMock).toHaveBeenCalledTimes(1)
        } else {
          const disconnect = session.getSnapshot().disconnect()
          await markerStarted.promise
          await expectConfirmedDisconnect(disconnect)
          expect(session.getSnapshot().status).toBe('disconnected')
          expect(session.getSnapshot().disconnect()).toBe(disconnect)
        }
        expect(profile).toBeNull()
        expect(marker).toBeNull()

        fetchCloudUserMock.mockImplementation(async () => {
          userFetched.resolve()
          return secondUser
        })
        const login = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8001')
        await userFetched.promise
        expect(session.getSnapshot().isConnected).toBe(false)
        expect(commitDesktopCloudAuthorizationMock).toHaveBeenCalledTimes(
          source === 'rollback' ? 1 : 0
        )
        markerGate.resolve()
        await expect(login).resolves.toEqual(secondUser)
        expect(Date.parse(session.getSnapshot().connectedAt!)).toBeGreaterThan(markerTime)
        expect(
          await readCloudConnection(
            { readCloudProfile: async () => ({ profile, readable: true }) },
            { readValue: async () => marker }
          )
        ).toMatchObject({ backendUrl: 'http://127.0.0.1:8001', user: secondUser })
        expect(session.getSnapshot().status).toBe('connected')
      } finally {
        markerGate.resolve()
        await readCommittedCloudConnectionPreferenceInvalidated()
        unsubscribe()
      }
    }
  )

  it.each(['current session', 'restart'])(
    'uses the durable marker timestamp even without a browser marker after %s',
    async source => {
      const markerTime = Date.now() + 60_000
      let marker = source === 'restart' ? String(markerTime) : null
      let profile: Record<string, unknown> | null =
        source === 'restart'
          ? null
          : {
              backendUrl: 'http://127.0.0.1:8000',
              apiBaseUrl: 'http://127.0.0.1:8000/api',
              socketBaseUrl: 'http://127.0.0.1:8000',
              socketPath: '/socket.io',
              credentialMode: 'legacy_access_token',
              token: 'previous-token',
              tokenExpiresAt: Date.now() + 3_600_000,
              user: TEST_USER,
              connectedAt: new Date(markerTime).toISOString(),
            }
      isElectronRuntimeMock.mockReturnValue(true)
      getAppPreferencesMock.mockImplementation(async () => ({ cloudConnection: profile }))
      updateAppPreferencesMock.mockImplementation(async patch => {
        profile = patch.cloudConnection
        return {}
      })
      invokeDesktopHostMock.mockImplementation(async (method: string, params: unknown) => {
        if (method === 'rendererStorage.readValue') return marker
        if (method === 'rendererStorage.update') {
          marker = (params as { changes: Record<string, string | null> }).changes[
            CLOUD_CONNECTION_INVALIDATED_AT_KEY
          ]
          return { persisted: true }
        }
        throw new Error(`Unexpected desktop host method: ${method}`)
      })
      const session = createCloudConnectionSession(translate)
      const unsubscribe = session.subscribe(() => {}, translate)
      try {
        if (source === 'current session') {
          await vi.waitFor(() => expect(session.getSnapshot().isConnected).toBe(true))
          await expect(session.getSnapshot().disconnect()).resolves.toBe(true)
        } else {
          await vi.waitFor(() => expect(session.getSnapshot().status).toBe('disconnected'))
        }
        // The preference can already be cleared while the durable marker
        // remains and the browser marker has been removed.
        localStorage.removeItem(CLOUD_CONNECTION_INVALIDATED_AT_KEY)
        expect(marker).toBe(String(markerTime))
        // Repeating the disconnect after the browser copy was cleared must
        // not replace the durable marker with an older wall-clock timestamp.
        await expect(session.getSnapshot().disconnect()).resolves.toBe(true)
        localStorage.removeItem(CLOUD_CONNECTION_INVALIDATED_AT_KEY)
        expect(marker).toBe(String(markerTime))
        await session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8001')
        expect(Date.parse(session.getSnapshot().connectedAt!)).toBeGreaterThan(markerTime)
        const connection = await readCloudConnection(
          { readCloudProfile: async () => ({ profile, readable: true }) },
          { readValue: async () => marker }
        )
        expect(connection).toMatchObject({ backendUrl: 'http://127.0.0.1:8001' })
      } finally {
        unsubscribe()
      }
    }
  )

  it.each([false, true])(
    'keeps the marker floor when disconnect overtakes a failed-login rollback (wall clock advances: %s)',
    async advanceClock => {
      const initialFloor = Date.now() + 60_000
      const firstMarkerGate = deferred<void>()
      const secondMarkerGate = deferred<void>()
      const firstMarkerStarted = deferred<void>()
      const secondMarkerStarted = deferred<void>()
      const markerWrites: string[] = []
      let marker = String(initialFloor)
      let profile: Record<string, unknown> | null = null
      const diskError = new Error('preferences response lost')
      isElectronRuntimeMock.mockReturnValue(true)
      getAppPreferencesMock.mockImplementation(async () => ({ cloudConnection: profile }))
      updateAppPreferencesMock.mockImplementation(async patch => {
        // A failed acknowledgement can leave the attempted profile on disk;
        // keep that profile when subsequent clears fail.
        if (patch.cloudConnection) profile = patch.cloudConnection
        throw diskError
      })
      invokeDesktopHostMock.mockImplementation(async (method: string, params: unknown) => {
        if (method === 'rendererStorage.readValue') return marker
        if (method === 'rendererStorage.update') {
          const value = (params as { changes: Record<string, string> }).changes[
            CLOUD_CONNECTION_INVALIDATED_AT_KEY
          ]
          markerWrites.push(value)
          if (markerWrites.length === 1) {
            firstMarkerStarted.resolve()
            await firstMarkerGate.promise
            throw new Error('first marker write failed')
          }
          secondMarkerStarted.resolve()
          await secondMarkerGate.promise
          marker = value
          return { persisted: true }
        }
        throw new Error(`Unexpected desktop host method: ${method}`)
      })
      const session = createCloudConnectionSession(translate)
      const unsubscribe = session.subscribe(() => {}, translate)
      try {
        await vi.waitFor(() => expect(session.getSnapshot().status).toBe('disconnected'))
        const login = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8000')
        const loginError = vi.fn()
        void login.then(loginError, loginError)
        await firstMarkerStarted.promise
        expect(profile).toMatchObject({
          connectedAt: new Date(initialFloor + 1).toISOString(),
        })
        expect(markerWrites).toEqual([String(initialFloor + 1)])
        const clock = advanceClock
          ? vi.spyOn(Date, 'now').mockReturnValue(initialFloor + 100)
          : null
        const disconnect = session.getSnapshot().disconnect()
        clock?.mockRestore()
        const expected = String(initialFloor + (advanceClock ? 100 : 1))
        firstMarkerGate.resolve()
        await secondMarkerStarted.promise
        expect(markerWrites).toEqual([String(initialFloor + 1), expected])
        await vi.waitFor(() => {
          expect(localStorage.getItem(CLOUD_CONNECTION_INVALIDATED_AT_KEY)).toBe(expected)
        })
        expect(session.getSnapshot().status).toBe('disconnecting')
        secondMarkerGate.resolve()
        await expect(disconnect).resolves.toBe(true)
        await vi.waitFor(() => expect(loginError).toHaveBeenCalledExactlyOnceWith(diskError))
        expect(session.getSnapshot().status).toBe('disconnected')
        expect(
          await readCloudConnection(
            { readCloudProfile: async () => ({ profile, readable: true }) },
            { readValue: async () => marker }
          )
        ).toBeNull()
      } finally {
        firstMarkerGate.resolve()
        secondMarkerGate.resolve()
        await readCommittedCloudConnectionPreferenceInvalidated()
        unsubscribe()
      }
    }
  )

  it('keeps disconnect retry available when a newer login is declined before an old write settles', async () => {
    const clear = deferred<unknown>()
    const markerGate = deferred<void>()
    isElectronRuntimeMock.mockReturnValue(true)
    invokeDesktopHostMock.mockImplementation(async (method: string) => {
      if (method === 'rendererStorage.readValue') return null
      if (method === 'rendererStorage.update') {
        await markerGate.promise
        return { persisted: true }
      }
      throw new Error(`Unexpected desktop host method: ${method}`)
    })
    const session = createCloudConnectionSession(translate)
    const unsubscribe = session.subscribe(() => {}, translate)
    try {
      await session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8000')
      updateAppPreferencesMock.mockImplementation(patch =>
        patch.cloudConnection === null ? clear.promise : Promise.resolve({})
      )
      const disconnect = session.getSnapshot().disconnect()
      await expect(session.getSnapshot().connectWithAuthorization('')).rejects.toThrow()
      expect(session.getSnapshot().status).toBe('disconnecting')
      pollWeworkAuthSessionMock.mockResolvedValueOnce({ status: 'declined' })
      await expect(
        session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8001')
      ).rejects.toThrow()
      expect(session.getSnapshot().status).toBe('error')
      clear.reject(new Error('disk full'))
      markerGate.resolve()
      await expect(disconnect).resolves.toBe(false)
      expect(session.getSnapshot().status).toBe('error')
      expect(session.getSnapshot().isConnected).toBe(false)
      updateAppPreferencesMock.mockResolvedValue({})
      await expect(session.getSnapshot().disconnect()).resolves.toBe(true)
      expect(session.getSnapshot().status).toBe('disconnected')
    } finally {
      clear.resolve({})
      markerGate.resolve()
      await readCommittedCloudConnectionPreferenceInvalidated()
      unsubscribe()
    }
  })

  it.each(['absent preference', 'unreadable invalidation marker'])(
    'does not publish a previous legacy account at any point during desktop startup with %s',
    async failure => {
      const stale = {
        backendUrl: 'http://127.0.0.1:8000',
        apiBaseUrl: 'http://127.0.0.1:8000/api',
        socketBaseUrl: 'http://127.0.0.1:8000',
        socketPath: '/socket.io',
        credentialMode: 'legacy_access_token',
        token: 'unexpired-legacy-token',
        tokenExpiresAt: Date.now() + 3_600_000,
        connectedAt: new Date(Date.now() - 60_000).toISOString(),
        user: TEST_USER,
      }
      isElectronRuntimeMock.mockReturnValue(true)
      localStorage.setItem('wework.cloudConnection', JSON.stringify(stale))
      getAppPreferencesMock.mockResolvedValue({
        cloudConnection: failure === 'absent preference' ? null : stale,
      })
      const markerRead = deferred<string | null>()
      invokeDesktopHostMock.mockReturnValue(markerRead.promise)
      const session = createCloudConnectionSession(translate)
      const identities: Array<User | null> = [session.getSnapshot().user]
      const unsubscribe = session.subscribe(
        () => identities.push(session.getSnapshot().user),
        translate
      )
      try {
        expect(session.getSnapshot().status).toBe('restoring')
        expect(session.getSnapshot().desktopRestorePending).toBe(true)
        expect(session.getSnapshot().isConnected).toBe(false)
        expect(readStoredCloudConnection()).toBeNull()
        await vi.waitFor(() =>
          expect(invokeDesktopHostMock).toHaveBeenCalledWith('rendererStorage.readValue', {
            key: 'wework.cloudConnection.invalidatedAt',
          })
        )
        if (failure === 'absent preference') markerRead.resolve(null)
        else markerRead.reject(new Error('Disk unreadable'))
        await vi.waitFor(() => expect(localStorage.getItem('wework.cloudConnection')).toBeNull())
        await vi.waitFor(() => expect(session.getSnapshot().desktopRestorePending).toBe(false))
        expect(session.getSnapshot().status).toBe(
          failure === 'absent preference' ? 'disconnected' : 'error'
        )
        expect(identities.every(user => user === null)).toBe(true)
        expect(fetchCloudUserMock).not.toHaveBeenCalled()
      } finally {
        markerRead.resolve(null)
        unsubscribe()
      }
    }
  )

  it('restores the authoritative desktop profile when a failed preference read recovers', async () => {
    const recovered = deferred<{ cloudConnection: unknown }>()
    const initialMarker = deferred<string | null>()
    const profile = {
      backendUrl: 'http://127.0.0.1:8000',
      apiBaseUrl: 'http://127.0.0.1:8000/api',
      socketBaseUrl: 'http://127.0.0.1:8000',
      socketPath: '/socket.io',
      credentialMode: 'legacy_access_token',
      token: 'recovered-token',
      tokenExpiresAt: Date.now() + 3_600_000,
      connectedAt: new Date().toISOString(),
      user: TEST_USER,
    }
    isElectronRuntimeMock.mockReturnValue(true)
    getAppPreferencesMock
      .mockRejectedValueOnce(new Error('Preferences unavailable'))
      .mockReturnValueOnce(recovered.promise)
    invokeDesktopHostMock.mockReturnValueOnce(initialMarker.promise).mockResolvedValue(null)
    const session = createCloudConnectionSession(translate)
    const readyOwners: Array<number | undefined> = []
    const listener = () => {
      const connection = session.getSnapshot()
      if (!connection.desktopRestorePending && connection.status !== 'restoring') {
        readyOwners.push(connection.user?.id)
      }
    }
    let unsubscribe = session.subscribe(listener, translate, 'loading')
    try {
      await vi.waitFor(() => expect(session.getSnapshot().status).toBe('error'))
      expect(session.getSnapshot().desktopRestorePending).toBe(true)
      expect(session.getSnapshot().user).toBeNull()
      expect(readStoredCloudConnection()).toBeNull()

      unsubscribe()
      unsubscribe = session.subscribe(listener, translate, 'ready')
      session.resume()
      // The profile failed fast but its sibling marker read is still outstanding.
      expect(session.getSnapshot().status).toBe('error')
      expect(session.getSnapshot().desktopRestorePending).toBe(true)
      expect(getAppPreferencesMock).toHaveBeenCalledTimes(1)
      initialMarker.resolve(null)
      await vi.waitFor(() => expect(getAppPreferencesMock).toHaveBeenCalledTimes(2))
      expect(session.getSnapshot().status).toBe('restoring')
      expect(session.getSnapshot().desktopRestorePending).toBe(true)
      expect(session.getSnapshot().isConnected).toBe(false)
      expect(readStoredCloudConnection()).toBeNull()
      recovered.resolve({ cloudConnection: profile })
      await vi.waitFor(() => {
        expect(session.getSnapshot().isConnected).toBe(true)
        expect(session.getSnapshot().desktopRestorePending).toBe(false)
      })
      expect(readyOwners).not.toHaveLength(0)
      expect(readyOwners.every(owner => owner === TEST_USER.id)).toBe(true)
      expect(session.getSnapshot().user).toEqual(TEST_USER)
      expect(session.getSnapshot().token).toBe('recovered-token')
      expect(
        invokeDesktopHostMock.mock.calls.filter(
          ([method]) => method === 'rendererStorage.readValue'
        )
      ).toHaveLength(2)

      unsubscribe()
      unsubscribe = session.subscribe(listener, translate, 'ready')
      expect(getAppPreferencesMock).toHaveBeenCalledTimes(2)
    } finally {
      initialMarker.resolve(null)
      recovered.resolve({ cloudConnection: null })
      unsubscribe()
    }
  })

  it('rechecks the committed marker when recovery becomes possible during an in-flight restore', async () => {
    const pendingMarker = deferred<string | null>()
    const profile = {
      backendUrl: 'http://127.0.0.1:8000',
      apiBaseUrl: 'http://127.0.0.1:8000/api',
      socketBaseUrl: 'http://127.0.0.1:8000',
      socketPath: '/socket.io',
      credentialMode: 'legacy_access_token',
      token: 'invalidated-token',
      tokenExpiresAt: Date.now() + 3_600_000,
      connectedAt: new Date(Date.now() - 60_000).toISOString(),
      user: TEST_USER,
    }
    isElectronRuntimeMock.mockReturnValue(true)
    getAppPreferencesMock.mockResolvedValue({ cloudConnection: profile })
    invokeDesktopHostMock
      .mockReturnValueOnce(pendingMarker.promise)
      .mockResolvedValueOnce(String(Date.now()))
    const session = createCloudConnectionSession(translate)
    const identities: Array<User | null> = []
    const listener = () => identities.push(session.getSnapshot().user)
    let unsubscribe = session.subscribe(listener, translate, 'loading')
    try {
      await vi.waitFor(() => expect(invokeDesktopHostMock).toHaveBeenCalledTimes(1))
      unsubscribe()
      unsubscribe = session.subscribe(listener, translate, 'ready')
      session.resume()
      expect(getAppPreferencesMock).toHaveBeenCalledTimes(1)
      pendingMarker.reject(new Error('Marker unavailable'))
      await vi.waitFor(() => {
        expect(updateAppPreferencesMock).toHaveBeenCalledWith({ cloudConnection: null })
      })
      expect(getAppPreferencesMock).toHaveBeenCalledTimes(2)
      expect(session.getSnapshot().status).toBe('disconnected')
      expect(identities.every(user => user === null)).toBe(true)
      expect(fetchCloudUserMock).not.toHaveBeenCalled()
    } finally {
      pendingMarker.resolve(null)
      unsubscribe()
    }
  })

  it('does not restore the failed profile after the user explicitly disconnects during recovery', async () => {
    const recovered = deferred<{ cloudConnection: unknown }>()
    isElectronRuntimeMock.mockReturnValue(true)
    getAppPreferencesMock
      .mockRejectedValueOnce(new Error('Preferences unavailable'))
      .mockReturnValueOnce(recovered.promise)
    invokeDesktopHostMock.mockResolvedValue(null)
    const session = createCloudConnectionSession(translate)
    const unsubscribe = session.subscribe(() => {}, translate)
    try {
      await vi.waitFor(() => expect(session.getSnapshot().status).toBe('error'))
      session.resume()
      await vi.waitFor(() => expect(getAppPreferencesMock).toHaveBeenCalledTimes(2))
      const disconnect = session.getSnapshot().disconnect()
      recovered.resolve({
        cloudConnection: {
          backendUrl: 'http://127.0.0.1:8000',
          apiBaseUrl: 'http://127.0.0.1:8000/api',
          socketBaseUrl: 'http://127.0.0.1:8000',
          socketPath: '/socket.io',
          credentialMode: 'legacy_access_token',
          token: 'discarded-token',
          tokenExpiresAt: Date.now() + 3_600_000,
          connectedAt: new Date().toISOString(),
          user: TEST_USER,
        },
      })
      await recovered.promise
      await vi.waitFor(() => {
        expect(updateAppPreferencesMock).toHaveBeenCalledWith({ cloudConnection: null })
      })
      await expect(disconnect).resolves.toBe(true)
      session.resume()
      expect(session.getSnapshot().status).toBe('disconnected')
      expect(session.getSnapshot().user).toBeNull()
      expect(readStoredCloudConnection()).toBeNull()
      expect(getAppPreferencesMock).toHaveBeenCalledTimes(2)
      expect(fetchCloudUserMock).not.toHaveBeenCalled()
    } finally {
      recovered.resolve({ cloudConnection: null })
      unsubscribe()
    }
  })

  it('still rolls back the earlier committed credentials when a concurrent newer native commit fails', async () => {
    const secondUser: User = {
      ...TEST_USER,
      id: 14,
      user_name: 'concurrent-failing-user',
      email: 'concurrent-failing@example.test',
    }
    const firstWrite = deferred<Record<string, unknown>>()
    const secondCommit = deferred<void>()
    let writeCalls = 0
    updateAppPreferencesMock.mockImplementation(() => {
      writeCalls += 1
      if (writeCalls === 1) return firstWrite.promise
      return Promise.resolve({})
    })
    let commitCalls = 0
    commitDesktopCloudAuthorizationMock.mockImplementation(() => {
      commitCalls += 1
      if (commitCalls === 2) return secondCommit.promise
      return Promise.resolve()
    })
    fetchCloudUserMock.mockResolvedValueOnce(TEST_USER).mockResolvedValueOnce(secondUser)

    const session = createCloudConnectionSession(translate)
    const unsubscribe = session.subscribe(() => {}, translate)
    try {
      const firstLogin = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8000')
      await vi.waitFor(() => {
        expect(writeCalls).toBe(1)
      })

      // Second login enters native commit concurrently and fails before firstLogin's write settles.
      const secondLogin = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8008')
      await vi.waitFor(() => {
        expect(commitCalls).toBe(2)
      })
      secondCommit.reject(new Error('native commit failed'))
      await expect(secondLogin).rejects.toThrow('native commit failed')

      // First login's preference write now fails: even though commitSequence advanced to 2,
      // firstLogin is still the active native credential owner and must roll back credentials.
      firstWrite.reject(new Error('disk full'))
      await expect(firstLogin).rejects.toThrow('disk full')
      expect(clearDesktopCloudCredentialsMock).toHaveBeenCalledTimes(1)
      expect(updateAppPreferencesMock).toHaveBeenLastCalledWith({ cloudConnection: null })
      expect(session.getSnapshot().isConnected).toBe(false)
      expect(session.getSnapshot().user).toBeNull()
    } finally {
      unsubscribe()
    }
  })

  it('rejects connectWithAuthorization if disconnect arrives while a failed write rollback is queued', async () => {
    const firstWrite = deferred<Record<string, unknown>>()
    const secondCommit = deferred<void>()
    updateAppPreferencesMock.mockImplementationOnce(() => firstWrite.promise)
    let commitCalls = 0
    commitDesktopCloudAuthorizationMock.mockImplementation(() => {
      commitCalls += 1
      if (commitCalls === 2) return secondCommit.promise
      return Promise.resolve()
    })
    fetchCloudUserMock.mockResolvedValue(TEST_USER)

    const session = createCloudConnectionSession(translate)
    const unsubscribe = session.subscribe(() => {}, translate)
    try {
      const firstLogin = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8000')
      await vi.waitFor(() => {
        expect(updateAppPreferencesMock).toHaveBeenCalledTimes(1)
      })

      // Block the native credential queue with a second native commit attempt.
      const secondLogin = session.getSnapshot().connectWithAuthorization('http://127.0.0.1:8009')
      await vi.waitFor(() => {
        expect(commitCalls).toBe(2)
      })

      // First login's preference write fails and queues rollback behind the in-flight native commit.
      firstWrite.reject(new Error('disk full'))
      await Promise.resolve()

      // Disconnect arrives before the queued rollback executes.
      const disconnectPromise = session.getSnapshot().disconnect()
      secondCommit.reject(new Error('cancelled'))

      await expect(firstLogin).rejects.toThrow('Cloud connection was cancelled')
      await expect(secondLogin).rejects.toThrow()
      await disconnectPromise
      expect(session.getSnapshot().isConnected).toBe(false)
      expect(session.getSnapshot().user).toBeNull()
    } finally {
      unsubscribe()
    }
  })
})
