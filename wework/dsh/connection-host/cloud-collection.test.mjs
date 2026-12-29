import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { cp, mkdir, mkdtemp, readFile, symlink, writeFile, rm, stat, watch } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { ExecutorRuntimeClient } from '../executor-runtime/executor-runtime-client.js'

test('the DSH host collects through the registered provider and commits with one scoped source lease', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cloud-connection-host-'))
  // Core packages are installed by the managed DSH profile, not the pnpm workspace.
  const packages = join(root, 'node_modules', '@wegent')
  const directoryLink = process.platform === 'win32' ? 'junction' : 'dir'
  await mkdir(packages, { recursive: true })
  const packageRoot = join(packages, 'dsh-connection-host')
  await cp(fileURLToPath(new URL('.', import.meta.url)), packageRoot, { recursive: true })
  for (const name of ['plugin-runtime', 'executor-runtime'])
    await symlink(
      fileURLToPath(new URL(`../${name}`, import.meta.url)),
      join(packages, `dsh-${name}`),
      directoryLink
    )
  await symlink(
    dirname(createRequire(import.meta.url).resolve('semver/package.json')),
    join(root, 'node_modules', 'semver'),
    directoryLink
  )
  const { apply, BASE_PATH } = await import(pathToFileURL(join(packageRoot, 'index.js')))
  const { temporaryProviderPrefix } = await import(
    pathToFileURL(join(packageRoot, 'scoped-packages.js'))
  )
  const calls = []
  const cleanups = []
  let host
  let service
  let handler
  let stops = 0
  let owner = 'a'.repeat(64)
  const home = join(root, 'temporary-provider-home')
  const temporaryRoot = join(home, 'package')
  const restoredScope = 'assistant:7:releases'
  const restoredDigest = '3'.repeat(64)
  let retainedApproval = true
  const approvalOpened = Promise.withResolvers()
  const approvalDecision = Promise.withResolvers()
  const accountRoot = join(root, 'account-provider')
  const accountKey = 'wework-connection-npm-release@wework-personal'
  const accountDigest = `sha256:${'4'.repeat(64)}`
  let desiredDigest = accountDigest
  let distributed = false
  let inventoryUnavailable = false
  let inventoryRead
  let packageRead
  const managedRoot = join(root, 'managed-documents')
  const managedKey = '@test/documents'
  const managedDigest = `sha256:${'6'.repeat(64)}`
  let managedEnabled = false
  const source = {
    providerId: '@test/documents/document',
    profile: 'account',
    kind: 'document',
    id: 'release',
    name: 'Release',
    enabledAfter: '2026-11-15T00:00:00Z',
  }
  const backend = createServer(async (req, res) => {
    assert.equal(req.url, '/api/runtime-observations/collector')
    assert.equal(req.headers.authorization, 'Bearer scoped-source-token')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    calls.push(body)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify(
        body.action === 'read_lease'
          ? {
              ownerId: 7,
              observation: {
                id: 'source',
                source,
                checkpoint: { cursor: 40 },
                lease: { id: 'lease', forceVersion: 0 },
                collectedForceVersion: 0,
              },
            }
          : { accepted: true, sequence: 1 }
      )
    )
  })
  const server = createServer((req, res) => handler(req, res))
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const original = ExecutorRuntimeClient.fromEnvironment
  const previousOwner = process.env.WEWORK_CONNECTION_OWNER_ID
  process.env.WEWORK_CONNECTION_OWNER_ID = '7'
  ExecutorRuntimeClient.fromEnvironment = () => ({
    start: async () => {},
    stop: async () => {
      stops++
    },
    request: async (method, params) => {
      if (method === 'runtime.connections.managedPackages') {
        if (params.accountOnly) return { accountKey: owner }
        assert.equal(params.ownerId, 7)
        if (params.authorizeOnly) {
          return {
            accountKey: owner,
            authorized:
              managedEnabled && params.key === managedKey && params.checksum === managedDigest,
          }
        }
        if (params.key) {
          assert.deepEqual(params, { key: managedKey, checksum: managedDigest, ownerId: 7 })
          return { root: managedRoot, accountKey: owner }
        }
        return {
          accountKey: owner,
          revision: managedEnabled ? 'rev-managed' : null,
          items: managedEnabled
            ? [{ key: managedKey, checksum: managedDigest, version: '0.2.0' }]
            : [],
        }
      }
      if (method === 'runtime.connections.packages') {
        if (params.accountOnly) return { accountKey: owner }
        assert.equal(params.ownerId, 7)
        if (inventoryUnavailable) throw new Error('Account inventory unavailable')
        if (params.authorizeOnly)
          return {
            accountKey: owner,
            authorized:
              distributed && params.key === accountKey && params.checksum === desiredDigest,
          }
        if (params.key) {
          assert.deepEqual(params, { key: accountKey, checksum: desiredDigest, ownerId: 7 })
          if (params.checksum !== accountDigest) throw new Error('Replacement package unavailable')
          assert.ok(distributed)
          if (packageRead) {
            packageRead.entered.resolve()
            await packageRead.release.promise
          }
          return { root: accountRoot, accountKey: owner }
        }
        if (inventoryRead) {
          inventoryRead.entered.resolve()
          await inventoryRead.release.promise
        }
        return {
          items: distributed ? [{ key: accountKey, checksum: desiredDigest }] : [],
          accountKey: owner,
        }
      }
      assert.equal(
        method,
        'runtime.connections.host',
        'Collection must not invoke a model or task RPC'
      )
      host = params
      return { success: true }
    },
  })
  const ctx = {
    get(name) {
      if (name !== 'weworkDesktop') return undefined
      return {
        runtime: {
          approveTemporaryConnection: async (source, scope, account) => {
            assert.equal(scope, 'task:release')
            assert.equal(source, temporaryRoot)
            assert.equal(account, owner)
            approvalOpened.resolve()
            await approvalDecision.promise
            return { root: temporaryRoot, home, sha256: '2'.repeat(64) }
          },
          async temporaryConnectionApproval(action, scope, digest) {
            if (action === 'list')
              return scope === restoredScope && retainedApproval ? [restoredDigest] : []
            assert.equal(scope, restoredScope)
            assert.equal(digest, restoredDigest)
            if (action === 'revoke') retainedApproval = false
            else {
              assert.equal(action, 'restore')
              const restoredHome = await mkdtemp(join(root, 'restored-provider-home-'))
              const restoredRoot = join(restoredHome, 'package')
              await cp(accountRoot, restoredRoot, { recursive: true })
              return { root: restoredRoot, home: restoredHome, sha256: restoredDigest }
            }
          },
        },
      }
    },
    profileContext: { dir: root, name: 'isolated-connections' },
    effect: fn => {
      const dispose = fn()
      if (dispose) cleanups.push(dispose)
    },
    reflect: {
      provide: (name, value) => {
        assert.equal(name, 'weworkConnections')
        service = value
        return () => {}
      },
    },
    webServer: {
      port: server.address().port,
      register: descriptor => {
        assert.equal(descriptor.path, BASE_PATH)
        handler = descriptor.handler
        return () => {}
      },
    },
  }
  try {
    await apply(ctx)
    const manifest = join(root, 'package.json')
    await writeFile(
      manifest,
      JSON.stringify({
        name: '@test/documents',
        wework: {
          connections: {
            apiVersion: 1,
            dependencies: {},
            providers: [
              {
                id: 'document',
                displayName: 'Documents',
                uses: [],
                resourceKinds: ['document'],
                resourceLabels: { document: 'Document' },
                collectionModes: ['poll'],
                eventTypes: ['document.updated'],
                versionedEventTypes: [],
              },
            ],
          },
        },
      })
    )
    await service.register(ctx, pathToFileURL(manifest), {
      document: {
        check: async () => ({ status: 'ready' }),
        listResources: async () => ({ items: [source] }),
        validate: async (_ctx, value) => value,
        initialize: async () => ({ cursor: 40 }),
        collect: async (_ctx, input) => {
          assert.deepEqual(input.source, source)
          assert.deepEqual(input.checkpoint, { cursor: 40 })
          return {
            events: [
              {
                id: 'event-41',
                text: 'Document changed',
                eventType: 'document.updated',
                at: '2026-11-15T00:00:01Z',
              },
            ],
            nextCheckpoint: { cursor: 41 },
            hasMore: false,
          }
        },
      },
    })
    const validate = async input => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${BASE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${host.token}` },
        body: JSON.stringify({ method: 'validateManifest', input }),
      })
      return response.json()
    }
    const example = new URL(
      '../../resources/bundled-plugins/wework-personal/plugins/wework-runtime/skills/connection-provider/assets/npm-release/package.json',
      import.meta.url
    )
    const candidate = JSON.parse(await readFile(example, 'utf8'))
    assert.deepEqual(await validate(candidate), {
      ok: true,
      result: { providerIds: ['wework-connection-npm-release/release'] },
    })
    candidate.wework.connections.providers[0].uses = ['missing']
    assert.equal((await validate(candidate)).error.code, 'invalid_connection')
    await mkdir(home)
    await cp(
      new URL(
        '../../resources/bundled-plugins/wework-personal/plugins/wework-runtime/skills/connection-provider/assets/npm-release/',
        import.meta.url
      ),
      temporaryRoot,
      { recursive: true }
    )
    await cp(temporaryRoot, accountRoot, { recursive: true })
    const call = async (method, scope, providerId, input, signal) => {
      const reply = await fetch(`http://127.0.0.1:${server.address().port}${BASE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${host.token}` },
        body: JSON.stringify({ method, scope, providerId, input }),
        signal,
      })
      return reply.json()
    }
    const pendingApproval = call('stageTemporary', 'task:release', null, { source: temporaryRoot })
    await approvalOpened.promise
    try {
      const catalog = await call('catalog', 'task:release', null, {}, AbortSignal.timeout(2000))
      assert.ok(catalog.result.items.some(item => item.id === source.providerId))
    } finally {
      approvalDecision.resolve()
      await pendingApproval
    }
    const scoped = await pendingApproval
    assert.equal(scoped.ok, true, JSON.stringify(scoped))
    const [temporaryId] = scoped.result.providerIds
    distributed = true
    const accountId = 'wework-connection-npm-release/release'
    packageRead = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
    const opening = call('check', undefined, accountId, {}, AbortSignal.timeout(5000))
    await packageRead.entered.promise
    distributed = false
    packageRead.release.resolve()
    packageRead = undefined
    assert.equal((await opening).error.code, 'connection_unavailable')
    distributed = true
    assert.deepEqual(await call('check', undefined, accountId, {}), {
      ok: true,
      result: { status: 'ready' },
    })
    for (const scope of ['task:release', 'task:other', restoredScope]) {
      const items = (await call('catalog', scope)).result.items
      assert.ok(items.some(item => item.id === accountId && item.availability.status === 'ready'))
    }
    inventoryUnavailable = true
    assert.equal((await call('check', undefined, accountId, {})).ok, false)
    inventoryUnavailable = false
    assert.equal((await call('check', undefined, accountId, {})).result.status, 'ready')
    inventoryRead = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
    try {
      await call('catalog', 'task:release')
      await inventoryRead.entered.promise
      // Revocation is checked even while the background inventory is still pending.
      desiredDigest = `sha256:${'5'.repeat(64)}`
      const rejected = await call('check', undefined, accountId, {}, AbortSignal.timeout(2000))
      assert.equal(rejected.error.code, 'connection_unavailable')
    } finally {
      inventoryRead.release.resolve()
      inventoryRead = undefined
    }
    distributed = false
    assert.equal((await call('check', undefined, accountId, {})).ok, false)
    assert.ok(
      !(await call('catalog', 'task:release')).result.items.some(item => item.id === accountId)
    )
    assert.ok(
      (await call('catalog', 'task:release')).result.items.some(item => item.id === temporaryId)
    )
    assert.ok(
      !(await call('catalog', 'task:other')).result.items.some(item => item.id === temporaryId)
    )
    assert.equal(
      (await call('listResources', 'task:other', temporaryId, {})).error.code,
      'connection_unavailable'
    )
    const originalOwner = owner
    const cleanupEvents = watch(root, { signal: AbortSignal.timeout(5000) })
    const cleanupEvent = cleanupEvents.next()
    owner = 'b'.repeat(64)
    assert.equal(
      (await call('check', 'task:release', temporaryId, {})).error.code,
      'connection_unavailable'
    )
    assert.ok(
      !(await call('catalog', 'task:release')).result.items.some(item => item.id === temporaryId)
    )
    try {
      for (let event = await cleanupEvent; !event.done; event = await cleanupEvents.next()) {
        try {
          await stat(home)
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
          break
        }
      }
      await assert.rejects(stat(home), { code: 'ENOENT' })
    } finally {
      await cleanupEvents.return()
    }
    owner = originalOwner
    const restoredId =
      temporaryProviderPrefix(`${owner}:${restoredScope}`, restoredDigest) + accountId
    assert.equal((await call('check', restoredScope, restoredId, {})).ok, true)
    const restored = (await call('catalog', restoredScope)).result.items.find(item =>
      item.id.startsWith('temporary-connection:')
    )
    assert.ok(restored)
    assert.notEqual(restored.id, temporaryId)
    assert.equal((await call('stopTemporary', restoredScope, restored.id)).result.stopped, true)
    assert.equal(retainedApproval, false)
    assert.ok(
      !(await call('catalog', restoredScope)).result.items.some(item => item.id === restored.id)
    )
    const response = await fetch(`http://127.0.0.1:${server.address().port}${BASE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${host.token}` },
      body: JSON.stringify({
        method: 'collectCloudObservation',
        input: {
          backendUrl: `http://127.0.0.1:${backend.address().port}`,
          collectorToken: 'scoped-source-token',
          expectedOwnerId: 7,
        },
      }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, result: { accepted: true, sequence: 1 } })
    assert.deepEqual(
      calls.map(call => call.action),
      ['read_lease', 'commit']
    )
    assert.deepEqual(calls[1].page.nextCheckpoint, { cursor: 41 })
    assert.equal(calls[1].page.events[0].id, 'event-41')
    const foreign = await fetch(`http://127.0.0.1:${server.address().port}${BASE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${host.token}` },
      body: JSON.stringify({
        method: 'collectCloudObservation',
        input: {
          backendUrl: `http://127.0.0.1:${backend.address().port}`,
          collectorToken: 'another-owner-token',
          expectedOwnerId: 8,
        },
      }),
    })
    assert.equal((await foreign.json()).error.code, 'observation_owner_changed')
    assert.equal(
      calls.length,
      2,
      'A running owner service must reject another account before reading its lease'
    )
    for (const emailInput of [{ action: 'list' }, { action: 'list', expectedOwnerId: 8 }]) {
      const deniedEmail = await fetch(`http://127.0.0.1:${server.address().port}${BASE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${host.token}` },
        body: JSON.stringify({
          method: 'manageEmailAccounts',
          providerId: '@wegent/dsh-connection-runtime/email',
          input: emailInput,
        }),
      })
      assert.equal((await deniedEmail.json()).error.code, 'observation_owner_changed')
    }

    // Managed packages override static registry providers for device catalog, check, and cloud collection.
    await mkdir(managedRoot, { recursive: true })
    await writeFile(
      join(managedRoot, 'package.json'),
      JSON.stringify({
        name: '@test/documents',
        version: '0.2.0',
        type: 'module',
        main: 'index.js',
        wework: {
          connections: {
            apiVersion: 1,
            dependencies: {},
            providers: [
              {
                id: 'document',
                displayName: 'Managed Documents',
                uses: [],
                resourceKinds: ['document'],
                resourceLabels: { document: 'Document' },
                collectionModes: ['poll'],
                eventTypes: ['document.updated'],
                versionedEventTypes: [],
              },
            ],
          },
        },
      })
    )
    await writeFile(
      join(managedRoot, 'index.js'),
      `export async function apply(ctx) {
  await ctx.weworkConnections.register(ctx, new URL('./package.json', import.meta.url), {
    document: {
      check: async () => ({ status: 'ready', accountName: 'managed-override' }),
      listResources: async () => ({ items: [] }),
      validate: async (_ctx, value) => value,
      initialize: async () => ({ cursor: 40 }),
      collect: async () => ({
        events: [
          {
            id: 'managed-event-42',
            text: 'Managed override event',
            eventType: 'document.updated',
            at: '2026-11-15T00:00:02Z',
          },
        ],
        nextCheckpoint: { cursor: 42 },
        hasMore: false,
      }),
    },
  })
}
`
    )
    managedEnabled = true
    const deviceCatalog = await call('catalog', undefined, null, { catalogSource: 'device' })
    const managedEntries = deviceCatalog.result.items.filter(item => item.id === source.providerId)
    assert.equal(managedEntries.length, 1)
    assert.equal(managedEntries[0].displayName, 'Managed Documents')
    assert.equal(managedEntries[0].availability.accountName, 'managed-override')
    const managedCheck = await call('check', undefined, source.providerId, {})
    assert.deepEqual(managedCheck, {
      ok: true,
      result: { status: 'ready', accountName: 'managed-override' },
    })
    const managedCloud = await fetch(`http://127.0.0.1:${server.address().port}${BASE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${host.token}` },
      body: JSON.stringify({
        method: 'collectCloudObservation',
        input: {
          backendUrl: `http://127.0.0.1:${backend.address().port}`,
          collectorToken: 'scoped-source-token',
          expectedOwnerId: 7,
        },
      }),
    })
    assert.equal(managedCloud.status, 200)
    assert.equal(calls.at(-1).page.events[0].id, 'managed-event-42')
    assert.deepEqual(calls.at(-1).page.nextCheckpoint, { cursor: 42 })
  } finally {
    for (const dispose of cleanups.reverse()) dispose()
    ExecutorRuntimeClient.fromEnvironment = original
    if (previousOwner === undefined) delete process.env.WEWORK_CONNECTION_OWNER_ID
    else process.env.WEWORK_CONNECTION_OWNER_ID = previousOwner
    await Promise.all([
      new Promise(resolve => server.close(resolve)),
      new Promise(resolve => backend.close(resolve)),
    ])
    await rm(root, { recursive: true, force: true })
  }
  assert.equal(stops, 1)
})
