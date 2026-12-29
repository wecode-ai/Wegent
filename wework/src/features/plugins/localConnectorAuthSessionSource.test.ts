import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { TFunction } from 'i18next'
import type {
  LocalConnectorAuthResult,
  LocalConnectorAuthTransport,
} from '@/api/local/localConnectorAuth'
import { createLocalConnectorAuthSessionSource } from './localConnectorAuthSessionSource'

const image = { dataUrl: 'data:image/png;base64,cXI=' }
const waiting = { status: 'waiting_scan', sid: 'first', qrImage: image } as const

function login(
  poll: LocalConnectorAuthTransport['poll'],
  initial: LocalConnectorAuthResult = waiting
) {
  const onSuccess = vi.fn()
  const source = createLocalConnectorAuthSessionSource(
    { pluginKey: 'calendar', connectorSlug: 'calendar' },
    { start: async () => initial, poll, cancel: async () => undefined },
    false,
    1000
  )
  const t = ((key: string) => key) as TFunction
  const stop = source.observe({ t, onSuccess }).subscribe(() => undefined)
  return { source, stop, onSuccess }
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

test('an early browser failure still offers browser authorization when the manifest is absent', async () => {
  const { source, stop } = login(async () => ({ status: 'error' }), {
    status: 'preparing',
    sessionId: 'browser',
  })
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(source.getSnapshot().usesBrowser).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(source.getSnapshot()).toMatchObject({
      usesBrowser: true,
      error: 'workbench.plugins_local_browser_failed',
    })
  } finally {
    stop()
  }
})

test('a status-only poll can reuse only the same outstanding QR challenge', async () => {
  const poll = vi
    .fn<LocalConnectorAuthTransport['poll']>()
    .mockResolvedValueOnce({ status: 'waiting_scan' })
    .mockResolvedValueOnce({ status: 'waiting_scan', sid: 'second' })
    .mockResolvedValueOnce({ status: 'scanned', qrImage: image })
    .mockResolvedValueOnce({ status: 'ok', qrImage: image })
  const { source, stop, onSuccess } = login(poll)
  try {
    await vi.advanceTimersByTimeAsync(1000)
    expect(source.getSnapshot().status?.qrImage).toEqual(image)
    await vi.advanceTimersByTimeAsync(1000)
    expect(source.getSnapshot().status?.qrImage).toBeFalsy()
    await vi.advanceTimersByTimeAsync(1000)
    expect(source.getSnapshot().status).toMatchObject({ status: 'scanned', qrImage: null })
    expect(onSuccess).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3000)
    expect(source.getSnapshot().status).toMatchObject({ status: 'ok', qrImage: null })
    expect(onSuccess).toHaveBeenCalledTimes(1)
  } finally {
    stop()
  }
})

test('a poll failure discards the image and a cancelled retry ignores late approval', async () => {
  let approve!: (result: LocalConnectorAuthResult) => void
  const pending = new Promise<LocalConnectorAuthResult>(resolve => {
    approve = resolve
  })
  const poll = vi
    .fn<LocalConnectorAuthTransport['poll']>()
    .mockRejectedValueOnce(new Error('Disconnected'))
    .mockReturnValueOnce(pending)
  const { source, stop, onSuccess } = login(poll)
  try {
    await vi.advanceTimersByTimeAsync(1000)
    expect(source.getSnapshot().error).toBeTruthy()
    expect(source.getSnapshot().status?.qrImage).toBeFalsy()
    source.retry()
    expect(source.getSnapshot()).toMatchObject({ busy: true, error: null, status: null })
    await vi.advanceTimersByTimeAsync(1000)
    expect(source.getSnapshot().status?.qrImage).toEqual(image)
    source.cancelActiveSession()
    approve({ status: 'ok' })
    await vi.advanceTimersByTimeAsync(2000)
    expect(source.getSnapshot().status).toBeNull()
    expect(onSuccess).not.toHaveBeenCalled()
  } finally {
    stop()
  }
})
