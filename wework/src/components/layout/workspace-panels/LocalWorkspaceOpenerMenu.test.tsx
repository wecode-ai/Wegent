import '@/i18n'
import { listLocalWorkspaceOpeners } from '@/lib/local-terminal'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'
import { WorkspaceOpenerPicker } from './LocalWorkspaceOpenerMenu'

test('a pending catalog refresh keeps the current app usable and cannot reopen a dismissed menu', async () => {
  const user = userEvent.setup()
  const refresh = Promise.withResolvers<void>()
  const onSelect = vi.fn()
  render(
    <WorkspaceOpenerPicker
      local
      catalog={[{ id: 'vscode', label: 'VS Code', category: 'ide', available: true }]}
      currentOpener="vscode"
      initialLoading={false}
      onOpen={() => refresh.promise}
      onSelect={onSelect}
    />
  )
  const trigger = screen.getByRole('button')
  await user.click(trigger)
  const app = await screen.findByRole('menuitem', { name: 'VS Code' })
  expect(app).toHaveAttribute('aria-current', 'true')
  await user.keyboard('{ArrowDown}')
  await waitFor(() => expect(app).toHaveFocus())
  await user.keyboard('{Enter}')
  expect(onSelect).toHaveBeenCalledWith('vscode')
  await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'))
  await act(async () => refresh.resolve())
  expect(screen.queryByRole('menu')).not.toBeInTheDocument()
})

test('remote files stay accessible while the local app catalog is refreshing', async () => {
  const user = userEvent.setup()
  const onOpen = vi.fn()
  const onBrowseFiles = vi.fn()
  render(
    <WorkspaceOpenerPicker
      local={false}
      ideUnavailable
      showFolder
      catalog={[{ id: 'vscode', label: 'VS Code', category: 'ide', available: true }]}
      currentOpener={null}
      initialLoading
      onOpen={onOpen}
      onBrowseFiles={onBrowseFiles}
      onSelect={vi.fn()}
    />
  )
  await user.click(screen.getByTestId('open-workspace-location-label'))
  const files = await screen.findByRole('menuitem')
  expect(screen.queryByText('VS Code')).not.toBeInTheDocument()
  expect(onOpen).not.toHaveBeenCalled()
  await user.click(files)
  expect(onBrowseFiles).toHaveBeenCalledOnce()
})

test.for([
  { platform: 'Win32', initialRefresh: true },
  { platform: 'MacIntel', initialRefresh: false },
])(
  'concurrent workspace app refreshes on $platform share one host scan until it settles',
  async ({ platform, initialRefresh }, { onTestFinished }) => {
    onTestFinished(() => {
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    })
    vi.stubGlobal('__WEWORK_RUNTIME_CONFIG__', { desktopHost: 'electron' })
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
    const apps = [{ id: 'vscode', category: 'ide', available: true }]
    const fetch = vi.fn(async () => Response.json({ ok: true, result: apps }))
    vi.stubGlobal('fetch', fetch)

    const first = listLocalWorkspaceOpeners(initialRefresh)
    const concurrent = listLocalWorkspaceOpeners(true)
    await expect(Promise.all([first, concurrent])).resolves.toEqual([apps, apps])
    expect(fetch).toHaveBeenCalledOnce()

    await listLocalWorkspaceOpeners(true)
    expect(fetch).toHaveBeenCalledTimes(2)
  }
)
