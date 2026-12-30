import { act, fireEvent, render } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { PasswordSettings } from './PasswordSettings'

test('a delayed password reveal cannot outlive the focused settings view', async ({
  onTestFinished,
}) => {
  const reply = Promise.withResolvers<{ password: string }>()
  const account = {
    id: 'one',
    revision: 'first',
    origin: 'https://example.test',
    username: 'fixture',
  }
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  vi.stubGlobal('weworkBrowserPasswords', {
    request: async ({ action }: { action: string }) =>
      action === 'reveal'
        ? reply.promise
        : action === 'excluded'
          ? { excluded: { sites: [] } }
          : { view: { accounts: [account], save: true, fill: true } },
  })
  onTestFinished(() => {
    focus.mockRestore()
    vi.unstubAllGlobals()
  })
  const view = render(<PasswordSettings />)
  onTestFinished(() => view.unmount())
  fireEvent.click(await view.findByTestId('browser-password-record-one'))
  const reveal = await view.findByTestId('browser-password-reveal')
  fireEvent.click(reveal)
  expect(reveal).toBeDisabled()
  fireEvent.blur(window)
  fireEvent.focus(window)
  await act(async () => reply.resolve({ password: 'synthetic-only' }))
  expect(reveal).toBeEnabled()
  expect(view.queryByText('synthetic-only')).toBeNull()
  fireEvent.click(reveal)
  expect(await view.findByText('synthetic-only')).toBeVisible()
  fireEvent.blur(window)
  expect(view.queryByText('synthetic-only')).toBeNull()
})
