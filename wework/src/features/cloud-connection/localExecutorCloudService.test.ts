import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { DshExecutorTransportError } from '@/api/dsh/executorTransport'
import {
  CONNECTOR_TOOLS_READY_EVENT,
  type ConnectorToolsReady,
  notifyConnectorAuthorizationChanged,
} from '@/api/cloud/connectorApps'
import { createLocalExecutorCloudService } from './localExecutorCloudService'
import { createLocalRuntimeStartupSource } from '@/features/local-runtime/localRuntimeStartupSource'

const mocks = vi.hoisted(() => ({
  subscribeDshExecutorEvents: vi.fn(),
  applyLocalExecutorCloudConnection: vi.fn(),
  refreshLocalExecutorCloudConnectionStatus: vi.fn(),
  setLocalExecutorCloudConnectionStatus: vi.fn(),
  reconfigureLocalExecutor: vi.fn(),
  ensureLocalExecutorAvailable: vi.fn(),
  requestLocalExecutor: vi.fn(),
  renewConnectorToken: vi.fn(),
  synchronizeConnectorApps: vi.fn(),
  configurePluginNativeAuthorization: vi.fn(),
}))

vi.mock('@/api/dsh/executorTransport', async original => ({
  ...(await original<object>()),
  subscribeDshExecutorEvents: mocks.subscribeDshExecutorEvents,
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
  renewConnectorToken: mocks.renewConnectorToken,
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

  test('keeps the registered device owner when impersonation starts during executor startup', async () => {
    const ready = Promise.withResolvers<{ phase: 'ready'; error: null }>()
    const startup = createLocalRuntimeStartupSource(true, 10_000)
    const start = () => ready.promise
    const previous = startup.subscribe(() => {}, start, CONNECTED_INPUT)
    previous()
    const leave = startup.subscribe(() => {}, start, 'keep-registration')
    try {
      ready.resolve({ phase: 'ready', error: null })
      await vi.advanceTimersByTimeAsync(0)
      expect(startup.getSnapshot().state.phase).toBe('ready')
      expect(mocks.applyLocalExecutorCloudConnection.mock.lastCall?.[0]).toMatchObject({
        isConnected: true,
        user: CONNECTED_INPUT.user,
        token: CONNECTED_INPUT.token,
      })
    } finally {
      leave()
      await vi.advanceTimersByTimeAsync(0)
    }
  })

  test('renews during slow scoped discovery without repeating a catalog sync', async () => {
    let release!: () => void
    const blocked = new Promise<void>(resolve => {
      release = resolve
    })
    const deadline = () => ({ expiresAtMs: Date.now() + 900_000, expiresInSeconds: 900 })
    mocks.renewConnectorToken.mockImplementation(async () => deadline())
    mocks.synchronizeConnectorApps.mockImplementation(async ({ slug, onConfigured }) => {
      if (!slug) onConfigured(deadline())
      else await blocked
      return { changed: false, callableSlugs: slug ? [slug] : [] }
    })
    const service = createLocalExecutorCloudService()
    try {
      service.observe(CONNECTED_INPUT)
      await vi.advanceTimersByTimeAsync(0)
      const receipt = notifyConnectorAuthorizationChanged('linear')
      expect(receipt).toBeDefined()
      expect(notifyConnectorAuthorizationChanged('linear')).toBe(receipt)
      await vi.advanceTimersByTimeAsync(840_000)
      expect(mocks.renewConnectorToken).toHaveBeenCalledTimes(1)
      expect(mocks.synchronizeConnectorApps.mock.calls.map(([input]) => input.slug)).toEqual([
        undefined,
        'linear',
      ])
      release()
      await expect(receipt).resolves.toBe(true)
    } finally {
      release()
      service.dispose()
    }
  })

  test('recovers a scoped authorization when another writer advances the executor revision', async () => {
    const deadline = { expiresAtMs: Date.now() + 900_000, expiresInSeconds: 900 }
    let executorRevision = 0
    mocks.renewConnectorToken.mockImplementation(async (_url, _token, revision) => {
      executorRevision = Math.max(executorRevision, revision)
      return deadline
    })
    mocks.synchronizeConnectorApps.mockImplementation(
      async ({ slug, syncRevision, configured, onConfigured }) => {
        if (syncRevision !== executorRevision && configured)
          throw new DshExecutorTransportError('connector_sync_superseded', 'Configuration changed')
        if (!configured) {
          executorRevision = syncRevision
          onConfigured(deadline)
        }
        return { changed: false, callableSlugs: slug ? [slug] : [] }
      }
    )
    const service = createLocalExecutorCloudService()
    try {
      service.observe(CONNECTED_INPUT)
      await vi.advanceTimersByTimeAsync(10)
      executorRevision = Date.now() * 1000
      await vi.advanceTimersByTimeAsync(1)
      await expect(notifyConnectorAuthorizationChanged('linear')).resolves.toBe(true)
      expect(mocks.renewConnectorToken).toHaveBeenCalledTimes(1)
      expect(
        mocks.synchronizeConnectorApps.mock.calls.filter(([input]) => !input.slug)
      ).toHaveLength(1)
    } finally {
      service.dispose()
    }
  })

  test('publishes scoped readiness after an automatic retry with no tool changes', async () => {
    const deadline = { expiresAtMs: Date.now() + 900_000, expiresInSeconds: 900 }
    mocks.synchronizeConnectorApps.mockImplementation(async ({ slug, onConfigured }) => {
      if (!slug) onConfigured(deadline)
      return { changed: false, callableSlugs: slug ? [slug] : [] }
    })
    const service = createLocalExecutorCloudService()
    const recovered: string[] = []
    const observe = (event: Event) => {
      const ready = (event as CustomEvent<ConnectorToolsReady>).detail
      if (ready.has('tickets')) recovered.push('tickets')
    }
    window.addEventListener(CONNECTOR_TOOLS_READY_EVENT, observe)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      service.observe(CONNECTED_INPUT)
      await vi.advanceTimersByTimeAsync(0)
      mocks.synchronizeConnectorApps.mockRejectedValueOnce(new Error('temporarily offline'))
      await expect(notifyConnectorAuthorizationChanged('tickets')).resolves.toBe(false)
      await expect(notifyConnectorAuthorizationChanged('calendar')).resolves.toBe(true)
      expect(recovered).toEqual([])
      await vi.advanceTimersByTimeAsync(30_000)
      expect(recovered).toEqual(['tickets'])
    } finally {
      service.dispose()
      window.removeEventListener(CONNECTOR_TOOLS_READY_EVENT, observe)
      log.mockRestore()
    }
  })

  test('overflow reports each requested grant and reconciles independent catalog changes', async () => {
    const deadline = () => ({ expiresAtMs: Date.now() + 900_000, expiresInSeconds: 900 })
    mocks.renewConnectorToken.mockImplementation(async () => deadline())
    mocks.synchronizeConnectorApps.mockImplementation(
      async ({ slug, configured, onConfigured }) => {
        if (!configured) onConfigured(deadline())
        return { changed: false, callableSlugs: slug ? [slug] : ['available'] }
      }
    )
    const service = createLocalExecutorCloudService()
    try {
      service.observe(CONNECTED_INPUT)
      await vi.advanceTimersByTimeAsync(0)
      for (let i = 0; i < 32; i++) notifyConnectorAuthorizationChanged('app-' + i)
      const missing = notifyConnectorAuthorizationChanged('missing')
      const available = notifyConnectorAuthorizationChanged('available')
      await expect(missing).resolves.toBe(false)
      await expect(available).resolves.toBe(true)
      const catalogs = () =>
        mocks.synchronizeConnectorApps.mock.calls.filter(([input]) => !input.slug)
      expect(catalogs()).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(900_000)
      expect(catalogs()).toHaveLength(3)
      expect(catalogs().at(-1)?.[0].configured).toBe(true)
    } finally {
      service.dispose()
    }
  })

  test('reapplies backend auth before reconfiguring Codex runtime when a restarted executor loses configuration', async () => {
    const order: string[] = []
    mocks.applyLocalExecutorCloudConnection.mockImplementation(async () => {
      order.push('backend.configure')
      const notify = mocks.subscribeDshExecutorEvents.mock.calls[0][0]
      notify({ event: 'executor.backend.status_changed' })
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
      await vi.advanceTimersByTimeAsync(30_000)

      await vi.waitFor(() => expect(mocks.reconfigureLocalExecutor).toHaveBeenCalledTimes(1))
      expect(order).toEqual(['backend.configure', 'runtime_config.update', 'connectors.sync'])
      expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledTimes(3)
    } finally {
      service.dispose()
    }
  })

  test('restores only the cached plugin scope when an offline write loses its executor', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const service = createLocalExecutorCloudService()
    const offline = {
      ...CONNECTED_INPUT,
      isConnected: false,
      token: null,
      restorePluginScope: true,
    }
    try {
      mocks.applyLocalExecutorCloudConnection
        .mockRejectedValueOnce(new Error('executor exiting'))
        .mockResolvedValue({ connected: false })
      service.observe(offline)
      service.handleExecutorRestarted()
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.applyLocalExecutorCloudConnection).toHaveBeenCalledTimes(2)
      expect(mocks.applyLocalExecutorCloudConnection.mock.lastCall?.[0]).toMatchObject({
        restorePluginScope: true,
        isConnected: false,
        token: null,
        user: { id: 1 },
      })
      await vi.advanceTimersByTimeAsync(30_000)
      expect(mocks.applyLocalExecutorCloudConnection).toHaveBeenCalledTimes(2)
      expect(mocks.refreshLocalExecutorCloudConnectionStatus).not.toHaveBeenCalled()
      service.observe({ ...offline, restorePluginScope: false })
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.applyLocalExecutorCloudConnection.mock.lastCall?.[0].restorePluginScope).toBe(
        false
      )
    } finally {
      service.dispose()
      warn.mockRestore()
    }
  })

  test('polls executor backend status at a low idle cadence', async () => {
    const service = createLocalExecutorCloudService()
    try {
      service.observe(CONNECTED_INPUT)
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(29_999)
      expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1)
      expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledTimes(2)
    } finally {
      service.dispose()
    }
  })

  test('registration during restart recovery shares the pending configuration write', async () => {
    const writing = Promise.withResolvers<{ running: boolean; ready: boolean }>()
    mocks.reconfigureLocalExecutor.mockReturnValueOnce(writing.promise)
    const service = createLocalExecutorCloudService()
    try {
      service.observe(CONNECTED_INPUT)
      expect(service.handleExecutorRestarted()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.reconfigureLocalExecutor).toHaveBeenCalledOnce()
      const notify = mocks.subscribeDshExecutorEvents.mock.calls[0][0]
      notify({ event: 'executor.backend.status_changed' })
      await vi.advanceTimersByTimeAsync(0)
      writing.resolve({ running: true, ready: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.reconfigureLocalExecutor).toHaveBeenCalledOnce()
      expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
    }
  })

  test('retries a failed restart write promptly when renewal overlaps the status read', async () => {
    const status = Promise.withResolvers<{ configured: boolean; connected: boolean }>()
    const writing = Promise.withResolvers<never>()
    mocks.applyLocalExecutorCloudConnection.mockResolvedValueOnce({
      connected: true,
      runtimeAuthTokenExpiresIn: 5,
    })
    mocks.reconfigureLocalExecutor.mockReturnValueOnce(writing.promise)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const service = createLocalExecutorCloudService()
    try {
      service.observe(CONNECTED_INPUT)
      await vi.advanceTimersByTimeAsync(3_900)
      mocks.refreshLocalExecutorCloudConnectionStatus.mockReturnValueOnce(status.promise)
      service.handleExecutorRestarted()
      await vi.advanceTimersByTimeAsync(100)
      status.resolve({ configured: true, connected: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.reconfigureLocalExecutor).toHaveBeenCalledOnce()
      writing.reject(new Error('transient configuration failure'))
      await vi.advanceTimersByTimeAsync(4_999)
      expect(mocks.reconfigureLocalExecutor).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      expect(mocks.reconfigureLocalExecutor).toHaveBeenCalledTimes(2)
    } finally {
      service.dispose()
      warn.mockRestore()
    }
  })

  test('keeps disconnect notifications and status polling live during credential renewal', async () => {
    const renewal = Promise.withResolvers<{ connected: boolean }>()
    mocks.applyLocalExecutorCloudConnection
      .mockResolvedValueOnce({ connected: true, runtimeAuthTokenExpiresIn: 5 })
      .mockReturnValueOnce(renewal.promise)
    const service = createLocalExecutorCloudService()
    try {
      service.observe(CONNECTED_INPUT)
      await vi.advanceTimersByTimeAsync(4_000)
      expect(mocks.applyLocalExecutorCloudConnection).toHaveBeenCalledTimes(2)
      expect(service.handleExecutorRestarted()).toBe(true)
      const notify = mocks.subscribeDshExecutorEvents.mock.calls[0][0]
      mocks.refreshLocalExecutorCloudConnectionStatus.mockResolvedValueOnce({
        configured: true,
        connected: false,
      })
      notify({ event: 'executor.backend.status_changed' })
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledTimes(3)
    } finally {
      service.dispose()
      renewal.resolve({ connected: true })
    }
  })

  test('coalesces connection changes during a status read and releases the listener', async () => {
    const pending = Promise.withResolvers<{ configured: boolean; connected: boolean }>()
    mocks.refreshLocalExecutorCloudConnectionStatus.mockReturnValueOnce(pending.promise)
    const unsubscribe = vi.fn()
    mocks.subscribeDshExecutorEvents.mockReturnValueOnce(unsubscribe)
    const service = createLocalExecutorCloudService()
    try {
      service.observe(CONNECTED_INPUT)
      await vi.advanceTimersByTimeAsync(0)
      const notify = mocks.subscribeDshExecutorEvents.mock.calls[0][0]
      notify({ event: 'executor.backend.status_changed' })
      notify({ event: 'executor.backend.status_changed' })
      expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledTimes(1)
      pending.resolve({ configured: true, connected: false })
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(29_999)
      expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledTimes(2)
    } finally {
      service.dispose()
    }
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  test.each([null, { configured: true, connected: false }])(
    'retries unavailable status %j quickly and resumes the idle cadence',
    async unavailable => {
      mocks.refreshLocalExecutorCloudConnectionStatus
        .mockResolvedValueOnce(unavailable)
        .mockResolvedValueOnce({ configured: true, connected: true })
      const service = createLocalExecutorCloudService()
      try {
        service.observe(CONNECTED_INPUT)
        await vi.advanceTimersByTimeAsync(0)
        expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledTimes(1)

        await vi.advanceTimersByTimeAsync(5_000)
        expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledTimes(2)

        await vi.advanceTimersByTimeAsync(29_999)
        expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledTimes(2)

        await vi.advanceTimersByTimeAsync(1)
        expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledTimes(3)
      } finally {
        service.dispose()
      }
    }
  )

  test('bounds immediate reapplication when the executor keeps reporting missing configuration', async () => {
    const service = createLocalExecutorCloudService()
    try {
      service.observe(CONNECTED_INPUT)
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.applyLocalExecutorCloudConnection).toHaveBeenCalledTimes(1)
      mocks.refreshLocalExecutorCloudConnectionStatus
        .mockResolvedValueOnce({ configured: false, connected: false })
        .mockResolvedValueOnce({ configured: false, connected: false })
        .mockResolvedValueOnce({ configured: false, connected: false })
        .mockResolvedValue({ configured: true, connected: true })

      await vi.advanceTimersByTimeAsync(30_000)
      expect(mocks.applyLocalExecutorCloudConnection).toHaveBeenCalledTimes(2)
      expect(mocks.refreshLocalExecutorCloudConnectionStatus).toHaveBeenCalledTimes(3)

      await vi.advanceTimersByTimeAsync(4_999)
      expect(mocks.applyLocalExecutorCloudConnection).toHaveBeenCalledTimes(2)

      await vi.advanceTimersByTimeAsync(1)
      expect(mocks.applyLocalExecutorCloudConnection).toHaveBeenCalledTimes(3)
    } finally {
      service.dispose()
    }
  })

  test('refreshes plugin authorization from its own deadline', async () => {
    mocks.applyLocalExecutorCloudConnection.mockResolvedValue({
      connected: true,
      pluginAuthorization: Promise.resolve({ ready: true, expiresIn: 60 }),
    })
    mocks.configurePluginNativeAuthorization.mockResolvedValue({ ready: true, expiresIn: null })
    const service = createLocalExecutorCloudService()
    try {
      service.observe(CONNECTED_INPUT)
      await vi.advanceTimersByTimeAsync(47_999)
      expect(mocks.configurePluginNativeAuthorization).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      expect(mocks.configurePluginNativeAuthorization).toHaveBeenCalledTimes(1)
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
        .mockRejectedValueOnce(new Error('still unavailable'))
        .mockResolvedValueOnce({ running: true, ready: true })

      expect(service.handleExecutorRestarted()).toBe(true)
      await vi.waitFor(() =>
        expect(mocks.applyLocalExecutorCloudConnection).toHaveBeenCalledTimes(2)
      )
      // The immediate status recheck retries once, then the short failure cadence retries again.
      await vi.waitFor(() => expect(mocks.reconfigureLocalExecutor).toHaveBeenCalledTimes(2))
      await vi.advanceTimersByTimeAsync(5_000)
      await vi.waitFor(() => expect(mocks.reconfigureLocalExecutor).toHaveBeenCalledTimes(3))
    } finally {
      service.dispose()
      warn.mockRestore()
      errorLog.mockRestore()
    }
  })
})
