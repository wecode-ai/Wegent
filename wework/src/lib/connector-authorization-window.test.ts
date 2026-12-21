import { expect, test, vi } from 'vitest'
import { openExternalUrl } from './external-links'
import { openConnectorAuthorizationWindow } from './connector-authorization-window'

vi.mock('./runtime-environment', () => ({ isElectronRuntime: () => true }))
vi.mock('./external-links', async importOriginal => ({
  ...(await importOriginal<typeof import('./external-links')>()),
  openExternalUrl: vi.fn(async () => true),
}))

test('connector authorization opens in the system browser', async () => {
  const url = 'https://provider.example/authorize?response_type=code'
  await openConnectorAuthorizationWindow(url)
  expect(openExternalUrl).toHaveBeenCalledWith(url, { target: 'system' })
})

test.each(['http://provider.example/authorize', 'file:///tmp/authorize'])(
  'rejects an unsafe desktop authorization URL: %s',
  async url => {
    vi.mocked(openExternalUrl).mockClear()
    await expect(openConnectorAuthorizationWindow(url)).rejects.toMatchObject({
      code: 'invalid_url',
    })
    expect(openExternalUrl).not.toHaveBeenCalled()
  }
)
