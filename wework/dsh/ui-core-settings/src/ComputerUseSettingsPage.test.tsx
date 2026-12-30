import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import type { ComputerUseStatus } from '@/desktop/computerUse'
import { ComputerUseSettingsPage } from './ComputerUseSettingsPage'

vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/api/dsh/desktopHost', () => ({
  invokeDesktopHost: vi.fn(),
  subscribeDesktopHostEvents: () => () => {},
}))

test('only a user request prompts, and live grants override a still-running driver', async () => {
  vi.useFakeTimers()
  let status: ComputerUseStatus = {
    supported: true,
    enabled: true,
    running: false,
    paused: false,
    requiresPermissions: true,
    permissionAppName: 'Example.app',
    accessibilityPermissionGranted: false,
    screenRecordingPermissionGranted: false,
    backgroundOnly: true,
    previewEnabled: true,
    currentTool: null,
    error: null,
  }
  let copies = 0
  let prompts = 0
  const panes: string[] = []
  vi.mocked(invokeDesktopHost).mockImplementation(async method => {
    if (method === 'computerUse.status') return status
    if (
      method === 'computerUse.openAccessibilitySettings' ||
      method === 'computerUse.openScreenRecordingSettings'
    ) {
      panes.push(method)
      return
    }
    if (method === 'computerUse.copyPermissionAppPath') {
      if (!copies++) throw new Error('Clipboard unavailable')
      return
    }
    if (method === 'computerUse.requestPermissions') {
      prompts++
      return
    }
    throw new Error('Unexpected desktop action')
  })
  const refresh = async (accessibility: boolean, recording: boolean) => {
    status = {
      ...status,
      running: status.running || (accessibility && recording),
      accessibilityPermissionGranted: accessibility,
      screenRecordingPermissionGranted: recording,
    }
    await act(() => vi.advanceTimersByTimeAsync(2000))
    const granted = accessibility && recording
    expect(
      screen.getByText(
        granted
          ? 'workbench.computer_use_state_running'
          : 'workbench.computer_use_state_waiting_permissions'
      )
    ).toBeInTheDocument()
    expect(Boolean(screen.queryByTestId('computer-use-request-permissions'))).toBe(!granted)
    expect(
      (screen.getByTestId('computer-use-verify-preview-button') as HTMLButtonElement).disabled
    ).toBe(!granted)
  }
  try {
    render(<ComputerUseSettingsPage />)
    await refresh(false, false)
    expect(screen.getByTestId('computer-use-permission-guide-toggle')).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    const click = async (id: string) => {
      await act(async () => {
        fireEvent.click(screen.getByTestId(id))
      })
    }
    await click('computer-use-setup')
    expect(screen.getByTestId('computer-use-setup-dialog')).toBeInTheDocument()
    expect(panes).toEqual([])
    const dialog = screen.getByTestId('computer-use-setup-dialog')
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await click('computer-use-setup-copy-path')
      expect(dialog).toHaveTextContent('workbench.computer_use_panel_guide_copy_failed')
    } finally {
      logError.mockRestore()
    }
    await click('computer-use-setup-copy-path')
    expect(dialog).not.toHaveTextContent('workbench.computer_use_panel_guide_copy_failed')
    expect(screen.getByText('workbench.computer_use_panel_guide_paste')).toBeInTheDocument()
    await click('computer-use-setup-allow-recording')
    expect(panes).toEqual(['computerUse.openScreenRecordingSettings'])
    await refresh(false, true)
    expect(screen.queryByTestId('computer-use-setup-allow-recording')).toBeNull()
    await click('computer-use-setup-allow-control')
    expect(panes.at(-1)).toBe('computerUse.openAccessibilitySettings')
    await refresh(true, true)
    expect(screen.queryByTestId('computer-use-setup-dialog')).toBeNull()
    await refresh(false, false)
    expect(screen.queryByTestId('computer-use-setup-dialog')).toBeNull()
    expect(prompts).toBe(0)
    await act(async () => {
      fireEvent.click(screen.getByTestId('computer-use-request-permissions'))
    })
    expect(screen.getByText('workbench.computer_use_requested_hint')).toBeInTheDocument()
    await refresh(true, false)
    await refresh(true, true)
    await refresh(false, true)
    await refresh(true, true)
    expect(prompts).toBe(1)
  } finally {
    cleanup()
    vi.useRealTimers()
  }
})
