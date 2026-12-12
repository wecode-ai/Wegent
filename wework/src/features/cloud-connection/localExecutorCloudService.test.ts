import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createLocalExecutorCloudService } from './localExecutorCloudService'

const mocks = vi.hoisted(() => ({
  applyLocalExecutorCloudConnection: vi.fn(),
  refreshLocalExecutorCloudConnectionStatus: vi.fn(),
  setLocalExecutorCloudConnectionStatus: vi.fn(),
  reconfigureLocalExecutor: vi.fn(),
  ensureLocalExecutorAvailable: vi.fn(),
  requestLocalExecutor: vi.fn(),
  synchronizeConnectorApps: vi.fn(),
  configurePluginNativeAuthorization: vi.fn(),
}))

vi.mock('./localExecutorCloudConnection', () => ({
  applyLocalExecutorCloudConnection: mocks.applyLocalExecutorCloudConnection,
}))

vi.mock('./localExecutorCloudConnectionStatus', () => ({
  refreshLocalExecutorCloudConnectionStatus: mocks.refreshLocalExecutorCloudConnectionStatus,
  setLocalExecutorCloudConnectionStatus: mocks.setLocalExecutorCloudConnectionStatus,
}))

vi.mock('@/desktop/localExecutor', () => ({
  ensureLocalExecutorAvailable: mocks.ensureLocalExecutorAvailable,
  reconfigureLocalExecutor: mocks.reconfigureLocalExecutor,
  requestLocalExecutor: mocks.requestLocalExecutor,
}))

vi.mock('./connectorAppSync', () => ({
  ConnectorSyncAbortedError: class extends Error {},
  synchronizeConnectorApps: mocks.synchronizeConnectorApps,
}))

vi.mock('./cloudConnectionAvailability', () => ({
  isCloudConnectionUiAvailable: () => true,
}))

vi.mock('@/features/plugins/pluginNativeAuthorization', () => ({
  configurePluginNativeAuthorization: mocks.configurePluginNativeAuthorization,
}))

const CONNECTED_INPUT = {
  apiBaseUrl: 'http://127.0.0.1:8000/api',
  backendUrl: 'http://127.0.0.1:8000',
  socketBaseUrl: 'http://127.0.0.1:8000',
  isConnected: true,
  status: 'connected' as const,
  token: 'cloud-token',
  user: { id: 1, user_name: 'tester' },
  preferencesLoaded: true,
}

describe('localExecutorCloudService restart recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    mocks.applyLocalExecutorCloudConnection.mockResolvedValue({ connected: true })
    mocks.refreshLocalExecutorCloudConnectionStatus.mockResolvedValue({
      configured: true,
      connected: true,
    })
    mocks.reconfigureLocalExecutor.mockResolvedValue({ running: true, ready: true })
    mocks.synchronizeConnectorApps.mockResolvedValue({ changed: false })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  test.each(['connected', 'disconnected'] as const)(
    'keeps the native profile while desktop restoration is pending, then applies %s',
    async outcome => {
      const service = createLocalExecutorCloudService()
      const pending = {
        status: 'restoring' as const,
        isConnected: false,
        token: null,
        user: null,
        preferencesLoaded: true,
      }
      try {
        service.observe({ ...pending, preferencesLoaded: false })
        service.observe(pending)
        service.observe({ ...pending, apiBaseUrl: CONNECTED_INPUT.apiBaseUrl })
        service.observe({ ...pending, status: 'error' })
        service.observe({ ...pending, status: 'connecting' })
        window.dispatchEvent(new Event('wegent:connector-authorization-changed'))
        await vi.advanceTimersByTimeAsync(0)

        expect(mocks.applyLocalExecutorCloudConnection).not.toHaveBeenCalled()
        expect(mocks.synchronizeConnectorApps).not.toHaveBeenCalled()
        expect(mocks.requestLocalExecutor).not.toHaveBeenCalled()
        expect(mocks.setLocalExecutorCloudConnectionStatus).toHaveBeenLastCalledWith({
          apiBaseUrl: '',
          connected: false,
        })

        if (outcome === 'connected') {
          service.observe(CONNECTED_INPUT)
          await vi.waitFor(() => expect(mocks.synchronizeConnectorApps).toHaveBeenCalledTimes(1))
          expect(mocks.applyLocalExecutorCloudConnection).toHaveBeenCalledTimes(1)
          expect(mocks.applyLocalExecutorCloudConnection).toHaveBeenCalledWith(
            expect.objectContaining({ isConnected: true, token: CONNECTED_INPUT.token }),
            expect.anything()
          )
          expect(mocks.requestLocalExecutor).not.toHaveBeenCalled()
        } else {
          mocks.applyLocalExecutorCloudConnection.mockResolvedValueOnce({ connected: false })
          service.observe({ ...pending, status: 'disconnected' })
          await vi.waitFor(() => expect(mocks.requestLocalExecutor).toHaveBeenCalledTimes(1))
          expect(mocks.requestLocalExecutor).toHaveBeenCalledWith(
            'runtime.connectors.clear',
            expect.anything()
          )
          expect(mocks.applyLocalExecutorCloudConnection).toHaveBeenCalledTimes(1)
          expect(mocks.applyLocalExecutorCloudConnection).toHaveBeenCalledWith(
            expect.objectContaining({ isConnected: false, token: null }),
            expect.anything()
          )
        }
      } finally {
        service.dispose()
      }
    }
  )

  test('reapplies backend auth before reconfiguring Codex runtime when a restarted executor loses configuration', async () => {
    const order: string[] = []
    mocks.applyLocalExecutorCloudConnection.mockImplementation(async () => {
      order.push('backend.configure')
      return { connected: true }
    })
    mocks.reconfigureLocalExecutor.mockImplementation(async () => {
      order.push('runtime_config.update')
      return { running: true, ready: true }
    })
    mocks.synchronizeConnectorApps.mockImplementation(async () => {
      order.push('connectors.sync')
      return { changed: false }
    })

    const service = createLocalExecutorCloudService()
    try {
      service.observe(CONNECTED_INPUT)
      await vi.waitFor(() =>
        expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledTimes(1)
      )
      expect(mocks.reconfigureLocalExecutor).not.toHaveBeenCalled()

      order.length = 0
      mocks.refreshLocalExecutorCloudConnectionStatus.mockResolvedValueOnce({
        configured: false,
        connected: false,
      })
      await vi.advanceTimersByTimeAsync(1_000)

      await vi.waitFor(() => expect(mocks.reconfigureLocalExecutor).toHaveBeenCalledTimes(1))
      expect(order).toEqual(['backend.configure', 'runtime_config.update', 'connectors.sync'])
    } finally {
      service.dispose()
    }
  })

  test('handleExecutorRestarted interrupts retry backoff and retries runtime config after transient failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const service = createLocalExecutorCloudService()
    try {
      mocks.applyLocalExecutorCloudConnection.mockRejectedValueOnce(new Error('executor exiting'))
      service.observe(CONNECTED_INPUT)
      await vi.waitFor(() =>
        expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledTimes(1)
      )
      expect(mocks.applyLocalExecutorCloudConnection).toHaveBeenCalledTimes(1)

      // Executor restarted immediately while backoff timer was waiting 30s.
      mocks.applyLocalExecutorCloudConnection.mockResolvedValue({ connected: true })
      mocks.refreshLocalExecutorCloudConnectionStatus
        .mockResolvedValueOnce({ configured: false, connected: false })
        .mockResolvedValueOnce({ configured: true, connected: true })
      mocks.reconfigureLocalExecutor
        .mockRejectedValueOnce(new Error('transient proxy read failure'))
        .mockResolvedValueOnce({ running: true, ready: true })

      expect(service.handleExecutorRestarted()).toBe(true)
      await vi.waitFor(() =>
        expect(mocks.applyLocalExecutorCloudConnection).toHaveBeenCalledTimes(2)
      )
      await vi.waitFor(() => expect(mocks.reconfigureLocalExecutor).toHaveBeenCalledTimes(1))

      // Next 1s health tick retries the failed runtime config resync cleanly.
      await vi.advanceTimersByTimeAsync(1_000)
      await vi.waitFor(() => expect(mocks.reconfigureLocalExecutor).toHaveBeenCalledTimes(2))
    } finally {
      service.dispose()
      warn.mockRestore()
      errorLog.mockRestore()
    }
  })
})
