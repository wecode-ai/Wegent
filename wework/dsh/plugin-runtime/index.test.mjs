import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { registerManagedPlugins } from './managed-plugins.js'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import test from 'node:test'
import { apply, BASE_PATH, handleRpc } from './index.js'
import { createRequestSecurity } from '../electron-host/request-security.js'

const weworkRequestSecurity = createRequestSecurity(
  {
    requestRejection: req => (req.headers.cookie === 'test-session=valid' ? undefined : 401),
  },
  3000
)

test('registers lifecycle-scoped plugin backend methods', async () => {
  let provided
  let ownerCleanup
  let runtimeCleanup
  let route
  const ctx = {
    weworkRequestSecurity,
    effect(factory) {
      runtimeCleanup = factory()
    },
    reflect: {
      provide(name, service) {
        assert.equal(name, 'weworkPluginRuntime')
        provided = service
        return () => undefined
      },
    },
    webServer: {
      register(value) {
        route = value
        return () => undefined
      },
    },
  }
  const owner = {
    effect(factory) {
      ownerCleanup = factory()
    },
  }

  apply(ctx)
  provided.register(owner, {
    id: 'quality-guardian',
    methods: {
      scan: params => ({ cwd: params.cwd, issues: 3 }),
    },
  })

  assert.equal(route.path, BASE_PATH)
  const response = await invoke(route.handler, {
    plugin: 'quality-guardian',
    method: 'scan',
    params: { cwd: '/workspace' },
  })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, {
    ok: true,
    result: { cwd: '/workspace', issues: 3 },
  })

  ownerCleanup()
  const missing = await invoke(route.handler, {
    plugin: 'quality-guardian',
    method: 'scan',
    params: { cwd: '/workspace' },
  })
  assert.equal(missing.status, 404)
  runtimeCleanup()
})

test('rejects duplicate backends and invalid methods', () => {
  let provided
  const owner = { effect() {} }
  apply({
    weworkRequestSecurity,
    effect(factory) {
      factory()
    },
    reflect: {
      provide(_name, service) {
        provided = service
        return () => undefined
      },
    },
    webServer: {
      register() {
        return () => undefined
      },
    },
  })
  provided.register(owner, { id: 'plugin-a', methods: { run: () => null } })
  assert.throws(
    () => provided.register(owner, { id: 'plugin-a', methods: { run: () => null } }),
    /already registered/
  )
  assert.throws(
    () => provided.register(owner, { id: 'plugin-b', methods: { 'bad method': () => null } }),
    /must match/
  )
})

test('rejects non-loopback requests', async () => {
  const response = createResponse()
  const request = Readable.from([JSON.stringify({ plugin: 'a', method: 'b', params: {} })])
  request.method = 'POST'
  request.headers = {}
  request.socket = { remoteAddress: '10.0.0.8' }

  await weworkRequestSecurity.wrap((req, res) => handleRpc(req, res, async () => null))(
    request,
    response
  )
  assert.equal(response.status, 403)
})

async function invoke(handler, body) {
  const response = createResponse()
  const request = Readable.from([JSON.stringify(body)])
  request.method = 'POST'
  request.headers = {
    host: '127.0.0.1:3000',
    origin: 'http://127.0.0.1:3000',
    cookie: 'test-session=valid',
  }
  request.socket = { remoteAddress: '127.0.0.1' }
  await handler(request, response)
  return response
}

function createResponse() {
  return Object.assign(new EventEmitter(), {
    body: null,
    status: null,
    writeHead(status) {
      this.status = status
      this.statusCode = status
      this.headersSent = true
    },
    end(body) {
      this.body = body ? JSON.parse(body) : null
      this.writableEnded = true
      this.emit('finish')
    },
  })
}

test('managed modules bind both sources and release only their own session', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const host = `export function apply(ctx, {userId}) {
    ctx.effect(() => ctx.reflect.provide('sampleModule', { userId }), 'sample')
  }`
  const client = 'export function apply() {}'
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const id = 'sample'
  const version = '1.0.0'
  const payload = Buffer.from(JSON.stringify([id, version, host, client]))
  const bundle = {
    id,
    version,
    host,
    client,
    signature: sign(null, payload, privateKey).toString('base64'),
  }
  const pin = createHash('sha256').update(payload).digest('hex')
  let methods
  registerManagedPlugins(
    ctx,
    {
      register(_, entry) {
        methods = entry.methods
      },
    },
    new Map([[id, publicKey.export({ type: 'spki', format: 'pem' })]])
  )
  const session = { owner: 'first', userId: 1, apiBaseUrl: 'https://example.org/api' }
  await assert.rejects(
    methods.sync({ ...session, plugins: [{ ...bundle, client: 'changed' }] }),
    /Untrusted/
  )
  for (const change of [
    { version: '2.0.0' },
    { id: 'unknown' },
    { host: host + ' ' },
    { signature: '' },
  ]) {
    await assert.rejects(
      methods.sync({ ...session, plugins: [{ ...bundle, ...change }] }),
      /Untrusted/
    )
  }
  assert.equal(ctx.get('sampleModule'), undefined)
  assert.deepEqual(await methods.sync({ ...session, plugins: [bundle] }), [pin])
  assert.equal(ctx.get('sampleModule').userId, 1)
  await methods.sync({ ...session, owner: 'second', userId: 2, plugins: [bundle] })
  await methods.release(session)
  assert.equal(ctx.get('sampleModule').userId, 2)
  assert.equal(await methods.renew(session), false)
  await methods.sync({ ...session, owner: 'second', userId: 2, plugins: [] })
  assert.equal(ctx.get('sampleModule'), undefined)
})
