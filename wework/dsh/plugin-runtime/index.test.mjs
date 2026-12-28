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

test('managed plugins follow local choices per server and account across upgrades', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const values = new Map()
  const session = {
    owner: 'first',
    userId: 1,
    apiBaseUrl: 'https://example.org/api',
    token: 'test',
  }
  ctx.provide('weworkDesktop', {
    preferences: {
      get: async () => ({
        cloudConnection: { apiBaseUrl: session.apiBaseUrl, user: { id: session.userId } },
      }),
    },
    secureStorage: { get: key => values.get(key), set: (key, value) => values.set(key, value) },
  })
  const host = `export function apply(ctx, {userId,version}) {
    ctx.effect(() => ctx.reflect.provide('sampleModule', { userId,version }), 'sample')
  }`
  const bundle = {
    id: 'sample',
    version: '1.0.0',
    host,
    client: 'export function apply() {}',
    enabled_by_default: false,
  }
  let plugins = [bundle]
  let methods
  registerManagedPlugins(
    ctx,
    {
      register(_, entry) {
        methods = entry.methods
      },
    },
    async (url, options) => {
      assert.equal(url.origin, new URL(session.apiBaseUrl).origin)
      assert.equal(options.redirect, 'error')
      return Response.json({ user_id: session.userId, plugins, revision: 'test' })
    }
  )
  const sync = change => methods.sync({ ...session, change })
  await assert.rejects(methods.sync({ ...session, plugins }), /Invalid session/)
  await assert.rejects(
    methods.sync({ ...session, apiBaseUrl: 'https://other.example' }),
    /Invalid account/
  )
  assert.deepEqual((await sync()).clients, [])
  assert.equal(ctx.get('sampleModule'), undefined)
  assert.equal((await sync({ id: 'sample', enabled: true })).clients.length, 1)
  assert.equal(ctx.get('sampleModule').userId, 1)
  bundle.version = '2.0.0'
  await sync()
  assert.equal(ctx.get('sampleModule').version, '2.0.0')
  await sync({ id: 'sample', enabled: false })
  bundle.enabled_by_default = true
  assert.deepEqual((await sync()).clients, [])
  assert.equal(ctx.get('sampleModule'), undefined)
  session.userId = 2
  session.owner = 'second'
  await sync()
  await methods.release({ owner: 'first' })
  assert.equal(ctx.get('sampleModule').userId, 2)
  plugins = null
  assert.equal(await sync(), null)
  const remaining = { ...bundle, id: 'remaining' }
  plugins = [remaining]
  const revoked = await sync({ id: 'sample', enabled: false })
  assert.deepEqual(revoked.items, [{ id: 'remaining', version: '2.0.0', enabled: true }])
  assert.equal(await sync({ id: 'sample', enabled: false }), null)
  assert.equal(ctx.get('sampleModule').userId, 2)
  await methods.release({ owner: session.owner })
  assert.equal(ctx.get('sampleModule'), undefined)
  await sync({ id: 'sample', enabled: false })
  assert.equal(ctx.get('sampleModule').userId, 2)
  plugins = [bundle]
  assert.equal((await sync()).items[0].enabled, true)
  plugins = []
  await sync()
  assert.equal(ctx.get('sampleModule'), undefined)
  plugins = [bundle, bundle]
  await assert.rejects(sync(), /Invalid managed plugin/)
})
