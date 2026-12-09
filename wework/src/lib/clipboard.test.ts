import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { copyTextToClipboard } from './clipboard'

const { isElectronRuntime, invokeDesktopHost, browserCopy } = vi.hoisted(() => ({
  isElectronRuntime: vi.fn(),
  invokeDesktopHost: vi.fn(),
  browserCopy: vi.fn(),
}))

vi.mock('@/lib/runtime-environment', () => ({ isElectronRuntime }))
vi.mock('@/api/dsh/desktopHost', () => ({ invokeDesktopHost }))
vi.mock('@wegent/collaboration/markdown', () => ({
  browserMarkdownServices: { copyText: browserCopy },
}))

beforeEach(() => {
  vi.resetAllMocks()
  isElectronRuntime.mockReturnValue(true)
})

afterEach(() => {
  delete window.weworkElectronClipboard
})

test('an IPC failure propagates without attempting another clipboard write', async () => {
  const failure = new Error('Clipboard unavailable')
  const writeText = vi.fn().mockRejectedValue(failure)
  window.weworkElectronClipboard = { writeText }

  await expect(copyTextToClipboard('  内容\n')).rejects.toBe(failure)
  expect(writeText).toHaveBeenCalledExactlyOnceWith('  内容\n')
  expect(invokeDesktopHost).not.toHaveBeenCalled()
  expect(browserCopy).not.toHaveBeenCalled()
})

test('isolated Electron surfaces and browser pages retain their existing clipboard transport', async () => {
  await copyTextToClipboard('  isolated\n')
  expect(invokeDesktopHost).toHaveBeenCalledExactlyOnceWith('clipboard.writeText', {
    text: '  isolated\n',
  })

  isElectronRuntime.mockReturnValue(false)
  await copyTextToClipboard('browser')
  expect(browserCopy).toHaveBeenCalledExactlyOnceWith('browser')
})
