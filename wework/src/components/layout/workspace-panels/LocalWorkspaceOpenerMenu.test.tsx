import i18n from '@/i18n'
import { useLocalWorkspaceOpeners } from '@/hooks/useLocalWorkspaceOpeners'
import * as localTerminal from '@/lib/local-terminal'
import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'
import { WorkbenchPaneMenu } from '../WorkbenchPaneMenu'
import { WorkspaceOpenerMenu } from './LocalWorkspaceOpenerMenu'

test('a pending catalog refresh keeps the current app usable and cannot reopen a dismissed menu', async () => {
  const user = userEvent.setup()
  const refresh = Promise.withResolvers<void>()
  const onSelect = vi.fn()
  render(
    <WorkbenchPaneMenu paneId="test">
      <WorkspaceOpenerMenu
        local
        catalog={[{ id: 'vscode', label: 'VS Code', category: 'ide', available: true }]}
        currentOpener="vscode"
        initialLoading={false}
        onOpen={() => refresh.promise}
        onSelect={onSelect}
      />
    </WorkbenchPaneMenu>
  )
  const trigger = screen.getByRole('button')
  await user.click(trigger)
  const open = await screen.findByRole('menuitem', {
    name: i18n.t('common:workbench.open_workspace_location'),
  })
  await user.keyboard('{ArrowDown}')
  await waitFor(() => expect(open).toHaveFocus())
  await user.keyboard('{ArrowRight}')
  const app = await screen.findByRole('menuitem', { name: 'VS Code' })
  expect(app).toHaveAttribute('aria-current', 'true')
  await waitFor(() => expect(app).toHaveFocus())
  await user.keyboard('{Enter}')
  expect(onSelect).toHaveBeenCalledWith('vscode')
  await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'))
  await act(async () => refresh.resolve())
  expect(screen.queryByRole('menu')).not.toBeInTheDocument()
})

test('the remote IDE stays accessible while the local app catalog is refreshing', async () => {
  const user = userEvent.setup()
  const onOpen = vi.fn()
  const onOpenIde = vi.fn()
  render(
    <WorkbenchPaneMenu paneId="test">
      <WorkspaceOpenerMenu
        local={false}
        catalog={[{ id: 'vscode', label: 'VS Code', category: 'ide', available: true }]}
        currentOpener={null}
        initialLoading
        onOpen={onOpen}
        onOpenIde={onOpenIde}
        onSelect={vi.fn()}
      />
    </WorkbenchPaneMenu>
  )
  await user.click(screen.getByRole('button'))
  await user.click(
    await screen.findByRole('menuitem', {
      name: i18n.t('common:workbench.open_workspace_location'),
    })
  )
  const ide = await screen.findByRole('menuitem', {
    name: i18n.t('common:workbench.open_project_ide'),
  })
  expect(screen.queryByText('VS Code')).not.toBeInTheDocument()
  expect(onOpen).not.toHaveBeenCalled()
  await user.click(ide)
  expect(onOpenIde).toHaveBeenCalledOnce()
})

test('task switches reuse a fresh catalog but a timed-out refresh stays retryable', async ({
  onTestFinished,
}) => {
  onTestFinished(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })
  vi.useFakeTimers({ toFake: ['Date'] })
  const apps: localTerminal.LocalWorkspaceOpenerAvailability[] = [
    { id: 'vscode', category: 'ide', available: true },
  ]
  const list = vi
    .spyOn(localTerminal, 'listLocalWorkspaceOpeners')
    .mockResolvedValueOnce(apps)
    .mockRejectedValueOnce({ code: 'host_timeout' })
    .mockResolvedValueOnce([])
  const t = i18n.getFixedT('zh-CN', 'common')
  const mount = () => renderHook(() => useLocalWorkspaceOpeners(true, t))
  const first = mount()
  await waitFor(() => expect(first.result.current.data).toEqual(apps))
  first.unmount()
  vi.setSystemTime(Date.now() + 29_999)
  const next = mount()
  expect(next.result.current.status).toBe('ready')
  expect(list).toHaveBeenCalledOnce()
  next.unmount()
  vi.setSystemTime(Date.now() + 1)
  const expired = mount()
  await waitFor(() =>
    expect(expired.result.current.errorMessage).toBe('检测可用应用超时，请重试。')
  )
  expect(expired.result.current.data).toEqual(apps)
  const menu = renderHook(() => useLocalWorkspaceOpeners(true, t, 'refresh'))
  await waitFor(() => expect(menu.result.current.status).toBe('ready'))
  expect(expired.result.current.data).toEqual([])
  expect(expired.result.current.errorMessage).toBeUndefined()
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

    const first = localTerminal.listLocalWorkspaceOpeners(initialRefresh)
    const concurrent = localTerminal.listLocalWorkspaceOpeners(true)
    await expect(Promise.all([first, concurrent])).resolves.toEqual([apps, apps])
    expect(fetch).toHaveBeenCalledOnce()

    await localTerminal.listLocalWorkspaceOpeners(true)
    expect(fetch).toHaveBeenCalledTimes(2)
  }
)
