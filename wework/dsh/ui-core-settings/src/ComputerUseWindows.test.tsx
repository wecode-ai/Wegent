import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { ComputerUseWindowsBackground } from './ComputerUseWindows'

vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
afterEach(cleanup)

test('Windows keeps background mode until explicitly confirmed and discards an interrupted request', async () => {
  const onChange = vi.fn()
  const row = (checked: boolean, disabled = false) => (
    <ComputerUseWindowsBackground checked={checked} disabled={disabled} onChange={onChange} />
  )
  const { rerender } = render(row(true))
  const toggle = () => fireEvent.click(screen.getByTestId('computer-use-background-only-toggle'))
  const cancel = () => screen.getByTestId('computer-use-windows-foreground-cancel')
  toggle()
  await waitFor(() => expect(cancel()).toHaveFocus())
  fireEvent.click(cancel())
  toggle()
  rerender(row(true, true))
  rerender(row(true))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(onChange).not.toHaveBeenCalled()
  for (let cycle = 0; cycle < 2; cycle++) {
    toggle()
    fireEvent.click(screen.getByTestId('computer-use-windows-foreground-confirm'))
    rerender(row(false))
    toggle()
    rerender(row(true))
  }
  expect(onChange.mock.calls).toEqual([[false], [true], [false], [true]])
})
