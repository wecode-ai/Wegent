// @vitest-environment node

import { afterEach, expect, test, vi } from 'vitest'
import { requestLocalExecutor } from '@/desktop/localExecutor'
import { openExternalUrl } from '@/lib/external-links'
import { createAntigravityAccountSession } from './antigravityAccountSession'

vi.mock('@/desktop/localExecutor', () => ({ requestLocalExecutor: vi.fn() }))
vi.mock('@/lib/external-links', () => ({ openExternalUrl: vi.fn() }))

afterEach(() => {
  vi.resetAllMocks()
  vi.useRealTimers()
})

const executor = vi.mocked(requestLocalExecutor)
const browser = vi.mocked(openExternalUrl)
const root = 'runtime.runner.acp_provider.auth'
const url =
  'https://accounts.google.com/o/oauth2/auth?state=test&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback'

test('opens the system browser and reports successful sign-in without publishing code or URL', async () => {
  vi.useFakeTimers()
  const session = createAntigravityAccountSession()
  const signedIn = vi.fn()
  const detach = session.subscribe(() => {})
  browser.mockResolvedValue(true)
  executor.mockResolvedValueOnce({
    flowId: 'login',
    status: 'awaiting_code',
    authorizationUrl: url,
  })

  await session.start('agy', signedIn)
  expect(browser).toHaveBeenCalledExactlyOnceWith(url, { target: 'system' })
  expect(session.getSnapshot()).toEqual({ phase: 'awaiting_code', error: null, verification: null })

  executor.mockResolvedValueOnce({ flowId: 'login', status: 'verifying' })
  await session.submit('test-code')
  expect(executor).toHaveBeenLastCalledWith(`${root}.complete`, {
    flowId: 'login',
    code: 'test-code',
  })
  expect(session.getSnapshot()).toEqual({ phase: 'verifying', error: null, verification: null })
  expect(signedIn).not.toHaveBeenCalled()
  executor.mockResolvedValueOnce({ flowId: 'login', status: 'signed_in' })
  await vi.advanceTimersByTimeAsync(1000)
  expect(signedIn).toHaveBeenCalledExactlyOnceWith()
  expect(session.getSnapshot()).toEqual({ phase: 'idle', error: null, verification: null })
  detach()
})

test.each([
  url.replace('/o/oauth2/auth', '/o/oauth2/v2/auth'),
  url.replace('accounts.google.com', 'example.org'),
  url.replace('antigravity.google', 'example.org'),
  url.replace('state=test&', ''),
  url + '&state=duplicate',
])('rejects an unexpected authorization URL before opening a browser', async authorizationUrl => {
  const session = createAntigravityAccountSession()
  const signedIn = vi.fn()
  const detach = session.subscribe(() => {})
  executor.mockResolvedValueOnce({
    flowId: 'login',
    status: 'awaiting_code',
    authorizationUrl,
  })

  await session.start('agy', signedIn)
  expect(browser).not.toHaveBeenCalled()
  expect(signedIn).not.toHaveBeenCalled()
  expect(executor).toHaveBeenLastCalledWith(`${root}.cancel`, { flowId: 'login' })
  expect(session.getSnapshot()).toEqual({ phase: 'idle', error: 'open', verification: null })
  detach()
})

test('cancels a flow whose start response arrives after the settings view closes', async () => {
  const session = createAntigravityAccountSession()
  const signedIn = vi.fn()
  const detach = session.subscribe(() => {})
  const start = Promise.withResolvers<unknown>()
  executor.mockReturnValueOnce(start.promise)
  const pending = session.start('agy', signedIn)
  detach()
  start.resolve({ flowId: 'detached', status: 'awaiting_code', authorizationUrl: url })
  await pending

  expect(executor).toHaveBeenLastCalledWith(`${root}.cancel`, { flowId: 'detached' })
  expect(browser).not.toHaveBeenCalled()
  expect(signedIn).not.toHaveBeenCalled()
})

test('terminates the native flow when the user cancels in the code prompt', async () => {
  const session = createAntigravityAccountSession()
  const signedIn = vi.fn()
  const detach = session.subscribe(() => {})
  browser.mockResolvedValue(true)
  executor.mockResolvedValueOnce({
    flowId: 'login',
    status: 'awaiting_code',
    authorizationUrl: url,
  })
  await session.start('agy', signedIn)
  await session.cancel()

  expect(executor).toHaveBeenLastCalledWith(`${root}.cancel`, { flowId: 'login' })
  expect(session.getSnapshot()).toEqual({ phase: 'idle', error: null, verification: null })
  expect(signedIn).not.toHaveBeenCalled()
  detach()
})
