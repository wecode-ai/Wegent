import type { TFunction } from 'i18next'
import { expect, it, vi } from 'vitest'
import {
  CLOUD_AUTHORIZATION_EXPIRED,
  type CloudConnectionContextValue,
  type ManagedPluginControls,
} from './CloudConnectionContext'
import { createCloudConnectionSession } from './cloudConnectionSession'
import { startManagedPlugins } from './managedPlugins'
import {
  clearStoredCloudConnection,
  normalizeCloudBackendUrl,
  readStoredCloudConnection,
  saveStoredCloudConnection,
} from './cloudConnectionStorage'

vi.mock('@/telemetry/client', () => ({ track: vi.fn() }))
vi.mock('@/desktop/appPreferences', () => ({
  getCloudLoginPreferences: async () => ({}),
  updateAppPreferences: async () => ({}),
}))
vi.mock('@/desktop/cloudCredentials', async importOriginal => ({
  ...(await importOriginal<typeof import('@/desktop/cloudCredentials')>()),
  prepareDesktopCloudAuthorization: async () => ({ authorizationId: 'candidate', publicKey: {} }),
  discardDesktopCloudAuthorization: async () => {},
}))
vi.mock('./cloudConnectionRequests', async importOriginal => ({
  ...(await importOriginal<typeof import('./cloudConnectionRequests')>()),
  checkCloudHealth: async () => {},
  fetchCloudConfig: async () => ({ webUrl: 'https://web.example' }),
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

it('keeps the operator on disk and isolates delayed rejections, expiry and revoked credentials', async () => {
  vi.useFakeTimers({ now: 0 })
  const config = normalizeCloudBackendUrl('https://cloud.example')
  const owner = { id: 7, user_name: 'owner', email: '' }
  const bot = { id: 8, user_name: 'bot', email: '' }
  const token = (id: number) => `header.${btoa(JSON.stringify({ exp: 60, id }))}.signature`
  const rejected = Promise.withResolvers<Response>()
  const expired = () => new Response('', { status: 401 })
  const fetch = vi.fn(async () => Response.json(owner))
  vi.stubGlobal('fetch', fetch)
  saveStoredCloudConnection({
    ...config,
    user: owner,
    token: 'owner',
    connectedAt: new Date().toISOString(),
    credentialMode: 'legacy_access_token',
    tokenExpiresAt: 120_000,
  })
  const t = vi.fn() as unknown as TFunction
  const session = createCloudConnectionSession(t)
  const unsubscribe = session.subscribe(() => {}, t)
  async function enter(id: number) {
    fetch
      .mockResolvedValueOnce(Response.json({ access_token: token(id) }))
      .mockResolvedValueOnce(Response.json(bot))
    await session.getSnapshot().impersonate!(bot.id)
    return session.getSnapshot()
  }
  try {
    await vi.advanceTimersByTimeAsync(0)
    const original = session.getSnapshot()
    const first = await enter(1)
    expect(original.accountSession!.signal.aborted).toBe(true)
    expect(first.webUrl).toBe('https://web.example')
    expect(first.impersonate).toBeUndefined()
    expect(first.getTokenForAccount!(config.apiBaseUrl, owner.id)).toBeNull()
    expect(first.getTokenForAccount!(config.apiBaseUrl, bot.id)).toBe(token(1))
    expect(readStoredCloudConnection()).toMatchObject({ user: owner, token: 'owner' })
    fetch.mockReturnValueOnce(rejected.promise)
    const pending = first.refreshUser()
    expect(first.refreshUser()).toBe(pending)
    first.impersonation!.exit()
    expect(first.accountSession!.signal.aborted).toBe(true)
    // Two sessions for the same target in the same second can have identical claims.
    const second = await enter(1)
    expect(second.impersonation!.webSessionId).not.toEqual(first.impersonation!.webSessionId)
    rejected.resolve(expired())
    await pending
    expect(session.getSnapshot().accountSession).toBe(second.accountSession)
    expect(session.getSnapshot().user).toEqual(bot)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(session.getSnapshot()).toMatchObject({ user: owner, token: 'owner' })
    vi.setSystemTime(0)
    const third = await enter(2)
    fetch.mockResolvedValueOnce(expired())
    await third.refreshUser()
    expect(session.getSnapshot()).toMatchObject({ user: owner, token: 'owner' })
  } finally {
    unsubscribe()
    clearStoredCloudConnection()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})

const item = { id: 'sample', version: '1.0.0', enabled: false }

function observeManagedPlugins(
  sync: (input: { change?: { id: string; enabled: boolean } }) => unknown
) {
  const request = async (method: string, input: Parameters<typeof sync>[0]) =>
    method === 'sync' ? sync(input) : true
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
  return { states, stop }
}

it('keeps failed background syncs invisible before discovery and after revocation', async () => {
  vi.useFakeTimers()
  const sync = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ items: [item], clients: [] })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ items: [], clients: [] })
    .mockRejectedValueOnce(new Error('offline'))
  const { states, stop } = observeManagedPlugins(sync)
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

it('applies a toggle made while a background plugin sync is in flight', async () => {
  vi.useFakeTimers()
  const background = Promise.withResolvers<null>()
  const sync = vi
    .fn()
    .mockResolvedValueOnce({ items: [item], clients: [] })
    .mockReturnValueOnce(background.promise)
    .mockImplementation(({ change }) => ({ items: [{ ...item, ...change }], clients: [] }))
  const { states, stop } = observeManagedPlugins(sync)
  try {
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersToNextTimerAsync()
    expect(states).toHaveLength(1)
    states.at(-1)!.refresh({ id: item.id, enabled: true })
    expect(states.at(-1)?.busy).toBe(true)
    background.resolve(null)
    await vi.advanceTimersByTimeAsync(0)
    expect(states.at(-1)).toMatchObject({
      items: [{ ...item, enabled: true }],
      busy: false,
      failed: false,
    })
  } finally {
    stop()
    vi.useRealTimers()
  }
})
