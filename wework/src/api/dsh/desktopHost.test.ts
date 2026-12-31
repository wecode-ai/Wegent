import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

describe('desktop host events', () => {
  beforeEach(() => {
    vi.resetModules()
    window.sessionStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  test.each([
    { e2e: 'true', elapsedMs: 1_500, logged: true },
    { e2e: 'true', elapsedMs: 500, logged: false },
    { e2e: 'false', elapsedMs: 1_500, logged: false },
  ])('reports slow host metadata only in E2E: %j', async ({ e2e, elapsedMs, logged }) => {
    vi.stubEnv('MODE', 'production')
    vi.stubEnv('VITE_WEWORK_E2E', e2e)
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => {
        clock.mockReturnValue(elapsedMs)
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: { token: 'private-result' } }),
        }
      })
    )
    const { invokeDesktopHost } = await import('./desktopHost')
    await expect(invokeDesktopHost('secureStorage.get', { key: 'private-key' })).resolves.toEqual({
      token: 'private-result',
    })
    if (logged) {
      expect(debug).toHaveBeenCalledExactlyOnceWith(
        '[Wework] Electron host diagnostic ' +
          JSON.stringify({
            capability: 'secureStorage.get',
            phase: 'completed',
            elapsedMs,
            status: 200,
            ok: true,
          })
      )
    } else {
      expect(debug).not.toHaveBeenCalled()
    }
  })

  test('passive work uses the background budget without blocking host or browser cleanup', async () => {
    const { createTestWebLocks } = await import('@/test/web-locks')
    const { scheduleDshRequest } = await import('./backgroundRequests')
    const locks = createTestWebLocks()
    const held = Promise.withResolvers<void>()
    const occupied = vi.fn()
    const occupy = () =>
      scheduleDshRequest(
        'background',
        () => {
          occupied()
          return held.promise
        },
        undefined,
        locks
      )
    const active = [occupy(), occupy()]
    await vi.waitFor(() => expect(occupied).toHaveBeenCalledTimes(2))
    const previousLocks = navigator.locks
    Object.defineProperty(navigator, 'locks', { configurable: true, value: locks })
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ ok: true, result: 'ready' })
    )
    vi.stubGlobal('fetch', fetch)
    try {
      const { invokeDesktopHost } = await import('./desktopHost')
      const passive = [
        invokeDesktopHost('workspace.listOpeners'),
        invokeDesktopHost('maintenance.getSystemPressure'),
        invokeDesktopHost('browser.projectPage', { step: { action: 'inspect' } }),
      ]
      await expect(invokeDesktopHost('renderer.startupReady')).resolves.toBe('ready')
      expect(fetch).toHaveBeenCalledTimes(1)
      const releasePage = invokeDesktopHost('browser.projectPage', { close: true })
      const dispatchedBeforeRelease = fetch.mock.calls.length
      held.resolve()
      await Promise.all([...passive, ...active, releasePage])
      expect(dispatchedBeforeRelease).toBe(2)
      expect(fetch.mock.calls.slice(2).map(([, init]) => init?.priority)).toEqual([
        'low',
        'low',
        'low',
      ])
    } finally {
      held.resolve()
      Object.defineProperty(navigator, 'locks', { configurable: true, value: previousLocks })
    }
  })

  test('records pending metadata before a slow response and clears its timer on failure', async () => {
    vi.useFakeTimers()
    vi.stubEnv('VITE_WEWORK_E2E', 'true')
    let rejectRequest!: (error: Error) => void
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise((_, reject) => (rejectRequest = reject)))
    )
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const { invokeDesktopHost } = await import('./desktopHost')
    const pending = invokeDesktopHost('secureStorage.get', { key: 'private-key' })
    const failed = expect(pending).rejects.toMatchObject({
      name: 'DesktopHostTransportError',
      message: 'transport closed',
    })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(debug).toHaveBeenCalledExactlyOnceWith(
      '[Wework] Electron host diagnostic ' +
        JSON.stringify({ capability: 'secureStorage.get', phase: 'pending', elapsedMs: 1_000 })
    )
    rejectRequest(new Error('transport closed'))
    await failed
    expect(vi.getTimerCount()).toBe(0)
  })

  test('only logs deadline failures for expired requests and keeps cancellation separate', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.useFakeTimers()
    vi.stubEnv('VITE_WEWORK_E2E', 'true')
    vi.spyOn(console, 'debug').mockImplementation(() => {})
    vi.stubGlobal(
      'fetch',
      vi.fn((_url, init: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'))
          })
        })
      })
    )
    const { invokeDesktopHost } = await import('./desktopHost')
    const request = expect(
      invokeDesktopHost('attachment.append', { uploadId: 'upload-1', offset: 0 })
    ).rejects.toMatchObject({ name: 'DesktopHostTransportError' })

    await vi.advanceTimersByTimeAsync(15_000)
    await request
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"stage":"deadline_exceeded"'))
    warn.mockClear()
    const controller = new AbortController()
    const cancelled = expect(
      invokeDesktopHost('browser.projectPage', { close: true }, controller.signal)
    ).rejects.toMatchObject({ name: 'DesktopHostTransportError' })
    controller.abort()
    await cancelled
    expect(warn).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  test('keeps the connection open for a supported host preparation', async () => {
    vi.useFakeTimers()
    const response = Promise.withResolvers<Response>()
    const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(response.promise)
    vi.stubGlobal('fetch', fetch)
    const { invokeDesktopHost } = await import('./desktopHost')
    const request = invokeDesktopHost('smartApps.verify')

    await vi.advanceTimersByTimeAsync(180_000)
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
    response.resolve(Response.json({ ok: true, result: 'ready' }))

    await expect(request).resolves.toBe('ready')
    expect(vi.getTimerCount()).toBe(0)
  })

  test.each(['true', 'false'])(
    'records attachment chunk timing without its payload only in E2E: %s',
    async e2e => {
      vi.stubEnv('MODE', 'production')
      vi.stubEnv('VITE_WEWORK_E2E', e2e)
      vi.spyOn(performance, 'now').mockReturnValue(0)
      const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: 768 * 1024 }),
        })
      )
      const { invokeDesktopHost } = await import('./desktopHost')
      await invokeDesktopHost('attachment.append', {
        uploadId: 'private-upload-id',
        offset: 384 * 1024,
        chunkBase64: 'private-file-content',
      })
      if (e2e === 'true') {
        expect(debug).toHaveBeenCalledExactlyOnceWith(
          '[Wework] Electron host diagnostic ' +
            JSON.stringify({
              capability: 'attachment.append',
              phase: 'completed',
              elapsedMs: 0,
              status: 200,
              ok: true,
              offset: 384 * 1024,
            })
        )
      } else expect(debug).not.toHaveBeenCalled()
    }
  )

  test('E2E can delay only delivery of a completed real host response', async () => {
    vi.stubEnv('VITE_WEWORK_E2E', 'true')
    const gates = await import('@/e2e/runtime-transport-gates')
    gates.armRuntimeTransportGate({
      id: 'handoff',
      kind: 'response',
      name: 'smartApps.start',
      where: [{ path: 'params.installationId', equals: 'app-1' }],
    })
    const result = { state: 'running' }
    const response = {
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ ok: true, result }),
    }
    const fetchMock = vi.fn().mockResolvedValue(response)
    vi.stubGlobal('fetch', fetchMock)
    const { invokeDesktopHost } = await import('./desktopHost')
    let delivered = false
    const pending = invokeDesktopHost('smartApps.start', {
      installationId: 'app-1',
      additionalProxyTokens: ['test-token'],
    }).then(value => {
      delivered = true
      return value
    })
    try {
      await vi.waitFor(() => expect(gates.readRuntimeTransportGate('handoff')).not.toBeNull())
      expect(fetchMock).toHaveBeenCalledOnce()
      expect(response.json).toHaveBeenCalledOnce()
      expect(delivered).toBe(false)
      gates.releaseRuntimeTransportGate('handoff')
      expect(await pending).toBe(result)
    } finally {
      gates.resetRuntimeTransportGates()
      await pending
    }
  })

  test('recovers a lost Smart app launch response only for the original attempt', async () => {
    vi.stubEnv('VITE_WEWORK_E2E', 'true')
    const gates = await import('@/e2e/runtime-transport-gates')
    const { harnessAppsApi, UnconfirmedSmartAppStart } = await import('@/api/local/harnessApps')
    const running = { id: 'canvas', state: 'running', webUrl: 'https://example.test/' }
    let startId: string | undefined
    let confirmed = true
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(async (_, init) => {
        const { capability, params } = JSON.parse(String(init?.body))
        if (capability === 'smartApps.start') {
          startId = params.startupId
          return Response.json({ ok: true, result: running })
        }
        if (
          capability === 'smartApps.startResult' &&
          startId &&
          params.startupId === startId &&
          params.installationId === running.id &&
          confirmed
        )
          return Response.json({ ok: true, result: running })
        throw new Error('Unknown launch')
      })
    )
    try {
      for (confirmed of [true, false]) {
        gates.armRuntimeTransportGate({
          id: 'lost-start',
          kind: 'response',
          name: 'smartApps.start',
          drop: true,
        })
        const attempt = harnessAppsApi.start({ installationId: running.id })
        if (confirmed) await expect(attempt).resolves.toEqual(running)
        else await expect(attempt).rejects.toBeInstanceOf(UnconfirmedSmartAppStart)
        expect(gates.readRuntimeTransportGate('lost-start')).toMatchObject({ dropped: true })
        gates.resetRuntimeTransportGates()
      }
    } finally {
      gates.resetRuntimeTransportGates()
    }
  })

  test('reconciles a timed-out Smart app start before releasing its routes', async () => {
    const { harnessAppsApi, hostOwnsStartRoutes } = await import('@/api/local/harnessApps')
    const running = { id: 'canvas', state: 'running', webUrl: 'https://example.test/' }
    const fail = (code: string, status: number) =>
      Response.json({ ok: false, error: { code, message: code } }, { status })
    const request = vi.fn<typeof globalThis.fetch>()
    vi.stubGlobal('fetch', request)
    const start = () => harnessAppsApi.start({ installationId: running.id })

    request.mockResolvedValueOnce(fail('body_timeout', 408))
    await expect(start().catch(hostOwnsStartRoutes)).resolves.toBe(false)
    request.mockResolvedValueOnce(fail('smart_app_start_failed', 500))
    await expect(start().catch(hostOwnsStartRoutes)).resolves.toBe(true)
    expect(request).toHaveBeenCalledTimes(2)

    request
      .mockClear()
      .mockResolvedValueOnce(fail('host_timeout', 504))
      .mockResolvedValueOnce(Response.json({ ok: true, result: running }))
    await expect(start()).resolves.toEqual(running)
    const [sent, lookup] = request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
    expect(sent.capability).toBe('smartApps.start')
    expect(sent.params.startupId).toBeTruthy()
    expect(lookup).toEqual({
      capability: 'smartApps.startResult',
      params: { installationId: running.id, startupId: sent.params.startupId },
    })

    request
      .mockResolvedValueOnce(fail('host_timeout', 504))
      .mockResolvedValueOnce(Response.json({ ok: true, result: null }))
    await expect(start().catch(hostOwnsStartRoutes)).resolves.toBe(false)
    request
      .mockResolvedValueOnce(fail('host_timeout', 504))
      .mockResolvedValueOnce(fail('host_timeout', 504))
    await expect(start().catch(hostOwnsStartRoutes)).resolves.toBe(true)
    expect(request).toHaveBeenCalledTimes(6)
  })

  test('E2E can drop a completed real host response as a transport failure', async () => {
    vi.stubEnv('VITE_WEWORK_E2E', 'true')
    const gates = await import('@/e2e/runtime-transport-gates')
    gates.armRuntimeTransportGate({
      id: 'finish-drop',
      kind: 'response',
      name: 'attachment.finish',
      drop: true,
    })
    const json = vi.fn().mockResolvedValue({ ok: true, result: '/draft/recovered.bin' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json }))
    const { invokeDesktopHost } = await import('./desktopHost')
    try {
      await expect(
        invokeDesktopHost('attachment.finish', { uploadId: 'upload-1' })
      ).rejects.toMatchObject({ name: 'DesktopHostTransportError' })
      expect(json).toHaveBeenCalledOnce()
      expect(gates.readRuntimeTransportGate('finish-drop')).toMatchObject({
        deliveries: 0,
        dropped: true,
      })
    } finally {
      gates.resetRuntimeTransportGates()
    }
  })

  test('shares one socket, replays events and resumes after disconnect without polling', async () => {
    vi.useFakeTimers()
    const sockets: FakeSocket[] = []
    vi.stubGlobal(
      'WebSocket',
      class extends FakeSocket {
        constructor(url: URL) {
          super(url)
          sockets.push(this)
        }
      }
    )
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { subscribeDesktopHostEvents } = await import('./desktopHost')
    const first = vi.fn(),
      second = vi.fn()
    const unsubscribeFirst = subscribeDesktopHostEvents(first)
    const unsubscribeSecond = subscribeDesktopHostEvents(second)
    expect(sockets).toHaveLength(1)
    expect(sockets[0].url.searchParams.get('after')).toBe('0')
    sockets[0].deliver({
      events: [{ sequence: 1, type: 'tray.action', payload: { type: 'open-settings' } }],
      latestSequence: 1,
      historyLost: false,
    })
    expect(first).toHaveBeenCalledOnce()
    expect(second).toHaveBeenCalledOnce()
    expect(window.sessionStorage.getItem('wework.desktopHostEventCursor')).toBe('1')
    const replayed = vi.fn()
    const unsubscribeReplayed = subscribeDesktopHostEvents(replayed, {
      replay: event => event.type === 'tray.action',
    })
    expect(replayed).toHaveBeenCalledWith({
      sequence: 1,
      type: 'tray.action',
      payload: { type: 'open-settings' },
    })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(sockets).toHaveLength(1)
    sockets[0].onclose?.()
    await vi.advanceTimersByTimeAsync(500)
    expect(sockets).toHaveLength(2)
    expect(sockets[1].url.searchParams.get('after')).toBe('1')
    unsubscribeFirst()
    unsubscribeSecond()
    unsubscribeReplayed()
    expect(sockets[1].closed).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(sockets).toHaveLength(2)
  })

  test('a fresh isolated guest primes a side-effect-free baseline before connecting and never replays history', async () => {
    vi.useFakeTimers()
    const runtimeConfig = window.__WEWORK_RUNTIME_CONFIG__
    window.__WEWORK_RUNTIME_CONFIG__ = {
      ...runtimeConfig,
      desktopHost: 'electron',
      desktopWindowLabel: 'isolated-surface',
    }
    const sockets: FakeSocket[] = []
    vi.stubGlobal(
      'WebSocket',
      class extends FakeSocket {
        constructor(url: URL) {
          super(url)
          sockets.push(this)
        }
      }
    )
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        ok: true,
        result: { events: [], latestSequence: 41, historyLost: false },
      })
    )
    vi.stubGlobal('fetch', fetchMock)
    try {
      const { subscribeDesktopHostEvents, readDesktopHostEventCursor } =
        await import('./desktopHost')
      const handler = vi.fn()
      const unsubscribe = subscribeDesktopHostEvents(handler)
      await vi.waitFor(() => expect(sockets).toHaveLength(1))
      expect(fetchMock).toHaveBeenCalledOnce()
      expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
        capability: 'desktop.events',
        params: { baseline: true },
      })
      expect(sockets[0].url.searchParams.get('after')).toBe('41')
      expect(handler).not.toHaveBeenCalled()
      expect(readDesktopHostEventCursor()).toBe(41)
      // No event batch has arrived yet: a disconnect reconnects with the same
      // cached baseline without issuing another read.
      sockets[0].onclose?.()
      await vi.advanceTimersByTimeAsync(500)
      expect(sockets).toHaveLength(2)
      expect(sockets[1].url.searchParams.get('after')).toBe('41')
      expect(fetchMock).toHaveBeenCalledOnce()
      unsubscribe()
    } finally {
      window.__WEWORK_RUNTIME_CONFIG__ = runtimeConfig
    }
  })

  test('notifies baseline listeners when another caller fixes the baseline after an initial failure, once only', async () => {
    vi.useFakeTimers()
    const runtimeConfig = window.__WEWORK_RUNTIME_CONFIG__
    window.__WEWORK_RUNTIME_CONFIG__ = {
      ...runtimeConfig,
      desktopHost: 'electron',
      desktopWindowLabel: 'isolated-surface',
    }
    const sockets: FakeSocket[] = []
    vi.stubGlobal(
      'WebSocket',
      class extends FakeSocket {
        constructor(url: URL) {
          super(url)
          sockets.push(this)
        }
      }
    )
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('first baseline unavailable'))
      .mockResolvedValue(
        Response.json({ ok: true, result: { events: [], latestSequence: 55, historyLost: false } })
      )
    vi.stubGlobal('fetch', fetchMock)
    try {
      const {
        subscribeDesktopHostEvents,
        waitForDesktopHostEventBaseline,
        onDesktopHostEventBaselineReady,
      } = await import('./desktopHost')
      const ready = vi.fn()
      const off = onDesktopHostEventBaselineReady(ready)
      const unsubscribe = subscribeDesktopHostEvents(vi.fn())
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(ready).not.toHaveBeenCalled()

      // Another caller resolves the shared baseline before the socket retry timer fires.
      await expect(waitForDesktopHostEventBaseline()).resolves.toBe(55)
      expect(ready).toHaveBeenCalledTimes(1)
      await waitForDesktopHostEventBaseline()
      expect(ready).toHaveBeenCalledTimes(1)

      // The scheduled socket retry now sees the cached cursor and opens without re-notifying.
      await vi.advanceTimersByTimeAsync(500)
      expect(sockets).toHaveLength(1)
      expect(sockets[0].url.searchParams.get('after')).toBe('55')
      expect(ready).toHaveBeenCalledTimes(1)
      expect(fetchMock).toHaveBeenCalledTimes(2)

      off()
      unsubscribe()
    } finally {
      window.__WEWORK_RUNTIME_CONFIG__ = runtimeConfig
    }
  })

  test('an isolated guest with a stored cursor resumes from it without a baseline read', async () => {
    vi.useFakeTimers()
    const runtimeConfig = window.__WEWORK_RUNTIME_CONFIG__
    window.__WEWORK_RUNTIME_CONFIG__ = {
      ...runtimeConfig,
      desktopHost: 'electron',
      desktopWindowLabel: 'isolated-surface',
    }
    window.sessionStorage.setItem('wework.desktopHostEventCursor', '12')
    const sockets: FakeSocket[] = []
    vi.stubGlobal(
      'WebSocket',
      class extends FakeSocket {
        constructor(url: URL) {
          super(url)
          sockets.push(this)
        }
      }
    )
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    try {
      const { subscribeDesktopHostEvents } = await import('./desktopHost')
      const unsubscribe = subscribeDesktopHostEvents(vi.fn())
      expect(sockets).toHaveLength(1)
      expect(sockets[0].url.searchParams.get('after')).toBe('12')
      expect(fetchMock).not.toHaveBeenCalled()
      unsubscribe()
    } finally {
      window.__WEWORK_RUNTIME_CONFIG__ = runtimeConfig
    }
  })

  test('keeps only the latest browser page state for each browser in a batch', async () => {
    const sockets: FakeSocket[] = []
    vi.stubGlobal(
      'WebSocket',
      class extends FakeSocket {
        constructor(url: URL) {
          super(url)
          sockets.push(this)
        }
      }
    )
    const { subscribeDesktopHostEvents } = await import('./desktopHost')
    const handler = vi.fn()
    const unsubscribe = subscribeDesktopHostEvents(handler)
    sockets[0].deliver({
      events: [
        {
          sequence: 1,
          type: 'browser.event',
          payload: {
            type: 'page-state',
            payload: { label: 'workspace-browser', url: 'https://stale.example' },
          },
        },
        { sequence: 2, type: 'tray.action', payload: { type: 'open-settings' } },
        {
          sequence: 3,
          type: 'browser.event',
          payload: {
            type: 'page-state',
            payload: { label: 'workspace-browser', url: 'https://current.example' },
          },
        },
      ],
      latestSequence: 3,
      historyLost: false,
    })
    expect(handler.mock.calls.map(([event]) => event.sequence)).toEqual([2, 3])
    expect(window.sessionStorage.getItem('wework.desktopHostEventCursor')).toBe('3')
    unsubscribe()
  })
})

class FakeSocket {
  onmessage?: (message: { data: string }) => void
  onclose?: () => void
  onerror?: () => void
  closed = false
  constructor(readonly url: URL) {}
  deliver(batch: unknown) {
    this.onmessage?.({ data: JSON.stringify(batch) })
  }
  close() {
    this.closed = true
    this.onclose?.()
  }
}
