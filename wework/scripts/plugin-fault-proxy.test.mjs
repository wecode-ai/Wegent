// @vitest-environment node

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { connect } from 'node:net'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { TransportFaultProxy } from '../e2e/desktop/modules/transport-fault-proxy.mjs'
import { until } from '../e2e/desktop/modules/plugin-regression-fixture.mjs'
import { verifyCatalogDiskGeneration } from '../e2e/desktop/modules/plugin-late-response-resilience.mjs'
import { retireBuiltinRuntime } from '../e2e/desktop/scenarios/plugin-periodic-reconcile-builtins.mjs'

async function fixture(t, responseHeaders = {}) {
  const received = []
  const server = createServer((request, response) => {
    received.push({ method: request.method, url: request.url })
    request.resume()
    response.writeHead(request.method === 'DELETE' ? 204 : 200, {
      'Content-Type': 'text/plain',
      ...responseHeaders,
    })
    response.end(request.method === 'DELETE' ? undefined : 'real-upstream-body')
  })
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const proxy = await new TransportFaultProxy(`http://127.0.0.1:${server.address().port}`).start()
  t.onTestFinished(async () => {
    await proxy.stop()
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
  })
  return { proxy, received, server }
}

test(
  'forwards the real upstream status/body and never records credentials',
  { timeout: 5000 },
  async t => {
    const { proxy, received } = await fixture(t)
    const response = await fetch(`${proxy.url}/api/plugins/installed?device_id=private`, {
      headers: { Authorization: 'Bearer secret', 'X-Request-ID': 'private-logical-id' },
    })
    assert.equal(await response.text(), 'real-upstream-body')
    assert.equal(received.length, 1)
    assert.equal(proxy.requests[0].unscoped, false)
    assert.ok(!JSON.stringify(proxy.requests).includes('secret'))
    assert.ok(!JSON.stringify(proxy.requests).includes('private'))
    assert.match(proxy.requests[0].requestIdFingerprint, /^[a-f0-9]{64}$/)
    await fetch(`${proxy.url}/api/plugins/installed`, {
      headers: { 'X-Request-ID': 'private-logical-id' },
    })
    await fetch(`${proxy.url}/api/plugins/installed`, {
      headers: { 'X-Request-ID': 'another-private-logical-id' },
    })
    assert.equal(proxy.requests[0].requestIdFingerprint, proxy.requests[1].requestIdFingerprint)
    assert.notEqual(proxy.requests[0].requestIdFingerprint, proxy.requests[2].requestIdFingerprint)
    assert.ok(!JSON.stringify(proxy.requests).includes('private'))
  }
)

test.for(['forwarded', 'held'])(
  'correlates a %s response in browser timings without changing upstream bytes',
  async (mode, t) => {
    const { proxy, received } = await fixture(t, { 'Server-Timing': 'upstream;dur=3' })
    proxy.rule = entry => {
      if (mode === 'held') return 'hold-response'
      entry.responseTimingId = 'held-inventory-response'
      return null
    }
    const pending = fetch(`${proxy.url}/api/plugins/installed`, {
      headers: { Origin: 'http://renderer.example' },
    })
    if (mode === 'held') {
      await until(() => proxy.requests[0]?.committedResponseHeld, Boolean, 'Response was not held')
      const entry = proxy.requests[0]
      entry.responseTimingId = 'held-inventory-response'
      assert.equal(await entry.release(), true)
    }
    const response = await pending
    assert.equal(response.status, 200)
    assert.equal(await response.text(), 'real-upstream-body')
    assert.equal(
      response.headers.get('server-timing'),
      'upstream;dur=3, wework-e2e-response;desc="held-inventory-response"'
    )
    assert.equal(response.headers.get('timing-allow-origin'), 'http://renderer.example')
    assert.equal(received.length, 1)
  }
)

test(
  'held request is not forwarded, including after abort and fault release',
  { timeout: 5000 },
  async t => {
    const { proxy, received } = await fixture(t)
    proxy.rule = () => 'hold-request'
    const controller = new AbortController()
    const rejected = assert.rejects(
      fetch(`${proxy.url}/api/plugins/installed/1`, { method: 'DELETE', signal: controller.signal })
    )
    await until(
      () => proxy.requests.length,
      count => count === 1,
      'Proxy did not receive DELETE',
      2000
    )
    controller.abort()
    await rejected
    proxy.rule = () => null
    await fetch(`${proxy.url}/api/plugins/installed`)
    assert.deepEqual(received, [{ method: 'GET', url: '/api/plugins/installed' }])
  }
)

test(
  'held DELETE response commits upstream exactly once and leaves verification GET available',
  { timeout: 5000 },
  async t => {
    const { proxy, received } = await fixture(t)
    proxy.rule = request => (request.method === 'DELETE' ? 'hold-response' : null)
    const controller = new AbortController()
    const rejected = assert.rejects(
      fetch(`${proxy.url}/api/plugins/installed/1`, { method: 'DELETE', signal: controller.signal })
    )
    await until(
      () => proxy.requests[0]?.committedResponseHeld,
      Boolean,
      'Upstream response was not held',
      2000
    )
    controller.abort()
    await rejected
    assert.equal(proxy.requests[0].status, 204)
    assert.equal(proxy.requests[0].committedResponseHeld, true)
    assert.equal(
      await (await fetch(`${proxy.url}/api/plugins/installed`)).text(),
      'real-upstream-body'
    )
    assert.equal(received.filter(request => request.method === 'DELETE').length, 1)
  }
)

test('paused request forwards its original body once after release', { timeout: 5000 }, async t => {
  const { proxy, received, server } = await fixture(t)
  server.removeAllListeners('request')
  server.on('request', (request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.once('end', () => {
      received.push({ method: request.method, body: Buffer.concat(chunks).toString() })
      response.end(received.at(-1).body)
    })
  })
  proxy.rule = () => 'pause-request'
  const result = fetch(`${proxy.url}/repair`, {
    method: 'POST',
    body: 'original-real-repair',
  }).then(response => response.text())
  await until(() => proxy.requests[0]?.release, Boolean, 'Request was not paused')
  assert.deepEqual(received, [])
  assert.equal(proxy.requests[0].fault, 'pause-request')
  assert.equal(proxy.requests[0].release(), true)
  assert.equal(proxy.requests[0].release(), false)
  assert.equal(await result, 'original-real-repair')
  assert.deepEqual(received, [{ method: 'POST', body: 'original-real-repair' }])
  assert.equal(proxy.requests[0].responseCompleted, true)
  assert.equal(proxy.requests[0].cancel(), false)
  assert.ok(!JSON.stringify(proxy.requests).includes('original-real-repair'))
})

test(
  'stopping the proxy cancels a paused request instead of leaving it pending',
  { timeout: 5000 },
  async t => {
    const { proxy } = await fixture(t)
    proxy.rule = () => 'pause-request'
    const pending = assert.rejects(fetch(`${proxy.url}/repair`, { method: 'POST' }))
    await until(() => proxy.requests[0]?.cancel, Boolean, 'Request was not paused')
    const [entry] = proxy.requests
    await proxy.stop()
    await pending
    assert.equal(entry.cancelled, true)
    assert.equal(entry.responseCompleted, undefined)
    assert.equal(entry.release(), false)
    // Repeated shutdown from the shared fixture cleanup must stay a no-op.
    await proxy.stop()
  }
)

test.for(['proxy-cancel', 'client-abort'])(
  'cancelled paused request is never replayed after %s and subsequent requests proceed',
  { timeout: 5000 },
  async (kind, t) => {
    const { proxy, received } = await fixture(t)
    proxy.rule = () => 'pause-request'
    const controller = new AbortController()
    const result = assert.rejects(
      fetch(`${proxy.url}/repair`, { method: 'POST', signal: controller.signal })
    )
    await until(() => proxy.requests[0]?.cancel, Boolean, 'Request was not paused')
    if (kind === 'proxy-cancel') assert.equal(proxy.requests[0].cancel(), true)
    else controller.abort()
    await result
    await until(() => proxy.requests[0].cancelled, Boolean, 'Paused request was not cancelled')
    assert.equal(proxy.requests[0].release(), false)
    assert.equal(proxy.requests[0].cancel(), false)
    proxy.rule = () => null
    assert.equal(await (await fetch(`${proxy.url}/healthy`)).text(), 'real-upstream-body')
    assert.deepEqual(received, [{ method: 'GET', url: '/healthy' }])
  }
)

test.for([false, true])(
  'catalog fault preserves the primary assertion with cleanup failure=%s',
  async (cleanupFails, t) => {
    const { proxy } = await fixture(t)
    const home = await mkdtemp(join(tmpdir(), 'plugin-generation-cleanup-'))
    t.onTestFinished(() => rm(home, { recursive: true, force: true }))
    await mkdir(join(home, 'capabilities'))
    const manifestPath = join(home, 'capabilities/manifest-v2.json')
    const original = Buffer.from(
      JSON.stringify({ version: 2, plugins: { tool: { installed_plugin_id: 72 } } })
    )
    await writeFile(manifestPath, original)
    const assertionError = new Error('original concurrency assertion')
    const cleanupError = new Error('catalog gate cleanup failure')
    const report = { passed: false }
    const previousRule = proxy.rule
    const commands = []
    const control = {
      async command(name) {
        commands.push(name)
        if (name === 'waitFor') throw assertionError
        if (name === 'resetRuntimeTransportGates') {
          if (cleanupFails) throw cleanupError
          return ''
        }
        assert.fail(`Unexpected command ${name}`)
      },
    }
    await assert.rejects(
      verifyCatalogDiskGeneration({
        control,
        executorHome: home,
        item: { installedId: 72 },
        apiProxy: proxy,
        deviceId: 'device-a',
        report,
      }),
      error => {
        if (cleanupFails) {
          assert.ok(error instanceof AggregateError)
          assert.deepEqual(error.errors, [assertionError, cleanupError])
          assert.equal(error.cause, assertionError)
        } else assert.equal(error, assertionError)
        return true
      }
    )
    assert.equal(report.passed, false)
    assert.match(report.assertionError, /original concurrency assertion/)
    assert.equal(report.cleanupErrors.length, cleanupFails ? 1 : 0)
    assert.deepEqual(commands, ['waitFor', 'resetRuntimeTransportGates'])
    assert.equal(proxy.rule, previousRule)
    assert.ok((await readFile(manifestPath)).equals(original))
  }
)

test(
  'cleanup can cancel a released pause while its real upstream response is pending',
  { timeout: 5000 },
  async t => {
    const { proxy, received, server } = await fixture(t)
    server.removeAllListeners('request')
    server.on('request', (request, response) => {
      received.push({ method: request.method, url: request.url })
      request.resume()
      if (request.url === '/healthy') response.end('healthy-after-cancel')
    })
    proxy.rule = () => 'pause-request'
    const result = assert.rejects(fetch(`${proxy.url}/repair`, { method: 'POST' }))
    await until(() => proxy.requests[0]?.release, Boolean, 'Request was not paused')
    assert.equal(proxy.requests[0].release(), true)
    await until(
      () => received.length,
      count => count === 1,
      'Original request was not forwarded'
    )
    assert.equal(proxy.requests[0].cancel(), true)
    await result
    assert.equal(proxy.requests[0].release(), false)
    proxy.rule = () => null
    assert.equal(await (await fetch(`${proxy.url}/healthy`)).text(), 'healthy-after-cancel')
    assert.deepEqual(received, [
      { method: 'POST', url: '/repair' },
      { method: 'GET', url: '/healthy' },
    ])
  }
)

test.for(['completed', 'failed'])(
  'catalog race observes its own %s result before resuming a real paused repair',
  { timeout: 5000 },
  async (phase, t) => {
    const { proxy, received, server } = await fixture(t)
    const home = await mkdtemp(join(tmpdir(), 'plugin-generation-ordering-'))
    t.onTestFinished(() => rm(home, { recursive: true, force: true }))
    await mkdir(join(home, 'capabilities'))
    const manifestPath = join(home, 'capabilities/manifest-v2.json')
    const original = Buffer.from(
      JSON.stringify({ version: 2, plugins: { tool: { installed_plugin_id: 72 } } })
    )
    await writeFile(manifestPath, original)
    const item = { installedId: 72, slug: 'tool' }
    const source = pluginKeys => ({ status: 'fulfilled', pluginKeys })
    let armed = false
    let delivered = false
    let diskRead = false
    let recovered = false
    let repairPending = false
    let repairResult
    let completionPolls = 0
    let readyWaits = 0
    const previousReads = [
      { phase: 'started', time: 1, startedAt: 1 },
      { phase: 'completed', time: 2, startedAt: 1 },
    ]
    const capture = () => ({ capturedAt: 50, deliveries: Number(delivered) })
    const report = { passed: false }
    const previousRule = proxy.rule
    // The repair may reach the real server only after the fault is restored.
    server.removeAllListeners('request')
    server.on('request', (request, response) => {
      received.push({ method: request.method, url: request.url })
      request.resume()
      readFile(manifestPath).then(bytes => {
        response.statusCode = bytes.equals(original) ? 200 : 409
        response.end('real-repair-result')
      })
    })
    const control = {
      async command(name, _selector, options) {
        switch (name) {
          case 'waitFor':
            readyWaits += 1
            assert.equal(repairPending, false, 'Refresh cannot become ready while repair is paused')
            return ''
          case 'getPluginSyncDiagnostics': {
            assert.equal(options.value, 'device-a')
            const reads = [...previousReads]
            if (armed) reads.push({ phase: 'started', time: 10, startedAt: 10 })
            // An older completed read must not satisfy the new catalog wait.
            if (delivered && ++completionPolls > 1) reads.push({ phase, time: 60, startedAt: 10 })
            return JSON.stringify({ inFlight: repairPending, localCatalogReads: reads })
          }
          case 'armRuntimeTransportGate': {
            const rule = JSON.parse(options.value)
            assert.deepEqual(rule.where, [
              { path: 'params.method', equals: 'plugin/list' },
              { path: 'params.params.marketplaceKinds.*', equals: 'local' },
            ])
            armed = true
            return ''
          }
          case 'click': {
            // The refresh's ordinary prerequisite must finish before repair faults are armed.
            const prerequisite = await fetch(`${proxy.url}/api/plugins/installed/sync-device`, {
              method: 'POST',
            })
            assert.equal(prerequisite.status, 200)
            await prerequisite.text()
            assert.equal(proxy.rule, previousRule)
            return ''
          }
          case 'readRuntimeTransportGate':
            return JSON.stringify(capture())
          case 'releaseRuntimeTransportGate':
            delivered = true
            return ''
          case 'resetRuntimeTransportGates':
            delivered = true
            return ''
          case 'readLocalPluginDiskInventory': {
            assert.deepEqual(JSON.parse(await readFile(manifestPath, 'utf8')).plugins, {})
            diskRead = true
            repairPending = true
            repairResult = fetch(`${proxy.url}/api/plugins/installed/sync-device`, {
              method: 'POST',
            }).then(async response => {
              await response.text()
              repairPending = false
              return response.status
            })
            await until(() => proxy.requests.at(-1)?.release, Boolean, 'Repair was not paused')
            return JSON.stringify({
              partial: false,
              sourceReads: { store: source([]), personal: source([]) },
            })
          }
          case 'getComposerPluginInventoryDiagnostics': {
            const complete = delivered && completionPolls > 1
            if (delivered && !recovered) {
              assert.ok(complete, 'Inventory assertions must wait for this catalog result')
              assert.equal(repairPending, true)
            }
            const store = !diskRead || recovered ? ['tool'] : []
            return JSON.stringify({
              installedSourceReads: {
                store: source(store),
                codex: source(['tool']),
                personal: source([]),
              },
              installedPlugins: [{ pluginKey: 'tool' }],
              sharedInventory: {
                mutationRevision: 2,
                localInstalledSources: { store: complete && !recovered ? [] : ['cloud:72'] },
                localInstalledSourceStatus: { store: 'fulfilled' },
                installedPlugins: [{ inventoryId: 'cloud:72', pluginKey: 'tool' }],
              },
            })
          }
          case 'clickWhenEnabled':
            assert.equal(repairPending, false)
            assert.ok((await readFile(manifestPath)).equals(original))
            recovered = true
            return ''
          default:
            assert.fail(`Unexpected command ${name}`)
        }
      },
    }
    const run = verifyCatalogDiskGeneration({
      control,
      executorHome: home,
      item,
      apiProxy: proxy,
      deviceId: 'device-a',
      report,
    })
    if (phase === 'failed') await assert.rejects(run, /The held catalog failed after release/)
    else await run
    assert.equal(await repairResult, 200)
    assert.equal(report.passed, phase === 'completed')
    assert.equal(report.assertionsPassed === true, phase === 'completed')
    assert.deepEqual(report.cleanupErrors, [])
    assert.equal(report.catalogStartedAt, 10)
    assert.deepEqual(
      report.catalogDelivery.map(read => read.phase),
      ['started', phase]
    )
    assert.equal(readyWaits, phase === 'completed' ? 2 : 1)
    assert.equal(proxy.rule, previousRule)
    assert.ok((await readFile(manifestPath)).equals(original))
    assert.equal(received.length, 2, 'Prerequisite and restored repair each reach upstream once')
    assert.equal(report.repairs.length, 1)
    assert.equal(report.repairs[0].released, true)
    assert.equal(report.repairs[0].responseCompleted, true)
  }
)

test(
  'dropped POST response commits once and permits an explicit retry without retaining credentials',
  { timeout: 5000 },
  async t => {
    const { proxy, received } = await fixture(t)
    proxy.rule = request => (request.method === 'POST' ? 'drop-response' : null)
    const post = () =>
      fetch(`${proxy.url}/api/plugins/installed?device_id=private`, {
        method: 'POST',
        headers: { Authorization: 'Bearer secret' },
        body: 'credential-body',
      })
    const dropped = await post()
    assert.equal(dropped.status, 200)
    assert.equal(dropped.headers.get('content-type'), 'text/plain')
    await assert.rejects(dropped.text())
    assert.equal(received.length, 1)
    assert.equal(received[0].method, 'POST')
    assert.equal(proxy.requests.length, 1)
    assert.equal(proxy.requests[0].status, 200)
    assert.equal(proxy.requests[0].committedResponseDropped, true)
    proxy.rule = () => null
    const response = await post()
    assert.equal(response.status, 200)
    assert.equal(await response.text(), 'real-upstream-body')
    assert.equal(received.filter(request => request.method === 'POST').length, 2)
    assert.equal(proxy.requests[1].status, 200)
    assert.equal(proxy.requests[1].committedResponseDropped, undefined)
    assert.ok(!/secret|private|credential-body/.test(JSON.stringify(proxy.requests)))
  }
)

test('drops a real response after upstream completion', { timeout: 5000 }, async t => {
  const { proxy, received } = await fixture(t)
  proxy.rule = () => 'drop-response'
  const response = await fetch(`${proxy.url}/snapshot`)
  assert.equal(response.status, 200)
  await assert.rejects(response.text())
  assert.equal(proxy.requests[0].status, 200)
  assert.equal(proxy.requests[0].dropped, true)
  assert.equal(proxy.requests[0].committedResponseDropped, true)
  assert.equal(received.length, 1)
  await until(
    () => proxy.requests[0].cancelled,
    Boolean,
    'The ordinary dropped response was not marked terminal after its transport closed'
  )
  assert.ok(proxy.requests[0].closedAt)
  assert.equal(proxy.requests[0].responseCompleted, undefined)
})

test('loses native acceptance headers only after the upstream write commits', async t => {
  const { proxy, received } = await fixture(t, {
    'X-Plugin-Delivery-Mode': 'local_pull_v1',
    'X-Plugin-Operation-Id': 'original-operation',
    'X-Plugin-Intent-Order': '7',
  })
  proxy.rule = () => 'drop-before-headers'
  let headersObserved = false
  await assert.rejects(
    new Promise((resolve, reject) => {
      const outgoing = request(
        `${proxy.url}/api/plugins/installed/42`,
        { method: 'PUT' },
        response => {
          headersObserved = true
          response.resume()
          resolve()
        }
      )
      outgoing.once('error', reject)
      outgoing.end('{}')
    }),
    /socket hang up/
  )
  assert.equal(headersObserved, false, 'Native must not observe the acceptance headers')
  assert.deepEqual(received, [{ method: 'PUT', url: '/api/plugins/installed/42' }])
  assert.equal(proxy.requests[0].status, 200)
  assert.equal(proxy.requests[0].committedResponseDropped, true)
  assert.notEqual(proxy.requests[0].responseCompleted, true)
})

test(
  'releases the first real response after a later response without changing either body',
  { timeout: 5000 },
  async t => {
    const { proxy, received, server } = await fixture(t)
    server.removeAllListeners('request')
    let version = 'older-real-body'
    server.on('request', (request, response) => {
      received.push({ method: request.method, url: request.url })
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      response.end(version)
    })
    proxy.rule = () => 'hold-response'
    let settled = false
    const older = fetch(`${proxy.url}/api/plugins/installed`).then(async response => {
      settled = true
      return { contentType: response.headers.get('content-type'), body: await response.text() }
    })
    await until(
      () => proxy.requests[0]?.committedResponseHeld,
      Boolean,
      'Real response was not retained before release',
      2000
    )
    assert.equal(settled, false)
    assert.equal(proxy.requests[0].status, 200)
    assert.notEqual(proxy.requests[0].responseCompleted, true)
    const held = proxy.requests[0].readHeldResponse()
    assert.equal(held.body.toString(), 'older-real-body')
    assert.equal(held.headers['content-type'], 'application/octet-stream')
    version = 'newer-real-body'
    proxy.rule = () => null
    assert.equal(await (await fetch(`${proxy.url}/api/plugins/installed`)).text(), version)
    assert.equal(await proxy.requests[0].release(), true)
    assert.deepEqual(await older, {
      contentType: 'application/octet-stream',
      body: 'older-real-body',
    })
    assert.equal(proxy.requests[0].released, true)
    assert.equal(proxy.requests[0].responseCompleted, true)
    assert.equal(received.length, 2, 'Releasing a reply must not replay an upstream request')
    assert.equal(proxy.requests[0].readHeldResponse(), null)
    assert.equal(await proxy.requests[0].release(), false)
    assert.ok(!JSON.stringify(proxy.requests).includes('real-body'))
  }
)

test(
  'a canceled delayed reply is discarded without replaying the request',
  { timeout: 5000 },
  async t => {
    const { proxy, received } = await fixture(t)
    proxy.rule = () => 'hold-response'
    const controller = new AbortController()
    const rejected = assert.rejects(
      fetch(`${proxy.url}/api/plugins/installed`, { signal: controller.signal })
    )
    await until(
      () => proxy.requests[0]?.committedResponseHeld,
      Boolean,
      'Real response was not retained',
      2000
    )
    controller.abort()
    await rejected
    await until(
      () => proxy.requests[0].readHeldResponse(),
      value => value === null,
      'Canceled response was retained',
      2000
    )
    assert.equal(await proxy.requests[0].release(), false)
    assert.equal(received.length, 1)
  }
)

test(
  'device transport pause holds real upstream bytes and resumes them unchanged',
  { timeout: 5000 },
  async t => {
    const { proxy, server } = await fixture(t)
    let upstream
    server.on('upgrade', (_request, socket) => {
      upstream = socket
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
      )
    })
    const client = connect(new URL(proxy.url).port, '127.0.0.1')
    t.onTestFinished(() => client.destroy())
    await once(client, 'connect')
    const handshake = once(client, 'data')
    client.write(
      'GET /socket.io/?transport=websocket HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
    )
    assert.match(String((await handshake)[0]), /101 Switching Protocols/)
    assert.equal(proxy.websockets.size, 1)
    proxy.pauseDeviceDelivery(true)
    const chunks = []
    client.on('data', chunk => chunks.push(chunk))
    upstream.write('real-capability-sync')
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(chunks.length, 0)
    const delivered = once(client, 'data')
    proxy.pauseDeviceDelivery(false)
    await delivered
    assert.equal(Buffer.concat(chunks).toString(), 'real-capability-sync')

    chunks.length = 0
    await retireBuiltinRuntime(
      { proxy, device: { id: 73 } },
      { refresh: async () => {} },
      async () => {
        assert.equal(proxy.paused, true, 'Retirement must close downstream admission first')
        upstream.write('late-capability-during-stop')
        const acknowledged = once(upstream, 'data')
        client.write('last-real-device-ack')
        assert.equal(String((await acknowledged)[0]), 'last-real-device-ack')
        client.destroy()
      }
    )
    assert.equal(proxy.websockets.size, 0, 'The retired socket must close before delivery resumes')
    assert.equal(proxy.paused, false)
    assert.equal(chunks.length, 0, 'Retirement replayed a capability after its ACK boundary')
  }
)

test(
  'device acknowledgement pause holds real device bytes while downstream delivery stays live',
  { timeout: 5000 },
  async t => {
    const { proxy, server } = await fixture(t)
    let upstream
    server.on('upgrade', (_request, socket) => {
      upstream = socket
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
      )
    })
    const client = connect(new URL(proxy.url).port, '127.0.0.1')
    t.onTestFinished(() => client.destroy())
    await once(client, 'connect')
    const handshake = once(client, 'data')
    client.write(
      'GET /socket.io/?transport=websocket HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
    )
    await handshake
    proxy.pauseDeviceAcknowledgements(true)
    const chunks = []
    upstream.on('data', chunk => chunks.push(chunk))
    client.write('real-device-ack')
    const delivery = once(client, 'data')
    upstream.write('real-package-delivery')
    assert.equal(String((await delivery)[0]), 'real-package-delivery')
    assert.equal(chunks.length, 0)
    const acknowledgement = once(upstream, 'data')
    proxy.pauseDeviceAcknowledgements(false)
    await acknowledgement
    assert.equal(Buffer.concat(chunks).toString(), 'real-device-ack')
  }
)
for (const fault of ['drop-response', 'hold-response']) {
  test(`native ${fault} assertions reject early and unscoped scans`, { timeout: 5000 }, async t => {
    const { assertNativeCatalogRequests, nativeCatalogFault, hasScopedNativeFault } =
      await import('../e2e/desktop/modules/agent-catalog-regressions.mjs')
    const { proxy } = await fixture(t)
    const path = '/api/v1/resources/execution-environments'
    proxy.rule = entry => nativeCatalogFault(entry, fault)
    // Inject the early full-catalog request that previously made this E2E pass.
    await (await fetch(`${proxy.url}${path}`)).text()
    assert.equal(proxy.requests[0].fault, null)
    assert.equal(hasScopedNativeFault(proxy.requests, fault), false)
    assert.throws(() => assertNativeCatalogRequests(proxy.requests, true), /unscoped/)
    assert.throws(() => assertNativeCatalogRequests(proxy.requests), /unscoped/)

    const preflight = await fetch(`${proxy.url}${path}?project_id=project`, { method: 'OPTIONS' })
    assert.equal(await preflight.text(), 'real-upstream-body')
    assert.equal(proxy.requests.at(-1).fault, null)
    assert.equal(hasScopedNativeFault(proxy.requests, fault), false)

    const start = proxy.requests.length
    const controller = new AbortController()
    const pending = assert.rejects(
      fetch(`${proxy.url}${path}?project_id=project`, { signal: controller.signal }).then(
        response => response.text()
      )
    )
    await until(
      () => proxy.requests.slice(start),
      entries => hasScopedNativeFault(entries, fault),
      'The scoped native response did not hit the injected fault',
      2000
    )
    const scoped = proxy.requests.slice(start)
    assert.throws(() => assertNativeCatalogRequests(scoped, true), /before selecting a device/)
    assert.doesNotThrow(() => assertNativeCatalogRequests(scoped))
    controller.abort()
    await pending
    assert.equal(hasScopedNativeFault([{ ...scoped[0], unscoped: true }], fault), false)
    assert.equal(hasScopedNativeFault([{ ...scoped[0], method: 'OPTIONS' }], fault), false)
  })
}

function websocketFrame(text, { opcode = 1, final = true, masked = false, wide = false } = {}) {
  const payload = Buffer.from(text)
  const extended = wide ? 8 : payload.length >= 126 ? 2 : 0
  const header = Buffer.alloc(2 + extended + (masked ? 4 : 0))
  header[0] = (final ? 128 : 0) | opcode
  header[1] = (masked ? 128 : 0) | (wide ? 127 : extended ? 126 : payload.length)
  if (wide) header.writeBigUInt64BE(BigInt(payload.length), 2)
  else if (extended) header.writeUInt16BE(payload.length, 2)
  if (masked) {
    const offset = 2 + extended
    header.set([17, 29, 31, 43], offset)
    for (let index = 0; index < payload.length; index += 1)
      payload[index] ^= header[offset + (index % 4)]
  }
  return Buffer.concat([header, payload])
}

for (const encoding of ['ordinary', 'wide', 'fragmented']) {
  test(
    `capability gate reorders real ${encoding} frames and observes only the matching ACK without changing bytes`,
    { timeout: 5000 },
    async t => {
      const { proxy, server } = await fixture(t)
      const gate = proxy.holdNextCapabilitySync(payload => !payload.scope)
      let upstream
      server.on('upgrade', (_request, socket) => {
        upstream = socket
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
        )
      })
      const client = connect(new URL(proxy.url).port, '127.0.0.1')
      t.onTestFinished(() => client.destroy())
      await once(client, 'connect')
      const handshake = once(client, 'data')
      client.write(
        'GET /socket.io/?transport=websocket HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
      )
      await handshake
      const chunks = []
      client.on('data', chunk => chunks.push(chunk))
      const metadata = { version: 2, generation: 7, complete: true }
      const registration = `42/local-executor,17${JSON.stringify([
        'device:sync_capabilities',
        {
          plugin_sync: metadata,
          plugins: [],
          skills: [{ name: 'fixture' }],
          private: 'must-not-record'.repeat(12),
        },
      ])}`
      const frames =
        encoding === 'fragmented'
          ? [
              websocketFrame(registration.slice(0, 51), { final: false }),
              websocketFrame(registration.slice(51), { opcode: 0 }),
            ]
          : [websocketFrame(registration, { wide: encoding === 'wide' })]
      const ping = websocketFrame('keepalive', { opcode: 9 })
      const later = websocketFrame(
        '42/local-executor,18["device:sync_capabilities",{"scope":"plugins"}]'
      )
      // Split a frame header across TCP chunks, then coalesce its tail with later frames.
      upstream.write(frames[0].subarray(0, 1))
      upstream.write(Buffer.concat([frames[0].subarray(1), ping, ...frames.slice(1), later]))
      await until(() => gate.held, Boolean, 'Registration was not held', 2000)
      await until(
        () => Buffer.concat(chunks).length,
        size => size === ping.length + later.length,
        'Later frames were blocked',
        2000
      )
      assert.deepEqual(Buffer.concat(chunks), Buffer.concat([ping, later]))
      assert.deepEqual(gate.held, { scope: 'all', pluginSync: metadata })
      const deviceBytes = []
      upstream.on('data', chunk => deviceBytes.push(chunk))
      const unrelated = websocketFrame('43/local-executor,18[{"success":true}]', { masked: true })
      client.write(unrelated)
      await until(
        () => Buffer.concat(deviceBytes).length,
        size => size === unrelated.length,
        'Device ACK was blocked',
        2000
      )
      assert.equal(gate.acknowledgement, null)
      assert.deepEqual(Buffer.concat(deviceBytes), unrelated)
      gate.release()
      gate.release()
      await until(
        () => Buffer.concat(chunks).length,
        size =>
          size ===
          ping.length + later.length + frames.reduce((size, frame) => size + frame.length, 0),
        'Held frames were not released',
        2000
      )
      assert.deepEqual(Buffer.concat(chunks), Buffer.concat([ping, later, ...frames]))
      const acknowledgement = websocketFrame(
        `43/local-executor,17${JSON.stringify([
          {
            success: true,
            scope: 'all',
            plugin_sync: metadata,
            skills: [{ name: 'fixture', status: 'synced', private: 'must-not-record' }],
            credentials: 'must-not-record',
          },
        ])}`,
        { masked: true }
      )
      client.write(acknowledgement)
      await until(() => gate.acknowledgement, Boolean, 'Matching real ACK was not observed', 2000)
      await until(
        () => Buffer.concat(deviceBytes).length,
        size => size === unrelated.length + acknowledgement.length,
        'Matching ACK bytes were not forwarded',
        2000
      )
      assert.deepEqual(Buffer.concat(deviceBytes), Buffer.concat([unrelated, acknowledgement]))
      assert.deepEqual(gate.acknowledgement, {
        success: true,
        scope: 'all',
        pluginSync: metadata,
        skills: [{ name: 'fixture', status: 'synced' }],
        mcps: [],
      })
      assert.ok(!JSON.stringify([gate.held, gate.acknowledgement]).includes('must-not-record'))
      assert.equal(gate.error, undefined)
    }
  )
}

const extension = 'permessage-deflate; client_max_window_bits'
const capability = '421["device:sync_capabilities",{"scope":"plugin_delta","plugins":[]}]'

async function upgradedFixture(context, { gated = true } = {}) {
  const upstreamSockets = new Set()
  const receivedHeaders = []
  const server = createServer()
  server.on('upgrade', (incoming, socket) => {
    receivedHeaders.push(incoming.headers)
    upstreamSockets.add(socket)
    socket.once('close', () => upstreamSockets.delete(socket))
    const accept = createHash('sha1')
      .update(`${incoming.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    const extensions = incoming.headers['sec-websocket-extensions']
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        (extensions ? `Sec-WebSocket-Extensions: ${extensions}\r\n` : '') +
        '\r\n'
    )
    socket.write(websocketFrame(capability))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const proxy = await new TransportFaultProxy(`http://127.0.0.1:${server.address().port}`).start()
  const gate = gated ? proxy.holdNextCapabilitySync(() => true) : null
  let downstream
  context.onTestFinished(async () => {
    downstream?.destroy()
    await proxy.stop()
    for (const socket of upstreamSockets) socket.destroy()
    await new Promise((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve()))
    )
  })
  const handshake = request(`${proxy.url}/socket.io/?EIO=4&transport=websocket`, {
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      'Sec-WebSocket-Extensions': extension,
    },
  })
  const upgraded = new Promise((resolve, reject) => {
    handshake.once('error', reject)
    handshake.once('response', response => {
      response.resume()
      reject(new Error(`Expected a real WebSocket upgrade, received ${response.statusCode}`))
    })
    handshake.once('upgrade', (response, socket, head) => {
      downstream = socket
      const chunks = head.length ? [head] : []
      socket.on('data', chunk => chunks.push(chunk))
      resolve({ response, bytes: () => Buffer.concat(chunks) })
    })
  })
  handshake.end()
  return { ...(await upgraded), proxy, gate, receivedHeaders, upstreamSockets }
}

test('a capability gate negotiates uncompressed WebSocket traffic before reading frames', async context => {
  const connection = await upgradedFixture(context)
  await until(
    () => connection.gate.held,
    Boolean,
    'The real upstream capability frame never reached the gate'
  )
  assert.equal(connection.receivedHeaders[0]['sec-websocket-extensions'], undefined)
  assert.equal(connection.response.headers['sec-websocket-extensions'], undefined)
  assert.equal(connection.bytes().length, 0)
  assert.equal(connection.gate.error, undefined)
  connection.gate.release()
  await until(
    connection.bytes,
    bytes => bytes.equals(websocketFrame(capability)),
    'Releasing the gate changed or lost the real upstream frame'
  )
})

test('a discarded capability frame cannot be replayed by release', async context => {
  const connection = await upgradedFixture(context)
  await until(() => connection.gate.held, Boolean, 'No capability frame was held')
  connection.gate.discard()
  connection.gate.release()
  const marker = websocketFrame('42["device:notice",{}]')
  for (const socket of connection.upstreamSockets) socket.write(marker)
  await until(
    connection.bytes,
    bytes => bytes.length >= marker.length,
    'The live transport stopped forwarding after a dropped capability frame'
  )
  assert.deepEqual(connection.bytes(), marker)
  assert.equal(connection.gate.error, undefined)
})

test('ordinary fault proxy connections preserve WebSocket extension negotiation', async context => {
  const connection = await upgradedFixture(context, { gated: false })
  assert.equal(connection.receivedHeaders[0]['sec-websocket-extensions'], extension)
  assert.equal(connection.response.headers['sec-websocket-extensions'], extension)
  await until(
    connection.bytes,
    bytes => bytes.equals(websocketFrame(capability)),
    'The ordinary proxy changed the real upstream frame'
  )
})

test(
  'does not inject an idle disconnect between healthy package requests',
  { timeout: 15_000 },
  async t => {
    const { proxy, received } = await fixture(t)
    const socket = connect(new URL(proxy.url).port, '127.0.0.1')
    t.onTestFinished(() => socket.destroy())
    await once(socket, 'connect')
    let bytes = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      bytes += chunk
    })
    socket.write('GET /package.zip HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n')
    await until(
      () => bytes,
      text => text.includes('real-upstream-body'),
      'First package response missing'
    )

    // Observe beyond Node 24's default 5-second idle timeout and 1-second buffer.
    const idleOutcome = await new Promise(resolve => {
      const timer = setTimeout(() => resolve('open'), 6500)
      socket.once('close', () => {
        clearTimeout(timer)
        resolve('closed')
      })
    })
    assert.equal(
      idleOutcome,
      'open',
      'An unconfigured proxy idle timeout closed a healthy package connection'
    )
    socket.write('GET /package.zip HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
    await until(
      () => bytes.match(/real-upstream-body/g)?.length ?? 0,
      count => count === 2,
      'Second package response missing'
    )
    assert.equal(received.length, 2)
    assert.ok(proxy.requests.every(entry => entry.fault === null && entry.delivered))
  }
)

for (const ack of [
  { success: false, error: 'invalid payload' },
  { error: 'Invalid payload: device_id must not be empty' },
])
  test(
    'registration fault changes only the ID and observes the real upstream ACK ' +
      JSON.stringify(ack),
    async t => {
      const { proxy } = await fixture(t)
      const fault = proxy.rejectDeviceRegistration()
      const frames = []
      const output = { push: frame => frames.push(frame) }
      const original = [
        'device:register',
        { device_id: 'normal-id', name: 'test', runtime_instance_id: 'keep-binding' },
      ]
      assert.equal(fault.rewrite(`42/local-executor,23${JSON.stringify(original)}`, output), true)
      const frame = frames[0]
      const wide = (frame[1] & 127) === 126
      const offset = wide ? 4 : 2
      const mask = frame.subarray(offset, offset + 4)
      const payload = Buffer.from(frame.subarray(offset + 4))
      for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4]
      assert.equal(
        payload.toString(),
        `42/local-executor,23${JSON.stringify(['device:register', { ...original[1], device_id: '' }])}`
      )
      assert.equal(fault.submitted, 1)
      assert.equal(fault.rejected, 0, 'Sending a fault is not evidence that Backend rejected it')
      assert.equal(fault.rewrite('42/local-executor,24["plugin.auth.execute",{}]', output), false)
      fault.observe('43/local-executor,99[{"error":"Invalid payload: unrelated request"}]')
      assert.equal(fault.rejected, 0, 'Unrelated rejection is not registration evidence')
      fault.observe(`43/local-executor,23${JSON.stringify([ack])}`)
      assert.equal(fault.rejected, 1)
      assert.ok(!JSON.stringify(fault).includes('keep-binding'))
    }
  )
