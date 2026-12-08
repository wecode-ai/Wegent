import { afterEach, expect, test, vi } from 'vitest'
import { ApiError } from '@/api/http'
import { authorizeWegentConnector, createConnectorOAuthSession } from './connectorApps'

const http = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }))
const runtime = vi.hoisted(() => ({ electron: false }))
vi.mock('@/lib/runtime-environment', () => ({ isElectronRuntime: () => runtime.electron }))
vi.mock('@/api/http', async importOriginal => ({
  ...(await importOriginal<typeof import('@/api/http')>()),
  createHttpClient: () => http,
}))

afterEach(() => {
  vi.useRealTimers()
  vi.resetAllMocks()
})

function openAuthorization(isCurrent?: () => boolean) {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  http.post.mockResolvedValue({
    session_id: 'session',
    poll_token: 'poll',
    authorize_url: 'https://provider.example/authorize',
    expires_at: 3,
    poll_interval_seconds: 2,
  })
  return authorizeWegentConnector(
    'https://backend.example/api',
    'access',
    'provider',
    async () => {},
    { isCurrent }
  )
}

test.each([false, true])(
  'only identifies the OAuth session as desktop for Electron (%s)',
  async electron => {
    runtime.electron = electron
    await createConnectorOAuthSession('https://backend.example/api', 'access', 'provider')
    expect(http.post).toHaveBeenCalledWith(
      '/connector-apps/provider/oauth/sessions',
      electron ? { source: 'wework_desktop' } : undefined
    )
    runtime.electron = false
  }
)

test('a pending authorization stops after the final poll', async () => {
  http.get.mockResolvedValue({ status: 'pending' })

  const authorization = openAuthorization()
  const result = expect(authorization).rejects.toMatchObject({ code: 'timeout' })
  await vi.advanceTimersByTimeAsync(3_000)

  await result
  await vi.advanceTimersByTimeAsync(2_000)
  expect(http.get).toHaveBeenCalledTimes(2)
})

test('the final poll can retrieve consent completed in the last interval', async () => {
  const connection = { status: 'connected' }
  http.get
    .mockResolvedValueOnce({ status: 'pending' })
    .mockResolvedValueOnce({ status: 'success', connection })

  const authorization = openAuthorization()
  const result = expect(authorization).resolves.toEqual(connection)
  await vi.advanceTimersByTimeAsync(3_000)

  await result
})

test('a session that expires at the final poll reports an authorization timeout', async () => {
  http.get
    .mockResolvedValueOnce({ status: 'pending' })
    .mockRejectedValueOnce(new ApiError('Connector authorization session expired', 404))

  const authorization = openAuthorization()
  const result = expect(authorization).rejects.toMatchObject({ code: 'timeout' })
  await vi.advanceTimersByTimeAsync(3_000)

  await result
})

test('cancelling while waiting ignores a late authorization result', async () => {
  let resolvePoll: (result: unknown) => void = () => {}
  http.get.mockReturnValue(
    new Promise(resolve => {
      resolvePoll = resolve
    })
  )
  const changed = vi.fn()
  window.addEventListener('wegent:connector-authorization-changed', changed, { once: true })
  try {
    let current = true
    const authorization = openAuthorization(() => current)
    const result = expect(authorization).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(http.get).toHaveBeenCalledTimes(1)

    current = false
    resolvePoll({ status: 'success', connection: { status: 'connected' } })

    await result
    expect(changed).not.toHaveBeenCalled()
  } finally {
    window.removeEventListener('wegent:connector-authorization-changed', changed)
  }
})
