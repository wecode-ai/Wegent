import type { TFunction } from 'i18next'
import { expect, it, vi } from 'vitest'
import { CLOUD_AUTHORIZATION_EXPIRED } from './CloudConnectionContext'
import { createCloudConnectionSession } from './cloudConnectionSession'

vi.mock('@/telemetry/client', () => ({ track: vi.fn() }))
vi.mock('@/desktop/cloudCredentials', async importOriginal => ({
  ...(await importOriginal<typeof import('@/desktop/cloudCredentials')>()),
  prepareDesktopCloudAuthorization: async () => ({ authorizationId: 'candidate', publicKey: {} }),
  discardDesktopCloudAuthorization: async () => {},
}))
vi.mock('./cloudConnectionRequests', async importOriginal => ({
  ...(await importOriginal<typeof import('./cloudConnectionRequests')>()),
  checkCloudHealth: async () => {},
  fetchCloudConfig: async () => ({}),
  createWeworkAuthSession: async () => ({
    poll_interval_seconds: 2,
    expires_at: Date.now() / 1000 + 3,
  }),
  pollWeworkAuthSession: async () => {
    if (Date.now() >= 3000) throw new Error('Expired request reached the server')
    return { status: 'pending' }
  },
}))

it('ends a pending cloud authorization at its deadline between two polls', async () => {
  vi.useFakeTimers({ now: 0 })
  try {
    const session = createCloudConnectionSession(vi.fn() as unknown as TFunction)
    const attempt = session.getSnapshot().connectWithAuthorization('https://cloud.example')
    const expired = expect(attempt).rejects.toThrow(CLOUD_AUTHORIZATION_EXPIRED)
    await vi.advanceTimersByTimeAsync(4000)
    await expired
    expect(session.getSnapshot()).toMatchObject({
      error: CLOUD_AUTHORIZATION_EXPIRED,
      isConnected: false,
    })
  } finally {
    vi.useRealTimers()
  }
})
