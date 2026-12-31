import { act, renderHook, waitFor } from '@testing-library/react'
import type { WorkspaceStandInSettings } from '@wegent/collaboration'
import { requestDshExecutor } from '@/api/dsh/executorTransport'
import { createLocalAppServices } from '@/api/local/localServices'
import { conversationProviderEvents } from '@/features/model-settings/localModelSettings'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { createTestWebLocks } from '@/test/web-locks'
import { useStandInModels } from './useStandInModels'

const DEVICE_ID = 'device-uuid'
const catalog = {
  models: [
    {
      runtime: 'codex',
      provider: 'openai',
      model_id: 'gpt-test',
      source: 'native',
      is_default: true,
    },
  ],
  runtimes: ['codex'],
}
const draft = {
  enabled: true,
  executionDeviceId: DEVICE_ID,
  prompt: '',
  version: 0,
} as unknown as WorkspaceStandInSettings

function servicesWithCatalog(read: () => Promise<unknown>) {
  return {
    standInApi: { catalog: vi.fn(read) },
    modelApi: { listModels: vi.fn(async () => ({ data: [] })) },
  } as unknown as WorkbenchServices
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

test('loads local assistant models while pull request observers hold every background slot', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
  Object.defineProperty(navigator, 'locks', { configurable: true, value: createTestWebLocks() })
  let finishObservers!: () => void
  const observersFinished = new Promise<void>(resolve => (finishObservers = resolve))
  const dispatched: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const { method } = JSON.parse(String(init.body)) as { method: string }
      dispatched.push(method)
      if (method === 'device.execute_command') await observersFinished
      return Response.json({ ok: true, result: catalog })
    })
  )
  const services = createLocalAppServices({
    ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: DEVICE_ID }),
    subscribe: vi.fn(),
    request: (method, params, _deviceId, options) => requestDshExecutor(method, params, options),
  })
  const observers = ['connection_observer_start', 'connection_observer_stop'].map(command_key =>
    requestDshExecutor('device.execute_command', { command_key })
  )
  try {
    await waitFor(() => expect(dispatched).toHaveLength(2))
    const read = services.standInApi!.catalog(DEVICE_ID, { includeCodex: true })
    await waitFor(() => expect(dispatched).toContain('runtime.runner.catalog'))
    await expect(read).resolves.toEqual(catalog)
  } finally {
    finishObservers()
    await Promise.all(observers)
  }
})

test('retries a timed out device catalog once without reporting an error', async () => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const services = servicesWithCatalog(async () => catalog)
  vi.mocked(services.standInApi!.catalog).mockImplementationOnce(() => new Promise(() => {}))
  const { result } = renderHook(() => useStandInModels(services, draft))

  await act(() => vi.advanceTimersByTimeAsync(14_999))
  expect(services.standInApi!.catalog).toHaveBeenCalledTimes(1)
  expect(result.current.isSourceLoading('native')).toBe(true)
  await act(() => vi.advanceTimersByTimeAsync(1))

  expect(services.standInApi!.catalog).toHaveBeenCalledTimes(2)
  expect(result.current.errors.native).toBeNull()
  expect(result.current.isSourceLoading('native')).toBe(false)
  expect(result.current.models).toHaveLength(1)
})

test('stops after one retry and does not retry other failures', async () => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const stalled = servicesWithCatalog(() => new Promise(() => {}))
  const timedOut = renderHook(() => useStandInModels(stalled, draft))
  await act(() => vi.advanceTimersByTimeAsync(60_000))
  expect(stalled.standInApi!.catalog).toHaveBeenCalledTimes(2)
  expect(timedOut.result.current.errors.native).toBeTruthy()

  const offline = servicesWithCatalog(async () => {
    throw Object.assign(new Error('offline'), { code: 'runtime_unavailable' })
  })
  const failed = renderHook(() => useStandInModels(offline, draft))
  await act(() => vi.advanceTimersByTimeAsync(60_000))
  expect(offline.standInApi!.catalog).toHaveBeenCalledTimes(1)
  expect(failed.result.current.errors.native).toBeTruthy()
})

test('reports a stalled billing read after one timeout because its panes share one request', async () => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const services = servicesWithCatalog(async () => catalog)
  // A billing failure is surfaced only while the saved model is missing from the catalog.
  const model = { source: 'native', runtime: 'codex', provider: 'openai', model_id: 'missing' }
  const missingDraft = { ...draft, model } as unknown as WorkspaceStandInSettings
  const { result } = renderHook(() => useStandInModels(services, missingDraft))
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect(result.current.errors.native).toBeNull()

  vi.mocked(services.standInApi!.catalog).mockImplementation(() => new Promise(() => {}))
  act(() => {
    conversationProviderEvents.dispatchEvent(
      new CustomEvent('change', { detail: { deviceId: DEVICE_ID, billingOnly: true } })
    )
  })
  await act(() => vi.advanceTimersByTimeAsync(15_000))
  expect(services.standInApi!.catalog).toHaveBeenCalledTimes(2)
  expect(result.current.errors.native).toBeTruthy()
})

test('does not retry a timed out catalog after a newer read or after the page closes', async () => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const superseded = servicesWithCatalog(async () => catalog)
  vi.mocked(superseded.standInApi!.catalog).mockImplementationOnce(() => new Promise(() => {}))
  const open = renderHook(() => useStandInModels(superseded, draft))
  await act(() => vi.advanceTimersByTimeAsync(5_000))
  act(() => open.result.current.refresh())
  await act(() => vi.advanceTimersByTimeAsync(60_000))
  expect(superseded.standInApi!.catalog).toHaveBeenCalledTimes(2)
  expect(open.result.current.models).toHaveLength(1)

  const stalled = servicesWithCatalog(() => new Promise(() => {}))
  const closed = renderHook(() => useStandInModels(stalled, draft))
  await act(() => vi.advanceTimersByTimeAsync(5_000))
  closed.unmount()
  await act(() => vi.advanceTimersByTimeAsync(60_000))
  expect(stalled.standInApi!.catalog).toHaveBeenCalledTimes(1)
})
