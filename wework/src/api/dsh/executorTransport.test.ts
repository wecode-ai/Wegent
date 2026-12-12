import {
  describeDshExecutor,
  DshExecutorTransportError,
  reconnectDshExecutorEvents,
  requestDshExecutor,
  subscribeDshExecutorEvents,
} from './executorTransport'
import { logModelLoading } from '@/lib/model-loading-diagnostics'
import {
  armRuntimeTransportGate,
  readRuntimeTransportGate,
  resetRuntimeTransportGates,
} from '@/e2e/runtime-transport-gates'

vi.mock('@/lib/model-loading-diagnostics', () => ({ logModelLoading: vi.fn() }))

describe('DSH executor transport', () => {
  afterEach(() => {
    vi.stubEnv('VITE_WEWORK_E2E', 'true')
    resetRuntimeTransportGates()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  test('describes the managed executor', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              protocolVersion: 1,
              transport: 'managed',
              executor: {
                protocol_version: 1,
                device_id: 'device-1',
                runtime_instance_id: 'runtime-1',
                capabilities: ['runtime.tasks'],
                renderer_methods: ['runtime.*'],
                transports: ['local-endpoint-ndjson'],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
      )
    )

    await expect(describeDshExecutor()).resolves.toMatchObject({
      device_id: 'device-1',
      runtime_instance_id: 'runtime-1',
      capabilities: ['runtime.tasks'],
    })
  })

  test.each([undefined, null, '', '  ', 1])(
    'rejects a managed executor with invalid Runtime identity %s',
    async runtimeInstanceId => {
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                protocolVersion: 1,
                executor: {
                  protocol_version: 1,
                  device_id: 'device-1',
                  runtime_instance_id: runtimeInstanceId,
                },
              })
            )
        )
      )
      await expect(describeDshExecutor()).rejects.toMatchObject({
        code: 'protocol_mismatch',
        message: 'DSH executor returned a missing or invalid Runtime identity',
      })
    }
  )

  test('sends RPC through the same-origin runtime route', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, result: { items: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(requestDshExecutor('runtime.tasks.list', { archived: false })).resolves.toEqual({
      items: [],
    })
    expect(fetchMock).toHaveBeenCalledWith(
      '/wework/executor/v1/rpc',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'x-request-id': expect.stringMatching(/^wework-local-/),
        }),
        body: expect.stringContaining('"method":"runtime.tasks.list"'),
      })
    )
    const request = JSON.parse(fetchMock.mock.calls[0][1]?.body as string)
    expect(request).toMatchObject({
      id: expect.stringMatching(/^wework-local-/),
      method: 'runtime.tasks.list',
      params: { archived: false },
    })
    expect(request.id).toBe(
      (fetchMock.mock.calls[0][1]?.headers as Record<string, string>)['x-request-id']
    )
    expect(logModelLoading).toHaveBeenCalledWith(
      request.id,
      'rpc.runtime.tasks.list.fetch_started',
      expect.objectContaining({ elapsedMs: expect.any(Number) })
    )
    expect(logModelLoading).toHaveBeenCalledWith(
      request.id,
      'rpc.runtime.tasks.list.body_parsed',
      expect.objectContaining({ ok: true })
    )
  })

  test('E2E observes real request parameters before response headers arrive', async () => {
    vi.stubEnv('VITE_WEWORK_E2E', 'true')
    armRuntimeTransportGate({
      id: 'read-request',
      kind: 'request',
      name: 'runtime.tasks.transcript',
      hold: false,
    })
    let release!: (response: Response) => void
    const headers = new Promise<Response>(resolve => {
      release = resolve
    })
    const fetchMock = vi.fn<typeof fetch>(() => headers)
    vi.stubGlobal('fetch', fetchMock)
    const request = requestDshExecutor('runtime.tasks.transcript', {
      taskId: 'real-task',
      limit: 5,
    })
    expect(readRuntimeTransportGate('read-request')?.value).toEqual({
      params: { taskId: 'real-task', limit: 5 },
    })
    expect(readRuntimeTransportGate('read-request')?.deliveries).toBe(1)
    await Promise.resolve()
    expect(fetchMock).toHaveBeenCalledOnce()
    release(new Response(JSON.stringify({ ok: true, result: { turns: [] } })))
    await expect(request).resolves.toEqual({ turns: [] })
  })

  test('production RPCs never record request parameters in E2E gates', async () => {
    vi.stubEnv('VITE_WEWORK_E2E', 'true')
    armRuntimeTransportGate({
      id: 'production-read',
      kind: 'request',
      name: 'runtime.tasks.transcript',
      hold: false,
    })
    vi.stubEnv('MODE', 'production')
    vi.stubEnv('VITE_WEWORK_E2E', 'false')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true, result: {} })))
    )
    await requestDshExecutor('runtime.tasks.transcript', { taskId: 'private-task' })
    vi.stubEnv('VITE_WEWORK_E2E', 'true')
    expect(readRuntimeTransportGate('production-read')).toBeNull()
  })

  test('prioritizes interactive transcript reads and their configuration above catalogs', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ ok: true, result: true })
    )
    vi.stubGlobal('fetch', fetch)
    const { requestDshExecutor } = await import('./executorTransport')

    await requestDshExecutor('runtime.codex.runtime_config.update')
    await requestDshExecutor('runtime.tasks.transcript')
    await requestDshExecutor('runtime.codex.models.list')
    await requestDshExecutor('runtime.runner.catalog')
    expect(fetch.mock.calls.map(([, init]) => init?.priority)).toEqual([
      'high',
      'high',
      'low',
      'low',
    ])
  })

  test('loads the initial sidebar inventory while background requests hold both lanes', async () => {
    let release!: () => void
    const hold = new Promise<void>(resolve => (release = resolve))
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const request = JSON.parse(init?.body as string)
      if (['runtime.codex.models.list', 'runtime.runner.catalog'].includes(request.method)) {
        await hold
      }
      return Response.json({ ok: true, result: true })
    })
    vi.stubGlobal('fetch', fetch)

    const pending = [
      requestDshExecutor('runtime.codex.models.list'),
      requestDshExecutor('runtime.runner.catalog'),
    ]
    try {
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
      const refresh = requestDshExecutor('runtime.tasks.list')
      const interactions = requestDshExecutor('runtime.tasks.list', {
        preferCached: true,
        pendingOnly: true,
      })
      const initialInventory = requestDshExecutor('runtime.tasks.list', { preferCached: true })
      pending.push(refresh, interactions, initialInventory)

      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))
      expect(fetch.mock.calls[2]?.[1]?.priority).toBe('high')
      const bootstrap = JSON.parse(fetch.mock.calls[2]?.[1]?.body as string)
      expect(bootstrap.method).toBe('runtime.tasks.list')
      expect(bootstrap.params).toEqual({ preferCached: true })
      await expect(initialInventory).resolves.toBe(true)
      const interactiveList = requestDshExecutor(
        'runtime.tasks.list',
        {},
        { priority: 'foreground' }
      )
      pending.push(interactiveList)
      await expect(interactiveList).resolves.toBe(true)
      expect(fetch.mock.calls[3]?.[1]?.priority).toBe('auto')
    } finally {
      release()
      await Promise.allSettled(pending)
    }
    expect(fetch.mock.calls.map(([, init]) => init?.priority)).toEqual([
      'low',
      'low',
      'high',
      'auto',
      'low',
      'low',
    ])
  })

  test('preserves structured executor errors', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: false,
              error: {
                code: 'runtime_unavailable',
                message: 'Runtime is unavailable',
                retryable: true,
              },
            }),
            { status: 503, headers: { 'content-type': 'application/json' } }
          )
      )
    )

    await expect(requestDshExecutor('runtime.tasks.list')).rejects.toMatchObject<
      Partial<DshExecutorTransportError>
    >({
      code: 'runtime_unavailable',
      retryable: true,
    })
    expect(warning).toHaveBeenCalledWith(
      '[Wework] Executor RPC request failed',
      expect.objectContaining({
        request_id: expect.stringMatching(/^wework-local-/),
        method: 'runtime.tasks.list',
        status: 503,
        code: 'runtime_unavailable',
        retryable: true,
      })
    )
    warning.mockRestore()
  })

  test('forwards read cancellation without serializing the signal into request parameters', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ ok: true, result: {} }))
    )
    vi.stubGlobal('fetch', fetchMock)
    await requestDshExecutor(
      'runtime.tasks.transcript',
      { taskId: 'task' },
      { signal: controller.signal }
    )
    const readSignal = fetchMock.mock.calls[0][1]?.signal
    expect(readSignal).toBeInstanceOf(AbortSignal)
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string).params).toEqual({
      taskId: 'task',
    })
    controller.abort()
    expect(readSignal?.aborted).toBe(true)
    for (const method of [
      'runtime.tasks.send',
      'runtime.tasks.search',
      'runtime.tasks.transcript.search',
    ]) {
      await requestDshExecutor(method, { taskId: 'task' }, { signal: controller.signal })
      expect(fetchMock.mock.lastCall?.[1]?.signal?.aborted).toBe(false)
    }
  })

  test.each(['response_headers', 'response_body'])(
    'aborts and releases the slot at %s',
    async phase => {
      const deadline = new AbortController()
      const originalTimeout = AbortSignal.timeout.bind(AbortSignal)
      const timeout = vi
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation(ms => (ms === 125_000 ? deadline.signal : originalTimeout(ms)))
      const dispatched = Promise.withResolvers<void>()
      const diagnostic = vi.spyOn(console, 'info').mockImplementation(() => undefined)
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_input, init) => {
          const stall = () => {
            dispatched.resolve()
            return new Promise((_resolve, reject) => {
              init.signal.addEventListener('abort', () => reject(init.signal.reason), {
                once: true,
              })
            })
          }
          return phase === 'response_headers' ? stall() : { status: 200, json: stall }
        })
      )
      try {
        const request = requestDshExecutor('runtime.tasks.list')
        const rejected = expect(request).rejects.toMatchObject({ code: 'transport_timeout' })
        await dispatched.promise
        deadline.abort()
        await rejected
        expect(warning.mock.calls.some(([line]) => line.includes(`"phase":"${phase}"`))).toBe(true)
        await vi.waitFor(() =>
          expect(
            diagnostic.mock.calls.some(([line]) => line.includes('"stage":"background_released"'))
          ).toBe(true)
        )
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response('{"ok":true,"result":[]}'))
        )
        await expect(requestDshExecutor('runtime.tasks.list')).resolves.toEqual([])
      } finally {
        timeout.mockRestore()
        diagnostic.mockRestore()
        warning.mockRestore()
      }
    }
  )

  test('records fetch failure correlation without logging tool arguments', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = new TypeError('Failed to fetch')
    const fetchMock = vi.fn().mockRejectedValue(error)
    vi.stubGlobal('fetch', fetchMock)
    try {
      await expect(
        requestDshExecutor('runtime.mcp_apps.request', {
          privateArgument: 'private-value',
        })
      ).rejects.toMatchObject({
        name: 'DshExecutorTransportError',
        code: 'runtime_unavailable',
        retryable: true,
        cause: error,
      })
      const diagnostic = warning.mock.calls.find(([message]) =>
        String(message).startsWith('[Wework] Executor transport diagnostic ')
      )
      const request = JSON.parse(fetchMock.mock.calls[0][1].body)
      expect(
        JSON.parse(String(diagnostic?.[0]).replace('[Wework] Executor transport diagnostic ', ''))
      ).toMatchObject({
        requestId: request.id,
        method: 'runtime.mcp_apps.request',
        stage: 'fetch_failed',
        errorType: 'TypeError',
      })
      expect(JSON.stringify(warning.mock.calls)).not.toContain('private-value')
    } finally {
      warning.mockRestore()
    }
  })

  test('preserves explicit fetch cancellation', async () => {
    const error = new DOMException('Request cancelled', 'AbortError')
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(error))
    await expect(requestDshExecutor('runtime.tasks.list')).rejects.toBe(error)
  })

  test('does not classify serialization errors as connection failures', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const params: Record<string, unknown> = {}
    params.circular = params
    await expect(requestDshExecutor('runtime.tasks.list', params)).rejects.toBeInstanceOf(TypeError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('classifies a disconnected response body as retryable', async () => {
    const error = new TypeError('Network connection lost')
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        status: 200,
        ok: true,
        json: vi.fn().mockRejectedValue(error),
      })
    )
    await expect(requestDshExecutor('runtime.tasks.list')).rejects.toMatchObject({
      name: 'DshExecutorTransportError',
      retryable: true,
      cause: error,
    })
  })

  test.each([null, [], 42, 'invalid'])(
    'rejects invalid response envelope %j without retrying',
    async body => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body))))
      await expect(requestDshExecutor('runtime.tasks.list')).rejects.toMatchObject({
        name: 'DshExecutorTransportError',
        code: 'protocol_mismatch',
        retryable: false,
      })
    }
  )

  test('logs correlated metadata when an executor response is not valid json', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not-json', { status: 502 }))
    )

    await expect(requestDshExecutor('runtime.tasks.list')).rejects.toBeInstanceOf(SyntaxError)
    expect(warning).toHaveBeenCalledWith(
      '[Wework] Executor RPC response parsing failed',
      expect.objectContaining({
        request_id: expect.stringMatching(/^wework-local-/),
        method: 'runtime.tasks.list',
        status: 502,
        error_type: 'SyntaxError',
      })
    )
    warning.mockRestore()
  })

  test('delivers a burst in order before flushing renderer microtasks', async () => {
    let onMessage: ((event: MessageEvent<string>) => void) | null = null
    vi.stubGlobal(
      'EventSource',
      class {
        set onmessage(handler: ((event: MessageEvent<string>) => void) | null) {
          onMessage = handler
        }

        set onerror(_handler: (() => void) | null) {}

        close() {}
      }
    )
    const requestAnimationFrame = vi.fn()
    vi.stubGlobal('requestAnimationFrame', requestAnimationFrame)
    const time = vi.spyOn(performance, 'now').mockReturnValue(0)
    const observed: string[] = []
    const listener = vi.fn((event: { sequence: number }) => {
      observed.push(String(event.sequence))
      queueMicrotask(() => observed.push(`flushed:${event.sequence}`))
    })

    const unsubscribe = subscribeDshExecutorEvents(listener)
    emitExecutorEvent(onMessage, eventEnvelope(1, 'response.output_text.delta', 'first', 0))
    emitExecutorEvent(onMessage, eventEnvelope(2, 'response.output_text.delta', 'second', 5))

    const lateListener = vi.fn()
    const unsubscribeLate = subscribeDshExecutorEvents(lateListener)
    await vi.waitFor(() => expect(observed).toHaveLength(4))
    expect(observed).toEqual(['1', '2', 'flushed:1', 'flushed:2'])
    expect(lateListener).not.toHaveBeenCalled()
    expect(listener).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        sequence: 1,
        event: 'response.output_text.delta',
        payload: expect.objectContaining({
          data: expect.objectContaining({ delta: 'first', offset: 0 }),
        }),
      })
    )
    expect(listener).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        sequence: 2,
        payload: expect.objectContaining({
          data: expect.objectContaining({ delta: 'second', offset: 5 }),
        }),
      })
    )
    expect(requestAnimationFrame).not.toHaveBeenCalled()

    unsubscribeLate()
    unsubscribe()
    time.mockRestore()
  })

  test('drains a batch across slices and keeps each frame’s subscription boundary', async () => {
    const sources: FakeEventSource[] = []
    vi.stubGlobal(
      'EventSource',
      class extends FakeEventSource {
        constructor(url: string) {
          super(url)
          sources.push(this)
        }
      }
    )
    let elapsed = 0
    const time = vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
    const received: number[] = []
    let firstSlice: number[] = []
    const unsubscribe = subscribeDshExecutorEvents(event => {
      received.push(event.sequence)
      elapsed++
      if (event.sequence === 1) queueMicrotask(() => (firstSlice = [...received]))
    })
    const lateListener = vi.fn()
    let unsubscribeLate: (() => void) | undefined
    try {
      sources[0].onmessage?.({
        data: JSON.stringify(
          Array.from({ length: 300 }, (_, index) =>
            eventEnvelope(index + 1, 'response.output_text.delta')
          )
        ),
      } as MessageEvent<string>)
      unsubscribeLate = subscribeDshExecutorEvents(lateListener)
      emitExecutorEvent(sources[0].onmessage, eventEnvelope(301, 'response.completed'))

      await vi.waitFor(() => expect(received).toHaveLength(301))
      expect(received).toEqual(Array.from({ length: 301 }, (_, index) => index + 1))
      expect(firstSlice).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
      expect(lateListener).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sequence: 301 })
      )
    } finally {
      unsubscribeLate?.()
      unsubscribe()
      time.mockRestore()
    }
  })

  test('shares one stream across subscribers and closes it after the last unsubscribe', async () => {
    const sources: FakeEventSource[] = []
    vi.stubGlobal(
      'EventSource',
      class extends FakeEventSource {
        constructor(url: string) {
          super(url)
          sources.push(this)
        }
      }
    )
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const failingListener = vi.fn(() => {
      throw new Error('reducer failed')
    })
    const listener = vi.fn()
    const unsubscribeFailing = subscribeDshExecutorEvents(failingListener)
    const unsubscribeFirst = subscribeDshExecutorEvents(listener)
    const unsubscribeSecond = subscribeDshExecutorEvents(listener)
    const otherListeners = Array.from({ length: 5 }, () => vi.fn())
    const unsubscribeOthers = otherListeners.map(subscribeDshExecutorEvents)

    expect(sources).toHaveLength(1)
    sources[0].onopen?.()
    emitExecutorEvent(sources[0].onmessage, eventEnvelope(1, 'response.created'))
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2))
    expect(failingListener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledTimes(2)
    otherListeners.forEach(other => expect(other).toHaveBeenCalledTimes(1))

    unsubscribeFailing()
    unsubscribeFirst()
    unsubscribeOthers.forEach(unsubscribe => unsubscribe())
    expect(sources[0].closed).toBe(false)
    reconnectDshExecutorEvents()
    expect(sources).toHaveLength(2)
    expect(sources[0].closed).toBe(true)
    expect(sources[1].url).toBe('/wework/executor/v1/events?after=1&replay=1&batch=1')
    emitExecutorEvent(sources[1].onmessage, eventEnvelope(1, 'response.created'))
    expect(listener).toHaveBeenCalledTimes(2)
    emitExecutorEvent(sources[1].onmessage, eventEnvelope(2, 'response.completed'))
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(3))

    unsubscribeSecond()
    expect(sources[1].closed).toBe(true)
    const unsubscribeFresh = subscribeDshExecutorEvents(listener)
    expect(sources[2].url).toBe('/wework/executor/v1/events?after=0&replay=0&batch=1')
    unsubscribeSecond()
    expect(sources[2].closed).toBe(false)
    unsubscribeFresh()
    expect(sources[2].closed).toBe(true)
    consoleError.mockRestore()
  })

  test('cancels a shared reconnect when all subscribers unsubscribe', () => {
    vi.useFakeTimers()
    const sources: FakeEventSource[] = []
    vi.stubGlobal(
      'EventSource',
      class extends FakeEventSource {
        constructor(url: string) {
          super(url)
          sources.push(this)
        }
      }
    )
    const unsubscribe = subscribeDshExecutorEvents(vi.fn())
    sources[0].onerror?.()
    unsubscribe()
    vi.runAllTimers()
    expect(sources).toHaveLength(1)
    expect(sources[0].closed).toBe(true)
    vi.useRealTimers()
  })

  test('replaces a stale executor event stream after system resume', async () => {
    const sources: FakeEventSource[] = []
    vi.stubGlobal(
      'EventSource',
      class extends FakeEventSource {
        constructor(url: string) {
          super(url)
          sources.push(this)
        }
      }
    )
    const listener = vi.fn()
    const unsubscribe = subscribeDshExecutorEvents(listener)

    expect(sources).toHaveLength(1)
    expect(sources[0].url).toBe('/wework/executor/v1/events?after=0&replay=0&batch=1')
    sources[0].onopen?.()
    sources[0].onmessage?.({
      data: JSON.stringify({
        protocolVersion: 1,
        sequence: 6,
        emittedAt: '2026-08-25T00:00:00.000Z',
        event: 'executor.stream.cursor',
        payload: {},
      }),
    } as MessageEvent)
    sources[0].onmessage?.({
      data: JSON.stringify({
        protocolVersion: 1,
        sequence: 7,
        emittedAt: '2026-08-25T00:00:00.000Z',
        event: 'response.created',
        payload: { taskId: 'task-1' },
      }),
    } as MessageEvent)

    reconnectDshExecutorEvents()

    expect(sources).toHaveLength(2)
    expect(sources[0].closed).toBe(true)
    expect(sources[1].url).toBe('/wework/executor/v1/events?after=7&replay=1&batch=1')

    sources[0].onmessage?.({
      data: JSON.stringify({
        protocolVersion: 1,
        sequence: 8,
        emittedAt: '2026-08-25T00:00:01.000Z',
        event: 'response.created',
        payload: { taskId: 'stale-task' },
      }),
    } as MessageEvent)
    sources[1].onmessage?.({
      data: JSON.stringify({
        protocolVersion: 1,
        sequence: 8,
        emittedAt: '2026-08-25T00:00:01.000Z',
        event: 'response.created',
        payload: { taskId: 'task-2' },
      }),
    } as MessageEvent)

    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2))
    expect(listener.mock.calls.map(([event]) => event.payload.taskId)).toEqual(['task-1', 'task-2'])
    unsubscribe()
    expect(sources[1].closed).toBe(true)
  })

  test('backs off and reconnects after a malformed executor event', () => {
    vi.useFakeTimers()
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const sources: FakeEventSource[] = []
    vi.stubGlobal(
      'EventSource',
      class extends FakeEventSource {
        constructor(url: string) {
          super(url)
          sources.push(this)
        }
      }
    )
    const unsubscribe = subscribeDshExecutorEvents(vi.fn())

    sources[0].onopen?.()
    sources[0].onmessage?.({ data: '{invalid' } as MessageEvent)

    expect(sources[0].closed).toBe(true)
    expect(sources).toHaveLength(1)
    vi.advanceTimersByTime(499)
    expect(sources).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(sources).toHaveLength(2)
    expect(sources[1].url).toBe('/wework/executor/v1/events?after=0&replay=1&batch=1')

    unsubscribe()
    consoleError.mockRestore()
    vi.useRealTimers()
  })

  test('advances the cursor when one event listener throws', async () => {
    const sources: FakeEventSource[] = []
    vi.stubGlobal(
      'EventSource',
      class extends FakeEventSource {
        constructor(url: string) {
          super(url)
          sources.push(this)
        }
      }
    )
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const listener = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('reducer failed')
      })
      .mockImplementation(() => undefined)
    const unsubscribe = subscribeDshExecutorEvents(listener)

    sources[0].onopen?.()
    sources[0].onmessage?.({
      data: JSON.stringify([
        eventEnvelope(1, 'response.block.updated'),
        eventEnvelope(1, 'response.block.updated'),
        eventEnvelope(2, 'response.completed'),
      ]),
    } as MessageEvent)
    reconnectDshExecutorEvents()

    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2))
    expect(listener.mock.calls.map(([event]) => event.sequence)).toEqual([1, 2])
    expect(sources[1].url).toBe('/wework/executor/v1/events?after=2&replay=1&batch=1')

    unsubscribe()
    consoleError.mockRestore()
  })
})

function emitExecutorEvent(
  onMessage: ((event: MessageEvent<string>) => void) | null,
  event: Record<string, unknown>
) {
  onMessage?.({ data: JSON.stringify(event) } as MessageEvent<string>)
}

function eventEnvelope(
  sequence: number,
  event: string,
  delta?: string,
  offset?: number
): Record<string, unknown> {
  return {
    protocolVersion: 1,
    sequence,
    emittedAt: `2026-08-25T00:00:0${sequence}.000Z`,
    event,
    payload: {
      taskId: 'task-1',
      subtaskId: 'turn-1',
      deviceId: 'device-1',
      data:
        delta === undefined
          ? { value: 'complete' }
          : {
              itemId: 'assistant-1',
              delta,
              offset,
            },
    },
  }
}

class FakeEventSource {
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: (() => void) | null = null
  closed = false

  constructor(readonly url: string) {}

  close() {
    this.closed = true
  }
}
