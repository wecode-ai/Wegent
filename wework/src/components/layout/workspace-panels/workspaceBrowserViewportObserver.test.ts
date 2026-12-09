import { afterEach, expect, test, vi } from 'vitest'
import { setEmbeddedBrowserViewportObserver } from '@/lib/embedded-browser'
import { createBrowserViewportObserver } from './workspaceBrowserViewportObserver'

vi.mock('@/lib/embedded-browser', () => ({ setEmbeddedBrowserViewportObserver: vi.fn() }))

const setObserver = vi.mocked(setEmbeddedBrowserViewportObserver)

afterEach(() => {
  vi.restoreAllMocks()
  setObserver.mockReset()
})

test('a failed registration can be retried and successful registration is deduplicated', async () => {
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  setObserver.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const observer = createBrowserViewportObserver('browser')
  observer.register()
  observer.register()
  expect(setObserver).toHaveBeenCalledTimes(1)
  first.reject(new Error('host unavailable'))
  await first.promise.catch(() => undefined)
  await Promise.resolve()
  observer.register()
  expect(setObserver).toHaveBeenCalledTimes(2)
  second.resolve()
  await second.promise
  observer.register()
  expect(setObserver).toHaveBeenCalledTimes(2)
  setObserver.mockResolvedValue(undefined)
  observer.release()
  expect(setObserver).toHaveBeenLastCalledWith('browser', observer.id, false)
})

test('opening owns registration and release detaches any late open', async () => {
  const detached = Promise.withResolvers<void>()
  setObserver.mockImplementation(async () => {
    if (setObserver.mock.calls.length === 2) detached.resolve()
  })
  const opening = Promise.withResolvers<void>()
  const observer = createBrowserViewportObserver('browser')
  observer.trackOpen(opening.promise)
  expect(setObserver).not.toHaveBeenCalled()
  observer.release()
  expect(setObserver).toHaveBeenCalledExactlyOnceWith('browser', observer.id, false)
  opening.resolve()
  await detached.promise
  expect(setObserver).toHaveBeenCalledTimes(2)
  expect(setObserver).toHaveBeenLastCalledWith('browser', observer.id, false)
  observer.register()
  expect(setObserver).toHaveBeenCalledTimes(2)
})
