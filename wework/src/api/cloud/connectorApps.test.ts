import { afterEach, expect, test, vi } from 'vitest'
import { authorizeWegentConnector } from './connectorApps'

const http = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }))
vi.mock('@/api/http', () => ({ createHttpClient: () => http }))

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

test('an external authorization that receives no response expires without polling past the deadline', async () => {
  http.get.mockResolvedValue({ status: 'pending' })

  const authorization = openAuthorization()
  const result = expect(authorization).rejects.toMatchObject({ code: 'timeout' })
  await vi.advanceTimersByTimeAsync(3_000)

  await result
  expect(http.get).toHaveBeenCalledTimes(1)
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
