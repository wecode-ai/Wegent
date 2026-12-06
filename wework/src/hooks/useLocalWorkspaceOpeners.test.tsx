import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import {
  listLocalWorkspaceOpeners,
  type LocalWorkspaceOpenerAvailability,
} from '@/lib/local-terminal'
import { useLocalWorkspaceOpeners } from './useLocalWorkspaceOpeners'

vi.mock('@/lib/local-terminal', () => ({ listLocalWorkspaceOpeners: vi.fn() }))

function Probe({ active, id }: { active: boolean; id: string }) {
  const catalog = useLocalWorkspaceOpeners(active)
  return (
    <div>
      <span
        data-testid={id}
        data-status={catalog.status}
        data-catalog={catalog.data?.map(item => item.label).join(',')}
      >
        {catalog.status === 'error'
          ? String(catalog.error)
          : catalog.data?.map(item => item.label).join(',')}
      </span>
      <button data-testid={id + '-refresh'} onClick={() => void catalog.refresh()}>
        Refresh
      </button>
    </div>
  )
}
const editors: LocalWorkspaceOpenerAvailability[] = [
  {
    id: 'vscode',
    available: true,
    label: 'VS Code',
    category: 'general',
  },
]

test('shares a pending native catalog between active views and publishes explicit refreshes to both', async () => {
  let finish!: (value: LocalWorkspaceOpenerAvailability[]) => void
  const load = vi
    .mocked(listLocalWorkspaceOpeners)
    .mockReset()
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve
        })
    )
    .mockResolvedValueOnce([{ ...editors[0], label: 'Updated Code' }])
  const { rerender, unmount } = render(
    <>
      <Probe id="first" active={false} />
      <Probe id="second" active={false} />
    </>
  )
  expect(load).not.toHaveBeenCalled()
  rerender(
    <>
      <Probe id="first" active />
      <Probe id="second" active />
    </>
  )
  expect(load).toHaveBeenCalledOnce()
  expect(load).toHaveBeenLastCalledWith(false)
  await act(async () => finish(editors))
  expect(screen.getByTestId('first')).toHaveTextContent('VS Code')
  expect(screen.getByTestId('second')).toHaveTextContent('VS Code')
  fireEvent.click(screen.getByTestId('first-refresh'))
  await waitFor(() => expect(screen.getByTestId('second')).toHaveTextContent('Updated Code'))
  expect(load).toHaveBeenCalledTimes(2)
  expect(load).toHaveBeenLastCalledWith(true)
  unmount()
})

test('isolates native catalog failures and recovers on an explicit refresh', async () => {
  const load = vi
    .mocked(listLocalWorkspaceOpeners)
    .mockReset()
    .mockRejectedValueOnce(new Error('Native catalog unavailable'))
    .mockResolvedValueOnce(editors)
  const { unmount } = render(<Probe id="catalog" active />)
  await waitFor(() =>
    expect(screen.getByTestId('catalog')).toHaveTextContent('Native catalog unavailable')
  )
  fireEvent.click(screen.getByTestId('catalog-refresh'))
  await waitFor(() => expect(screen.getByTestId('catalog')).toHaveTextContent('VS Code'))
  expect(screen.getByTestId('catalog')).toHaveAttribute('data-status', 'ready')
  expect(load).toHaveBeenCalledTimes(2)
  unmount()
})

test('passively refreshes the catalog when the application regains focus', async () => {
  const load = vi.mocked(listLocalWorkspaceOpeners).mockReset().mockResolvedValue(editors)
  const now = vi.spyOn(Date, 'now')
  let clock = 10_000_000_000_000
  now.mockImplementation(() => clock)
  const { unmount } = render(<Probe id="focus-catalog" active />)
  try {
    await waitFor(() => expect(screen.getByTestId('focus-catalog')).toHaveTextContent('VS Code'))
    const beforeFocus = load.mock.calls.length

    act(() => window.dispatchEvent(new Event('focus')))

    await waitFor(() => expect(load).toHaveBeenCalledTimes(beforeFocus + 1))
    expect(load).toHaveBeenLastCalledWith(true)

    act(() => window.dispatchEvent(new Event('focus')))
    expect(load).toHaveBeenCalledTimes(beforeFocus + 1)

    clock += 30_001
    act(() => window.dispatchEvent(new Event('focus')))
    await waitFor(() => expect(load).toHaveBeenCalledTimes(beforeFocus + 2))
  } finally {
    unmount()
    now.mockRestore()
  }
})

test('retains the last successful catalog after a refresh failure', async () => {
  const load = vi
    .mocked(listLocalWorkspaceOpeners)
    .mockReset()
    .mockResolvedValueOnce(editors)
    .mockRejectedValueOnce(new Error('Refresh failed'))
  const { unmount } = render(<Probe id="stale-catalog" active />)
  await waitFor(() => expect(load).toHaveBeenCalledOnce())
  await waitFor(() =>
    expect(screen.getByTestId('stale-catalog')).toHaveAttribute('data-catalog', 'VS Code')
  )

  fireEvent.click(screen.getByTestId('stale-catalog-refresh'))

  await waitFor(() =>
    expect(screen.getByTestId('stale-catalog')).toHaveAttribute('data-status', 'error')
  )
  expect(screen.getByTestId('stale-catalog')).toHaveAttribute('data-catalog', 'VS Code')
  unmount()
})
