import { expect, test, vi } from 'vitest'
import { invokeDesktopHost, subscribeDesktopHostEvents } from '@/api/dsh/desktopHost'
import {
  installLocalWorkspaceOpenListener,
  LOCAL_WORKSPACE_OPEN_REQUESTED_EVENT,
  type LocalWorkspaceOpenRequest,
} from './localWorkspaceOpen'

vi.mock('@/lib/runtime-environment', () => ({ isElectronRuntime: () => true }))
vi.mock('@/api/dsh/desktopHost', () => ({
  invokeDesktopHost: vi.fn(),
  subscribeDesktopHostEvents: vi.fn(() => () => {}),
}))

test('keeps a claimed batch with its owner and sends new requests to the active session', async () => {
  const first = Promise.withResolvers<LocalWorkspaceOpenRequest[]>()
  const read = vi.mocked(invokeDesktopHost)
  read.mockReturnValueOnce(first.promise).mockResolvedValueOnce([{ path: '/second' }])
  const opened: string[] = []
  const receive = (owner: string) => async (_device: string, path: string) => {
    opened.push(owner + path)
  }
  const release = installLocalWorkspaceOpenListener(receive('A'))
  const notify = vi.mocked(subscribeDesktopHostEvents).mock.calls[0][0]
  release?.()
  const stop = installLocalWorkspaceOpenListener(receive('B'))
  try {
    first.resolve([{ path: '/first' }])
    await vi.waitFor(() => expect(opened).toEqual(['A/first']))
    expect(read).toHaveBeenCalledOnce()
    notify({ type: LOCAL_WORKSPACE_OPEN_REQUESTED_EVENT, sequence: 1, payload: {} })
    await vi.waitFor(() => expect(opened).toEqual(['A/first', 'B/second']))
  } finally {
    stop?.()
  }
})
