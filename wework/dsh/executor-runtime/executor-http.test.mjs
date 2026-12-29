import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import { Readable } from 'node:stream'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { createRequestSecurity } from '../electron-host/request-security.js'
import { createWeworkDesktopService } from '../electron-host/desktop-service.js'
import { ElectronHostError } from '../electron-host/electron-host-client.js'
import { apply, handleExecutorEvents, handleExecutorRpc } from './index.js'
import { ExecutorRuntimeClient, ExecutorRuntimeError } from './executor-runtime-client.js'

test('serves a scoped plugin image as same-origin inert image bytes', async t => {
  const request = executorEventRequest()
  const path = '/device/plugins/healthy-plugin/assets/logo.svg'
  request.url = `/wework/executor/v1/plugin-image?path=${encodeURIComponent(path)}`
  request.headers = {
    host: '127.0.0.1:3000',
    cookie: 'session=authenticated',
    origin: 'http://127.0.0.1:3000',
    'sec-fetch-site': 'same-origin',
  }
  const response = responseFixture()
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>'
  const image = await registeredHandler(
    t,
    {
      async request(method, params) {
        assert.equal(method, 'executor.plugins.image.read')
        assert.deepEqual(params, { path })
        return { mimeType: 'image/svg+xml', bytesBase64: Buffer.from(svg).toString('base64') }
      },
    },
    '/wework/executor/v1/plugin-image'
  )
  await image(request, response)
  assert.equal(response.status, 200)
  assert.equal(response.body, svg)
  assert.equal(response.headers['content-type'], 'image/svg+xml')
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.headers['x-content-type-options'], 'nosniff')
  assert.equal(response.headers['content-security-policy'], "default-src 'none'; sandbox")
  assert.equal(response.headers['cross-origin-resource-policy'], 'same-origin')
})

test('rejects cross-origin and non-loopback image reads before calling the executor', async t => {
  for (const config of [
    { origin: 'https://other.example' },
    { remoteAddress: '192.0.2.10' },
    { fetchSite: 'cross-site' },
  ]) {
    const request = executorEventRequest()
    request.url = '/wework/executor/v1/plugin-image?path=%2Fdevice%2Fplugins%2Flogo.svg'
    request.headers = {
      host: '127.0.0.1:3000',
      cookie: 'session=authenticated',
      origin: config.origin ?? 'http://127.0.0.1:3000',
      'sec-fetch-site': config.fetchSite ?? 'same-origin',
    }
    request.socket.remoteAddress = config.remoteAddress ?? '127.0.0.1'
    const response = responseFixture()
    const image = await registeredHandler(
      t,
      {
        request() {
          throw new Error('Must not reach executor')
        },
      },
      '/wework/executor/v1/plugin-image'
    )
    await image(request, response)
    assert.equal(response.status, 403)
  }
})

test('missing, invalid, and oversized plugin images fail locally without leaking paths', async t => {
  for (const result of [
    null,
    { mimeType: 'text/html', bytesBase64: 'aGVsbG8=' },
    { mimeType: 'image/png', bytesBase64: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64') },
  ]) {
    const request = executorEventRequest()
    request.url = '/wework/executor/v1/plugin-image?path=%2Fprivate%2Fplugin%2Flogo.svg'
    const response = responseFixture()
    const image = await registeredHandler(
      t,
      {
        request() {
          if (!result) throw new Error('Sensitive local path and error')
          return result
        },
      },
      '/wework/executor/v1/plugin-image'
    )
    await image(request, response)
    assert.equal(response.status, 404)
    assert.equal(response.body, '')
    assert.equal(response.headers['cache-control'], 'no-store')
  }
})

test('GET and HEAD describe use the negotiated identity without issuing another RPC', async t => {
  const description = {
    protocol_version: 1,
    device_id: 'stable-device',
    device_route_id: 'app-record-70',
    runtime_instance_id: 'runtime-1',
    renderer_methods: ['runtime.codex.models.list'],
  }
  let requests = 0
  const describe = await registeredDescribeHandler(t, {
    describe: () => description,
    request: async () => {
      requests++
      return { ...description, device_route_id: 'app-record-71' }
    },
  })

  for (const method of ['GET', 'HEAD']) {
    const request = executorEventRequest()
    request.method = method
    const response = responseFixture()

    await describe(request, response)

    assert.equal(response.status, 200)
    assert.equal(response.headers['cache-control'], 'no-store')
    if (method === 'GET') {
      assert.deepEqual(JSON.parse(response.body).executor, description)
    } else {
      assert.equal(response.body, '')
    }
  }
  assert.equal(requests, 0)
})

test('describe remains unavailable until the bridge has a negotiated method table', async t => {
  let ready = false
  let requests = 0
  const description = {
    protocol_version: 1,
    device_id: 'stable-device',
    runtime_instance_id: 'runtime-2',
    renderer_methods: ['runtime.codex.models.list'],
  }
  const describe = await registeredDescribeHandler(t, {
    describe: () => {
      if (!ready) throw new ExecutorRuntimeError('runtime_not_ready', 'Not negotiated', true)
      return description
    },
    request: async () => {
      requests++
      return description
    },
  })
  const unavailable = responseFixture()

  await describe(executorEventRequest(), unavailable)

  assert.equal(unavailable.status, 503)
  assert.equal(JSON.parse(unavailable.body).error.code, 'runtime_not_ready')
  assert.equal(JSON.parse(unavailable.body).error.retryable, true)
  ready = true
  const recovered = responseFixture()

  await describe(executorEventRequest(), recovered)

  assert.equal(recovered.status, 200)
  assert.deepEqual(JSON.parse(recovered.body).executor, description)
  assert.equal(requests, 0)
})

test('describe rejects unauthenticated and rebinding requests before reading identity', async t => {
  let reads = 0
  const describe = await registeredDescribeHandler(t, {
    describe: () => {
      reads++
      return { protocol_version: 1 }
    },
  })
  for (const [headers, status] of [
    [{ host: '127.0.0.1:3000' }, 401],
    [
      {
        host: 'rebind.attacker.test:3000',
        origin: 'http://rebind.attacker.test:3000',
        cookie: 'session=authenticated',
      },
      403,
    ],
  ]) {
    const request = executorEventRequest()
    request.headers = headers
    const response = responseFixture()

    await describe(request, response)

    assert.equal(response.status, status)
    assert.equal(JSON.parse(response.body).ok, false)
  }
  assert.equal(reads, 0)
})

async function registeredDescribeHandler(t, client) {
  return registeredHandler(t, client, '/wework/executor/v1')
}

test('publishes a retryable local runtime status without a configured executor', async t => {
  const key = 'WEWORK_MANAGED_EXECUTOR_UNAVAILABLE'
  const previous = process.env[key]
  process.env[key] = '1'
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
  const describe = await registeredHandler(t, {}, '/wework/executor/v1')
  const request = executorEventRequest()
  request.url = '/wework/executor/v1'
  request.headers = { host: '127.0.0.1:3000', cookie: 'session=authenticated' }
  const response = responseFixture()
  await describe(request, response)
  assert.equal(response.status, 503)
  assert.equal(JSON.parse(response.body).error.code, 'runtime_not_ready')
  assert.equal(ExecutorRuntimeClient.fromEnvironment.mock.callCount(), 0)
})

test('deferred executor mode starts immediately and attaches once the local endpoint opens', async t => {
  const { createServer: createNetServer } = await import('node:net')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'wework-deferred-exec-'))
  const endpoint =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\wework-deferred-test-${process.pid}-${Date.now()}`
      : join(dir, 'executor.sock')
  const token = 'deferred-test-token'
  const previous = {
    WEWORK_MANAGED_EXECUTOR_UNAVAILABLE: process.env.WEWORK_MANAGED_EXECUTOR_UNAVAILABLE,
    WEWORK_MANAGED_EXECUTOR_DEFERRED: process.env.WEWORK_MANAGED_EXECUTOR_DEFERRED,
    WEWORK_EXECUTOR_ENDPOINT: process.env.WEWORK_EXECUTOR_ENDPOINT,
    WEWORK_EXECUTOR_TOKEN: process.env.WEWORK_EXECUTOR_TOKEN,
  }
  delete process.env.WEWORK_MANAGED_EXECUTOR_UNAVAILABLE
  process.env.WEWORK_MANAGED_EXECUTOR_DEFERRED = '1'
  process.env.WEWORK_EXECUTOR_ENDPOINT = endpoint
  process.env.WEWORK_EXECUTOR_TOKEN = token
  const cleanups = []
  let server
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup?.()
    if (server) await new Promise(resolve => server.close(resolve))
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await rm(dir, { recursive: true, force: true })
  })

  const handlers = new Map()
  await apply({
    sessions: {},
    weworkDesktop: { weworkSync: {} },
    weworkRequestSecurity: createRequestSecurity(
      {
        requestRejection: request =>
          request.headers.cookie === 'session=authenticated' ? undefined : 401,
      },
      3000
    ),
    webServer: {
      register: ({ path, handler }) => handlers.set(path, handler),
    },
    effect: (callback, label) => {
      if (label.startsWith('wework-executor-runtime: /') || label.endsWith(': transport')) {
        const teardown = callback()
        if (typeof teardown === 'function') cleanups.push(teardown)
      }
    },
    reflect: { provide: () => {} },
  })
  const describe = handlers.get('/wework/executor/v1')
  const probe = async () => {
    const req = executorEventRequest()
    req.url = '/wework/executor/v1'
    req.headers = { host: '127.0.0.1:3000', cookie: 'session=authenticated' }
    const res = responseFixture()
    await describe(req, res)
    return res
  }
  const before = await probe()
  assert.equal(before.status, 503)
  assert.equal(JSON.parse(before.body).error.code, 'runtime_not_ready')

  server = createNetServer(socket => {
    socket.setEncoding('utf8')
    let buf = ''
    socket.on('data', chunk => {
      buf += chunk
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        const msg = JSON.parse(line)
        if (msg.type === 'authenticate' && msg.token === token) {
          socket.write(
            `${JSON.stringify({ type: 'authenticated', ok: true, protocol_version: 1 })}\n`
          )
        } else if (msg.type === 'request' && msg.method === 'executor.protocol.describe') {
          socket.write(
            `${JSON.stringify({
              type: 'response',
              id: msg.id,
              ok: true,
              result: {
                protocol_version: 1,
                device_id: 'deferred-device',
                capabilities: ['runtime-work'],
                renderer_methods: ['runtime.tasks.list'],
              },
            })}\n`
          )
        }
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(endpoint, resolve)
  })

  const deadline = Date.now() + 5_000
  let readyResponse = null
  while (Date.now() < deadline) {
    const res = await probe()
    if (res.status === 200) {
      readyResponse = res
      break
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(readyResponse, 'Deferred executor client did not attach after endpoint started')
  assert.equal(JSON.parse(readyResponse.body).executor.device_id, 'deferred-device')
})

async function registeredHandler(t, client, path) {
  ExecutorRuntimeClient.fromEnvironment.mock?.restore?.()
  t.mock.method(ExecutorRuntimeClient, 'fromEnvironment', () => ({
    start: async () => {},
    ...client,
  }))
  const handlers = new Map()
  await apply({
    sessions: {},
    weworkDesktop: { weworkSync: {} },
    weworkRequestSecurity: createRequestSecurity(
      {
        requestRejection: request =>
          request.headers.cookie === 'session=authenticated' ? undefined : 401,
      },
      3000
    ),
    webServer: {
      register: ({ path, handler }) => handlers.set(path, handler),
    },
    effect: (callback, label) => {
      if (label.startsWith('wework-executor-runtime: /')) callback()
    },
  })
  return handlers.get(path)
}

test('preserves one request id across browser, DSH, and executor RPC', async () => {
  const request = executorRpcRequest(
    { id: 'wework-local-request-1', method: 'runtime.tasks.list', params: {} },
    { 'x-request-id': 'wework-local-request-1' }
  )
  const response = responseFixture()
  const client = {
    request: async (method, params, timeoutMs, requestId) => {
      assert.equal(method, 'runtime.tasks.list')
      assert.deepEqual(params, {})
      assert.equal(timeoutMs, undefined)
      assert.equal(requestId, 'wework-local-request-1')
      return { items: [] }
    },
  }

  await handleExecutorRpc(request, response, client)

  assert.equal(response.status, 200)
  assert.equal(response.headers['x-request-id'], 'wework-local-request-1')
  assert.deepEqual(JSON.parse(response.body), { ok: true, result: { items: [] } })
})

test('desktop input uses the private Owner service after sync admission and never resends a rejection', async () => {
  const transport = new EventEmitter()
  transport.start = async () => {}
  transport.send = ({ id, method }) => {
    const result =
      method === 'executor.protocol.describe'
        ? {
            protocol_version: 1,
            device_id: 'local',
            capabilities: [],
            renderer_methods: ['runtime.tasks.*'],
          }
        : { clientMethod: method }
    transport.emit('message', { type: 'response', id, ok: true, result })
  }
  const client = new ExecutorRuntimeClient({ transport })
  await client.start()
  const requests = []
  const { service } = createWeworkDesktopService({
    async invoke(capability, input) {
      if (capability === 'weworkSync.createPersonalTask') {
        throw new ElectronHostError('invalid_sync_admission', 'Not enrolled')
      }
      if (capability === 'weworkSync.sendPersonalMessage') {
        const resolution = input.sendParams.supervisorResolution
        if (resolution.suggestionId === 'interrupted') {
          throw new ElectronHostError('executor_disconnected', 'Unknown delivery')
        }
        if (resolution.suggestionId === 'local') {
          throw new ElectronHostError('invalid_sync_continuation', 'Not enrolled')
        }
        return { accepted: true, sendReceipt: { accepted: true, id: resolution.suggestionId } }
      }
      assert.equal(capability, 'runtime.submitTaskInput')
      requests.push(input.method)
      if (input.method === 'runtime.tasks.send') {
        throw new ElectronHostError('permission_denied', 'Rejected', {
          details: { taskId: 'project-task' },
        })
      }
      const result = { ownerMethod: input.method, params: input.params }
      return input.method === 'runtime.tasks.rollback'
        ? {
            __runtimeRpcEncoding: 'gzip+base64+json',
            payload: gzipSync(JSON.stringify(result)).toString('base64'),
          }
        : result
    },
  })
  const rpc = async (method, params = {}) => {
    const response = responseFixture()
    await handleExecutorRpc(executorRpcRequest({ method, params }), response, client, service)
    return JSON.parse(response.body)
  }
  const params = { taskId: 'project-task', executionRequest: { runtime_project_key: 'repo' } }
  for (const method of [
    'runtime.tasks.create',
    'runtime.tasks.rollback',
    'runtime.tasks.interrupt_and_send',
  ]) {
    assert.deepEqual(await rpc(method, params), {
      ok: true,
      result: { ownerMethod: method, params },
    })
  }
  assert.deepEqual((await rpc('runtime.tasks.send', { ...params, projectId: 7 })).error, {
    code: 'permission_denied',
    message: 'Rejected',
    retryable: false,
    details: { taskId: 'project-task' },
  })
  assert.deepEqual((await rpc('runtime.tasks.list')).result, { clientMethod: 'runtime.tasks.list' })
  const method = 'runtime.tasks.supervisor.resolve'
  const resolution = {
    address: { taskId: 'personal' },
    status: 'accept_and_send',
    suggestionId: 'suggestion',
  }
  assert.deepEqual((await rpc(method, resolution)).result, {
    accepted: true,
    sendReceipt: { accepted: true, id: 'suggestion' },
  })
  assert.equal(
    (await rpc(method, { ...resolution, suggestionId: 'interrupted' })).error.code,
    'executor_disconnected'
  )
  for (const override of [{ status: 'dismissed' }, { suggestionId: 'local' }]) {
    assert.deepEqual((await rpc(method, { ...resolution, ...override })).result, {
      clientMethod: method,
    })
  }
  assert.deepEqual(requests, [
    'runtime.tasks.create',
    'runtime.tasks.rollback',
    'runtime.tasks.interrupt_and_send',
    'runtime.tasks.send',
  ])
})

test('HTTP disconnect cancels only its history request and removes abort listeners', async () => {
  const request = executorRpcRequest({
    id: 'closed-read',
    method: 'runtime.tasks.transcript',
    params: {},
  })
  const response = responseFixture()
  let signal
  let entered
  const started = new Promise(resolve => {
    entered = resolve
  })
  const serving = handleExecutorRpc(request, response, {
    request(_method, _params, _timeout, _id, options) {
      signal = options.signal
      entered()
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => reject(new ExecutorRuntimeError('request_cancelled', 'Cancelled')),
          { once: true }
        )
      })
    },
  })
  await started
  response.destroyed = true
  response.emit('close')
  await serving
  assert.equal(signal.aborted, true)
  assert.equal(response.headersSent, false)
  assert.equal(request.listenerCount('aborted'), 0)
  for (const event of ['close', 'error']) assert.equal(response.listenerCount(event), 0)
})

test('HTTP disconnect leaves an accepted send running to completion', async () => {
  const request = executorRpcRequest({
    id: 'closed-send',
    method: 'runtime.tasks.send',
    params: {},
  })
  const response = responseFixture()
  let release
  let entered
  const started = new Promise(resolve => {
    entered = resolve
  })
  const serving = handleExecutorRpc(request, response, {
    request(_method, _params, _timeout, _id, options) {
      assert.equal(options.signal, undefined)
      entered()
      return new Promise(resolve => {
        release = resolve
      })
    },
  })
  await started
  response.destroyed = true
  response.emit('close')
  release({ accepted: true })
  await serving
  assert.equal(response.headersSent, false)
})

test('does not forward an unsafe browser request id to the executor', async () => {
  const request = executorRpcRequest({
    id: 'unsafe\nrequest-id',
    method: 'runtime.tasks.list',
    params: {},
  })
  const response = responseFixture()
  let receivedRequestId = null
  const client = {
    request: async (_method, _params, _timeoutMs, requestId) => {
      receivedRequestId = requestId
      return { items: [] }
    },
  }

  await handleExecutorRpc(request, response, client)

  assert.match(receivedRequestId, /^[0-9a-f-]{36}$/)
  assert.notEqual(receivedRequestId, 'unsafe\nrequest-id')
  assert.equal(response.headers['x-request-id'], receivedRequestId)
})

test('shares an in-flight archive across HTTP requests with distinct request IDs', async t => {
  const entered = Promise.withResolvers()
  const coalesced = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const log = console.info
  t.mock.method(console, 'info', (message, ...details) => {
    if (message.includes('"event":"archive_coalesced"')) coalesced.resolve()
    log(message, ...details)
  })
  let forwarded = 0
  const client = {
    request() {
      forwarded++
      entered.resolve()
      return reply.promise
    },
  }
  const invoke = id => {
    const response = responseFixture()
    return handleExecutorRpc(
      executorRpcRequest({ id, method: 'runtime.tasks.archive', params: { taskId: 'same-task' } }),
      response,
      client
    ).then(() => response)
  }
  const first = invoke('archive-first')
  await entered.promise
  const second = invoke('archive-second')
  await coalesced.promise
  reply.resolve({ accepted: true })
  const responses = await Promise.all([first, second])
  assert.equal(forwarded, 1)
  assert.deepEqual(
    responses.map(res => res.headers['x-request-id']),
    ['archive-first', 'archive-second']
  )
  assert.ok(responses.every(res => JSON.parse(res.body).result.accepted))
})

for (const framing of ['content-length', 'chunked']) {
  test(
    `returns 413 and closes a real HTTP connection for an oversized ${framing} RPC`,
    { timeout: 5000 },
    async t => {
      let forwarded = 0
      const server = createServer((req, res) => {
        void handleExecutorRpc(req, res, {
          request: async () => {
            forwarded++
          },
        })
      })
      t.after(() => {
        server.closeAllConnections()
        server.close()
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const payload = Buffer.alloc(1024 * 1024 + 92, 'x')
      const req = httpRequest({
        host: '127.0.0.1',
        port: server.address().port,
        method: 'POST',
        headers: {
          'x-request-id': 'oversized-request',
          connection: 'keep-alive',
          ...(framing === 'content-length' ? { 'content-length': payload.length } : {}),
        },
      })
      const responseReady = once(req, 'response')
      const socketClosed = once(req, 'socket').then(([socket]) => once(socket, 'close'))
      req.write(payload)
      req.end()
      const [response] = await responseReady
      let body = ''
      for await (const chunk of response) body += chunk
      assert.equal(response.statusCode, 413)
      assert.equal(response.headers.connection, 'close')
      assert.equal(response.headers['x-request-id'], 'oversized-request')
      assert.equal(JSON.parse(body).error.code, 'request_too_large')
      await socketClosed
      assert.equal(forwarded, 0)
    }
  )
}

for (const event of ['finish', 'close']) {
  test(`records HTTP ${event} separately from executor completion without payloads`, async t => {
    const log = t.mock.method(console, 'info', () => {})
    const response = responseFixture()
    await handleExecutorRpc(
      executorRpcRequest({ id: 'http-lifecycle', method: 'runtime.tasks.get', params: {} }),
      response,
      { request: async () => ({ privateTaskContent: 'must-not-be-logged' }) }
    )
    assert.equal(log.mock.calls.length, 3)

    response.emit(event)

    assert.equal(log.mock.calls.length, 5)
    const [label, fields] = log.mock.calls[3].arguments
    assert.equal(label, '[wework-executor-runtime] RPC HTTP response')
    assert.equal(fields.request_id, 'http-lifecycle')
    assert.equal(fields.event, event === 'finish' ? 'finished' : 'closed')
    assert.equal(fields.headers_sent, true)
    assert.equal(fields.writable_ended, true)
    assert.ok(!JSON.stringify(log.mock.calls).includes('must-not-be-logged'))
    for (const name of ['finish', 'close', 'error']) assert.equal(response.listenerCount(name), 0)
  })
}

test('retains recovery events until the RPC bridge can reconcile them', async () => {
  let ready = false
  let stopped = 0
  const stream = () =>
    eventStreamFixture(
      {},
      {
        events: [executorEvent(8, 'executor.event_lagged')],
        onStop: () => {
          stopped++
        },
      }
    )
  const options = {
    assertReady: () => {
      if (!ready) throw new ExecutorRuntimeError('runtime_not_ready', 'Not negotiated', true)
    },
  }
  const unavailable = responseFixture()
  await handleExecutorEvents(executorEventRequest('?after=7'), unavailable, stream, options)
  assert.equal(unavailable.status, 503)
  assert.equal(JSON.parse(unavailable.body).error.code, 'runtime_not_ready')
  assert.doesNotMatch(unavailable.body, /executor.event_lagged/)
  assert.equal(stopped, 2)
  ready = true
  const recovered = responseFixture()
  await handleExecutorEvents(executorEventRequest('?after=7'), recovered, stream, options)
  assert.equal(recovered.status, 200)
  assert.match(recovered.body, /executor.event_lagged/)
  assert.match(recovered.body, /"sequence":8/)
})

test('passes the browser cursor to the executor-owned event stream', async () => {
  const request = executorEventRequest('?after=7')
  const response = responseFixture()
  let receivedOptions = null

  await handleExecutorEvents(request, response, options => {
    receivedOptions = options
    return eventStreamFixture(options, {
      events: [executorEvent(8), executorEvent(9, 'response.completed')],
    })
  })

  assert.deepEqual(receivedOptions, {
    afterSequence: 7,
    replayExisting: true,
  })
  assert.doesNotMatch(response.body, /id:/)
  assert.match(response.body, /"sequence":8/)
  assert.match(response.body, /"sequence":9/)
})

test('batches only complete events from the same executor read when requested', async () => {
  const response = responseFixture()
  const events = [executorEvent(8), executorEvent(9), executorEvent(10, 'response.completed')]
  const [first, second, last] = events.map(event => JSON.stringify(event))
  const chunks = [
    Buffer.from(first + '\n' + second + '\n' + last.slice(0, 5)),
    Buffer.from(last.slice(5) + '\n'),
  ]

  await handleExecutorEvents(executorEventRequest('?after=7&batch=1'), response, options =>
    eventStreamFixture(options, { chunks })
  )

  const messages = response.body
    .split('\n\n')
    .filter(frame => frame.startsWith('data: '))
    .map(frame => JSON.parse(frame.slice('data: '.length)))
  assert.deepEqual(messages, [events.slice(0, 2), events[2]])
})

test('preserves UTF-8 and flushes a final event without a trailing newline', async () => {
  const response = responseFixture()
  const data = JSON.stringify(executorEvent(1, 'task.updated', { title: '标题' }))
  const bytes = Buffer.from(data)
  const split = bytes.indexOf('标') + 1
  const chunks = [bytes.subarray(0, split), bytes.subarray(split)]
  await handleExecutorEvents(executorEventRequest('?batch=1'), response, options =>
    eventStreamFixture(options, { chunks })
  )
  assert.equal(response.body, `: connected\n\ndata: ${data}\n\n`)
})

test('starts a fresh browser event stream without replaying executor backlog', async () => {
  const request = executorEventRequest('?after=0&replay=0')
  const response = responseFixture()
  let receivedOptions = null

  await handleExecutorEvents(request, response, options => {
    receivedOptions = options
    return eventStreamFixture(options)
  })

  assert.deepEqual(receivedOptions, {
    afterSequence: 0,
    replayExisting: false,
  })
})

test('replays executor backlog when a zero-cursor browser reconnect requests it', async () => {
  const request = executorEventRequest('?after=0&replay=1')
  const response = responseFixture()
  let receivedOptions = null

  await handleExecutorEvents(request, response, options => {
    receivedOptions = options
    return eventStreamFixture(options)
  })

  assert.deepEqual(receivedOptions, {
    afterSequence: 0,
    replayExisting: true,
  })
})

test('returns an error before opening SSE when the executor stream cannot connect', async () => {
  const request = executorEventRequest()
  const response = responseFixture()

  await handleExecutorEvents(request, response, () =>
    eventStreamFixture({}, { startError: new Error('executor unavailable') })
  )

  assert.equal(response.status, 503)
  assert.equal(response.writableEnded, true)
})

test('pauses until a live SSE consumer drains instead of disconnecting immediately', async () => {
  const request = executorEventRequest()
  const response = responseFixture({
    writableSequence: [true, false, true],
    drainAfterWrite: 2,
  })
  let stopped = false

  await handleExecutorEvents(request, response, options =>
    eventStreamFixture(options, {
      events: [executorEvent(1), executorEvent(2)],
      onStop: () => {
        stopped = true
      },
    })
  )

  assert.equal(response.writableEnded, true)
  assert.equal(stopped, true)
  assert.match(response.body, /"sequence":1/)
  assert.match(response.body, /"sequence":2/)
})

test('disconnects only the SSE stream when backpressure does not drain', async () => {
  const request = executorEventRequest()
  const response = responseFixture({ writable: false })
  let stopped = false

  await handleExecutorEvents(
    request,
    response,
    options =>
      eventStreamFixture(options, {
        events: [executorEvent(1)],
        onStop: () => {
          stopped = true
        },
      }),
    { slowConsumerTimeoutMs: 5 }
  )

  assert.equal(response.status, 200)
  assert.equal(response.destroyed, true)
  assert.equal(response.writableEnded, false)
  assert.equal(stopped, true)
})

test('forwards content snapshots without Electron-side coalescing', async () => {
  const request = executorEventRequest()
  const response = responseFixture()

  await handleExecutorEvents(request, response, options =>
    eventStreamFixture(options, {
      events: [
        blockUpdate(1, 'first'),
        blockUpdate(2, 'second'),
        executorEvent(3, 'response.completed'),
      ],
    })
  )

  const events = response.body
    .split('\n')
    .filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice('data: '.length)))
  assert.deepEqual(
    events.map(event => event.sequence),
    [1, 2, 3]
  )
  assert.equal(events[0].payload.data.updates.content, 'first')
  assert.equal(events[1].payload.data.updates.content, 'second')
})

test('closes SSE when the executor event stream closes', async () => {
  const request = executorEventRequest()
  const response = responseFixture()

  await handleExecutorEvents(request, response, options =>
    eventStreamFixture(options, { closeAfterStart: true })
  )

  assert.equal(response.writableEnded, true)
})

function eventStreamFixture(options, config = {}) {
  const source = Readable.from(
    config.chunks ?? (config.events ?? []).map(event => Buffer.from(`${JSON.stringify(event)}\n`))
  )
  return {
    async start() {
      if (config.startError) throw config.startError
      return source
    },
    stop() {
      source.destroy()
      config.onStop?.()
    },
  }
}

function executorEventRequest(query = '') {
  const request = new EventEmitter()
  request.method = 'GET'
  request.url = `/wework/executor/v1/events${query}`
  request.headers = { host: '127.0.0.1:3000', cookie: 'session=authenticated' }
  request.socket = { remoteAddress: '127.0.0.1' }
  return request
}

function executorRpcRequest(body, headers = {}) {
  const request = Readable.from([Buffer.from(JSON.stringify(body))])
  request.method = 'POST'
  request.url = '/wework/executor/v1/rpc'
  request.headers = headers
  request.socket = { remoteAddress: '127.0.0.1' }
  return request
}

function blockUpdate(sequence, content) {
  return executorEvent(sequence, 'response.block.updated', {
    deviceId: 'local-device',
    taskId: 'task-1',
    subtaskId: 'subtask-1',
    data: {
      block_id: 'process-1',
      updates: { content, status: 'streaming' },
    },
  })
}

function executorEvent(sequence, event = 'task.updated', payload = { id: `task-${sequence}` }) {
  return {
    type: 'event',
    protocolVersion: 1,
    sequence,
    emittedAt: new Date().toISOString(),
    event,
    payload,
  }
}

function responseFixture(options = {}) {
  const response = new EventEmitter()
  response.status = null
  response.headers = null
  response.body = ''
  response.headersSent = false
  response.destroyed = false
  response.writableEnded = false
  response.writes = 0
  response.writeHead = function (status, headers) {
    this.status = status
    this.headers = headers
    this.headersSent = true
  }
  response.write = function (body) {
    const writable = options.writableSequence?.[this.writes] ?? options.writable !== false
    this.writes += 1
    this.body += body
    if (!writable && options.drainAfterWrite === this.writes) {
      setImmediate(() => this.emit('drain'))
    }
    return writable
  }
  response.end = function (body = '') {
    this.body += body
    this.writableEnded = true
  }
  response.destroy = function () {
    this.destroyed = true
  }
  return response
}
