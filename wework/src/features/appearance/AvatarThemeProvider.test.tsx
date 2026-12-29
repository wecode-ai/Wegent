import { act, render, waitFor } from '@testing-library/react'
import { AgentFace } from '@wegent/collaboration/conversation/avatars'
import { expect, test, vi } from 'vitest'
import { AvatarThemeProvider } from './AvatarThemeProvider'

const read = vi.hoisted(() => vi.fn())
vi.mock('@/api/dsh/desktopHost', () => ({ invokeDesktopHost: read }))

test('loads one sheet on demand and releases late decodes after all avatars detach', async () => {
  const pending = Promise.withResolvers<void>()
  const decode = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined)
  const release = vi.fn()
  let index = 0
  vi.stubGlobal(
    'Image',
    class {
      decode = decode
    }
  )
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = () => 'blob:theme-' + ++index
      static revokeObjectURL = release
    }
  )
  read.mockResolvedValue('AQ==')
  const view = (count: number) => (
    <AvatarThemeProvider style="custom:Example">
      {Array.from({ length: count }, (_, i) => (
        <AgentFace key={i} className="size-7" state="idle" />
      ))}
    </AvatarThemeProvider>
  )
  try {
    const { container, rerender, unmount } = render(view(0))
    expect(read).not.toHaveBeenCalled()
    rerender(view(2))
    await waitFor(() => expect(decode).toHaveBeenCalledOnce())
    rerender(view(0))
    rerender(view(2))
    await waitFor(() =>
      expect(container.querySelectorAll('img[src="blob:theme-2"]')).toHaveLength(2)
    )
    await act(async () => pending.resolve())
    expect(release).toHaveBeenCalledWith('blob:theme-1')
    rerender(view(1))
    expect(container.querySelector('img')?.src).toBe('blob:theme-2')
    expect(release).toHaveBeenCalledOnce()
    rerender(view(0))
    expect(release).toHaveBeenCalledWith('blob:theme-2')
    rerender(view(1))
    await waitFor(() => expect(container.querySelector('img')?.src).toBe('blob:theme-3'))
    unmount()
    expect(release).toHaveBeenCalledWith('blob:theme-3')
  } finally {
    vi.unstubAllGlobals()
  }
})
