import type { TFunction } from 'i18next'
import { expect, it, vi } from 'vitest'
import {
  CLOUD_AUTHORIZATION_EXPIRED,
  type CloudConnectionContextValue,
  type ManagedPluginControls,
} from './CloudConnectionContext'
import { createCloudConnectionSession } from './cloudConnectionSession'
import { startManagedPlugins } from './managedPlugins'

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

it('keeps failed background syncs invisible before discovery and after revocation', async () => {
  vi.useFakeTimers()
  const item = { id: 'sample', version: '1.0.0', enabled: false }
  const sync = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ items: [item], clients: [] })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ items: [], clients: [] })
    .mockRejectedValueOnce(new Error('offline'))
  const request = async (method: string) => (method === 'sync' ? sync() : true)
  const ctx = { wework: { backend: { scope: () => ({ request }) } } }
  const session = {
    apiBaseUrl: 'https://example.org/api',
    user: { id: 1 },
    getTokenForAccount: () => 'test',
  } as CloudConnectionContextValue
  const states: ManagedPluginControls[] = []
  const stop = startManagedPlugins(
    ctx as unknown as Parameters<typeof startManagedPlugins>[0],
    session,
    state => states.push(state)
  )
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(states).toHaveLength(0)
    await vi.advanceTimersToNextTimerAsync()
    expect(states.at(-1)).toMatchObject({ items: [item], failed: false })
    await vi.advanceTimersToNextTimerAsync()
    expect(states.at(-1)).toMatchObject({ items: [item], failed: true })
    states.at(-1)!.refresh()
    expect(states.at(-1)?.busy).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(states.at(-1)).toMatchObject({ items: [], busy: false })
    await vi.advanceTimersToNextTimerAsync()
    expect(states).toHaveLength(4)
  } finally {
    stop()
    vi.useRealTimers()
  }
})
