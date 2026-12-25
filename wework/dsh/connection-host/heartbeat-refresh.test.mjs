import assert from 'node:assert/strict'
import test from 'node:test'
import { Readable } from 'node:stream'
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ExecutorRuntimeClient } from '../executor-runtime/executor-runtime-client.js'

async function loadIsolatedConnectionHost(root) {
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
  const hostModule = await import(pathToFileURL(join(packageRoot, 'index.js')))
  const accountPackagesModule = await import(
    pathToFileURL(join(packageRoot, 'account-packages.js'))
  )
  return { ...hostModule, ...accountPackagesModule }
}

async function writeManagedFixture(dir, displayName, { failOnApply = false } = {}) {
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({
      name: '@test/heartbeat-managed',
      version: '0.1.0',
      type: 'module',
      main: 'index.js',
      wework: {
        connections: {
          apiVersion: 1,
          dependencies: {},
          providers: [
            {
              id: 'item',
              displayName,
              uses: [],
              resourceKinds: ['item'],
              resourceLabels: { item: 'Item' },
              collectionModes: ['poll'],
              eventTypes: ['item.updated'],
              versionedEventTypes: [],
            },
          ],
        },
      },
    })
  )
  await writeFile(
    join(dir, 'index.js'),
    failOnApply
      ? `export async function apply() {
  throw new Error('transient managed worker startup failure')
}
`
      : `export async function apply(ctx) {
  await ctx.weworkConnections.register(ctx, new URL('./package.json', import.meta.url), {
    item: {
      check: async () => ({ status: 'ready', accountName: ${JSON.stringify(displayName)} }),
      listResources: async () => ({ items: [] }),
      validate: async (_ctx, value) => value,
      initialize: async () => ({}),
      collect: async () => ({ events: [], nextCheckpoint: {}, hasMore: false }),
    },
  })
}
`
  )
}

async function invokeHandler(handler, token, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  req.method = 'POST'
  req.headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  }
  req.socket = { remoteAddress: '127.0.0.1' }
  let payload = ''
  const finished = Promise.withResolvers()
  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(status) {
      this.statusCode = status
      this.headersSent = true
    },
    end(chunk = '') {
      payload += String(chunk)
      this.writableEnded = true
      finished.resolve()
    },
    destroy() {
      this.destroyed = true
      finished.resolve()
    },
  }
  await handler(req, res)
  await finished.promise
  return JSON.parse(payload)
}

async function flushMicrotasks() {
  for (let index = 0; index < 3; index++) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

test('createAccountPackages reconciles with one inventory RPC and caches unchanged fingerprints', async () => {
  const root = await mkdtemp(join(tmpdir(), 'account-packages-fingerprint-'))
  try {
    const { createAccountPackages } = await loadIsolatedConnectionHost(root)
    const managedDirV1 = join(root, 'pkg-v1')
    const managedDirV2 = join(root, 'pkg-v2')
    await writeManagedFixture(managedDirV1, 'Managed V1')
    await writeManagedFixture(managedDirV2, 'Managed V2')

    const calls = []
    let revision = 'rev-1'
    let checksum = `sha256:${'1'.repeat(64)}`
    let pkgRoot = managedDirV1

    const packages = createAccountPackages(
      async payload => {
        calls.push(payload)
        if (payload.authorizeOnly) {
          return { accountKey: 'acct-1', authorized: payload.checksum === checksum }
        }
        if (payload.key) {
          return { accountKey: 'acct-1', root: pkgRoot }
        }
        return {
          accountKey: 'acct-1',
          revision,
          items: [{ key: '@test/heartbeat-managed', checksum, version: '0.1.0' }],
        }
      },
      { scope: 'managed', allowEmptyOwner: true }
    )
    try {
      const first = await packages.refresh()
      assert.equal(first.changed, true)
      assert.equal(first.complete, true)
      assert.equal(packages.needsRetry(), false)
      assert.equal(packages.hasDeadWorker(), false)
      // Must NOT issue a separate { accountOnly: true } RPC before {}.
      assert.equal(
        calls.filter(entry => entry.accountOnly).length,
        0,
        'reconcile must not issue a redundant accountOnly RPC'
      )
      assert.equal(calls.filter(entry => !entry.key && !entry.authorizeOnly).length, 1)

      const second = await packages.refresh()
      assert.equal(second.changed, false)
      assert.equal(second.complete, true)
      assert.equal(
        calls.filter(entry => entry.key && !entry.authorizeOnly).length,
        1,
        'unchanged fingerprint must not re-prepare worker packages'
      )

      // Actual state change reloads cleanly.
      revision = 'rev-2'
      checksum = `sha256:${'2'.repeat(64)}`
      pkgRoot = managedDirV2
      const third = await packages.refresh()
      assert.equal(third.changed, true)
      assert.equal(third.complete, true)
      const catalog = await packages.catalog({ providerId: '@test/heartbeat-managed/item' })
      assert.equal(catalog[0].displayName, 'Managed V2')
    } finally {
      await packages.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('steady-state 5s heartbeat avoids redundant inventory RPCs and deduplicates initial catalog refresh', async t => {
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-refresh-'))
  const originalFromEnvironment = ExecutorRuntimeClient.fromEnvironment
  const cleanups = []
  try {
    const { apply, BASE_PATH } = await loadIsolatedConnectionHost(root)
    const managedDir = join(root, 'managed-v1')
    await writeManagedFixture(managedDir, 'Managed Hot Reload')
    const managedKey = '@test/heartbeat-managed'
    const managedChecksum = `sha256:${'9'.repeat(64)}`
    let managedEnabled = false
    let managedRevision = 'rev-0'
    let accountRevision = 'acc-0'
    let includeHeartbeatRevisions = true
    let hostToken
    let handler
    const reloadedAuthorized = Promise.withResolvers()

    const rpcCounts = {
      hostPoll: 0,
      managedList: 0,
      managedAccountOnly: 0,
      accountList: 0,
      accountAccountOnly: 0,
    }

    ExecutorRuntimeClient.fromEnvironment = () => ({
      description: 'mock-transport-1',
      start: async () => {},
      stop: async () => {},
      request: async (method, params) => {
        if (method === 'runtime.connections.host') {
          hostToken = params.token
          if (params.poll) rpcCounts.hostPoll++
          return includeHeartbeatRevisions
            ? {
                success: true,
                accountKey: 'acct-1',
                managedRevision,
                accountRevision,
              }
            : { success: true }
        }
        if (method === 'runtime.connections.managedPackages') {
          if (params.accountOnly) {
            rpcCounts.managedAccountOnly++
            return { accountKey: 'acct-1' }
          }
          if (params.authorizeOnly) {
            const authorized = managedEnabled && params.checksum === managedChecksum
            if (authorized) reloadedAuthorized.resolve()
            return {
              accountKey: 'acct-1',
              authorized,
            }
          }
          if (params.key) {
            return { accountKey: 'acct-1', root: managedDir }
          }
          rpcCounts.managedList++
          return {
            accountKey: 'acct-1',
            revision: managedRevision,
            items: managedEnabled
              ? [{ key: managedKey, checksum: managedChecksum, version: '0.1.0' }]
              : [],
          }
        }
        if (method === 'runtime.connections.packages') {
          if (params.accountOnly) {
            rpcCounts.accountAccountOnly++
            return { accountKey: 'acct-1' }
          }
          rpcCounts.accountList++
          return { accountKey: 'acct-1', revision: accountRevision, items: [] }
        }
        throw new Error(`Unexpected RPC ${method}`)
      },
    })

    const ctx = {
      get: () => undefined,
      profileContext: { dir: root, name: 'isolated-heartbeat' },
      effect: fn => {
        const dispose = fn()
        if (dispose) cleanups.push(dispose)
      },
      reflect: { provide: () => () => {} },
      webServer: {
        port: 43210,
        register: descriptor => {
          assert.equal(descriptor.path, BASE_PATH)
          handler = descriptor.handler
          return () => {}
        },
      },
    }

    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 })
    await apply(ctx)
    await flushMicrotasks()
    assert.ok(hostToken, 'initial heartbeat must publish host token')
    assert.equal(rpcCounts.hostPoll, 1)
    assert.equal(
      rpcCounts.managedAccountOnly,
      0,
      'heartbeat refresh must not issue accountOnly RPC'
    )
    assert.equal(
      rpcCounts.accountAccountOnly,
      0,
      'heartbeat refresh must not issue accountOnly RPC'
    )
    assert.equal(rpcCounts.managedList, 1)
    assert.equal(rpcCounts.accountList, 1)

    // First catalog immediately after startup must not trigger a duplicate managed refresh.
    const firstCatalog = await invokeHandler(handler, hostToken, {
      method: 'catalog',
      input: {},
    })
    assert.equal(firstCatalog.ok, true)
    await flushMicrotasks()

    assert.equal(
      rpcCounts.managedList,
      1,
      'startup + first catalog must not duplicate managed refresh'
    )
    const managedAccountOnlyAfterCatalog = rpcCounts.managedAccountOnly
    const accountAccountOnlyAfterCatalog = rpcCounts.accountAccountOnly
    const accountListAfterCatalog = rpcCounts.accountList

    // Advance across 6 steady-state 5s heartbeats (30s) with unchanged revisions: ZERO inventory RPCs.
    for (let tick = 0; tick < 6; tick++) {
      t.mock.timers.tick(5_000)
      await flushMicrotasks()
    }
    assert.equal(rpcCounts.hostPoll, 7)
    assert.equal(rpcCounts.managedList, 1, 'steady-state polls must not call managedPackages')
    assert.equal(
      rpcCounts.managedAccountOnly,
      managedAccountOnlyAfterCatalog,
      'steady-state polls must not call managedPackages(accountOnly)'
    )
    assert.equal(
      rpcCounts.accountList,
      accountListAfterCatalog,
      'steady-state polls must not call packages'
    )
    assert.equal(
      rpcCounts.accountAccountOnly,
      accountAccountOnlyAfterCatalog,
      'steady-state polls must not call packages(accountOnly)'
    )

    // Now publish a managed package change via revision bump: next 5s poll hot-reloads immediately.
    managedEnabled = true
    managedRevision = 'rev-1'
    t.mock.timers.tick(5_000)
    await reloadedAuthorized.promise
    await flushMicrotasks()
    assert.equal(rpcCounts.managedList, 2, 'revision change must trigger managed package reload')

    const reloadedCatalog = await invokeHandler(handler, hostToken, {
      method: 'catalog',
      input: { providerId: '@test/heartbeat-managed/item' },
    })
    assert.equal(reloadedCatalog.ok, true)
    const reloadedProvider = reloadedCatalog.result?.items?.find(
      item => item.id === '@test/heartbeat-managed/item'
    )
    assert.ok(reloadedProvider, 'reloaded provider must appear in catalog')
    assert.equal(reloadedProvider.displayName, 'Managed Hot Reload')
    assert.equal(
      rpcCounts.managedList,
      2,
      'catalog lookup must be served by the heartbeat-reloaded worker without extra refresh'
    )

    // Subsequent steady-state 5s heartbeats at rev-1 issue zero additional inventory RPCs.
    for (let tick = 0; tick < 3; tick++) {
      t.mock.timers.tick(5_000)
      await flushMicrotasks()
    }
    assert.equal(rpcCounts.managedList, 2)

    // Verify fallback path without heartbeat revision fields still skips steady-state 5s polls within 30s.
    t.mock.timers.reset()
    includeHeartbeatRevisions = false
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
    // Re-register with a fresh host instance to observe plain { success: true } heartbeat behavior cleanly.
    for (const dispose of cleanups.splice(0).reverse()) dispose()
    rpcCounts.hostPoll = 0
    rpcCounts.managedList = 0
    rpcCounts.accountList = 0
    managedEnabled = false
    await apply(ctx)
    await flushMicrotasks()
    assert.equal(rpcCounts.hostPoll, 1)
    assert.equal(rpcCounts.managedList, 1)
    assert.equal(rpcCounts.accountList, 1)

    // 4 steady-state 5s polls (20s < 30s fallback interval) must issue zero inventory RPCs.
    for (let tick = 0; tick < 4; tick++) {
      t.mock.timers.tick(5_000)
      await flushMicrotasks()
    }
    assert.equal(rpcCounts.hostPoll, 5)
    assert.equal(rpcCounts.managedList, 1)
    assert.equal(rpcCounts.accountList, 1)

    // Crossing the 30s fallback interval performs one single-RPC check.
    t.mock.timers.tick(10_000)
    await flushMicrotasks()
    assert.equal(rpcCounts.managedList, 2)
    assert.equal(rpcCounts.accountList, 2)
  } finally {
    t.mock.timers.reset()
    for (const dispose of cleanups.reverse()) dispose()
    ExecutorRuntimeClient.fromEnvironment = originalFromEnvironment
    await rm(root, { recursive: true, force: true })
  }
})

test('managed worker startup failure is not cached as complete and retries on the next heartbeat', async t => {
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-startup-retry-'))
  const originalFromEnvironment = ExecutorRuntimeClient.fromEnvironment
  const cleanups = []
  try {
    const { apply, BASE_PATH, createAccountPackages } = await loadIsolatedConnectionHost(root)
    const brokenDir = join(root, 'managed-broken')
    const healthyDir = join(root, 'managed-healthy')
    await writeManagedFixture(brokenDir, 'Managed Broken', { failOnApply: true })
    await writeManagedFixture(healthyDir, 'Managed Recovered')
    const managedKey = '@test/heartbeat-managed'
    const managedChecksum = `sha256:${'a'.repeat(64)}`

    // Direct createAccountPackages verification: failed startup does not stamp fingerprint or complete.
    let pkgRoot = brokenDir
    const directPackages = createAccountPackages(
      async payload => {
        if (payload.authorizeOnly) {
          return { accountKey: 'acct-1', authorized: payload.checksum === managedChecksum }
        }
        if (payload.key) {
          return { accountKey: 'acct-1', root: pkgRoot }
        }
        return {
          accountKey: 'acct-1',
          revision: 'rev-1',
          items: [{ key: managedKey, checksum: managedChecksum, version: '0.1.0' }],
        }
      },
      { scope: 'managed', allowEmptyOwner: true }
    )
    try {
      const failed = await directPackages.refresh()
      assert.equal(failed.complete, false)
      assert.equal(failed.fingerprint, undefined)
      assert.equal(directPackages.needsRetry(), true)
      assert.equal(directPackages.hasDeadWorker(), true)
      assert.equal(directPackages.state().complete, false)
      assert.equal(directPackages.state().fingerprint, undefined)

      pkgRoot = healthyDir
      const recovered = await directPackages.refresh()
      assert.equal(recovered.complete, true)
      assert.ok(recovered.fingerprint)
      assert.equal(directPackages.needsRetry(), false)
      assert.equal(directPackages.hasDeadWorker(), false)
      assert.equal(directPackages.state().complete, true)
    } finally {
      await directPackages.dispose()
    }

    // End-to-end host heartbeat retry: first load fails worker startup, next heartbeat retries and succeeds.
    let currentRoot = brokenDir
    let hostToken
    let handler
    let managedListCount = 0
    const firstStartupFailed = Promise.withResolvers()
    const recoveredAuthorized = Promise.withResolvers()
    const originalWarn = console.warn
    console.warn = (...args) => {
      if (String(args[0]).includes('managed package could not start')) {
        firstStartupFailed.resolve()
      }
      originalWarn(...args)
    }

    ExecutorRuntimeClient.fromEnvironment = () => ({
      description: 'mock-transport-retry',
      start: async () => {},
      stop: async () => {},
      request: async (method, params) => {
        if (method === 'runtime.connections.host') {
          hostToken = params.token
          return {
            success: true,
            accountKey: 'acct-1',
            managedRevision: 'rev-1',
            accountRevision: 'acc-0',
          }
        }
        if (method === 'runtime.connections.managedPackages') {
          if (params.accountOnly) return { accountKey: 'acct-1' }
          if (params.authorizeOnly) {
            const authorized = params.checksum === managedChecksum
            if (authorized && currentRoot === healthyDir) recoveredAuthorized.resolve()
            return { accountKey: 'acct-1', authorized }
          }
          if (params.key) {
            return { accountKey: 'acct-1', root: currentRoot }
          }
          managedListCount++
          return {
            accountKey: 'acct-1',
            revision: 'rev-1',
            items: [{ key: managedKey, checksum: managedChecksum, version: '0.1.0' }],
          }
        }
        if (method === 'runtime.connections.packages') {
          if (params.accountOnly) return { accountKey: 'acct-1' }
          return { accountKey: 'acct-1', revision: 'acc-0', items: [] }
        }
        throw new Error(`Unexpected RPC ${method}`)
      },
    })

    const ctx = {
      get: () => undefined,
      profileContext: { dir: root, name: 'isolated-startup-retry' },
      effect: fn => {
        const dispose = fn()
        if (dispose) cleanups.push(dispose)
      },
      reflect: { provide: () => () => {} },
      webServer: {
        port: 43211,
        register: descriptor => {
          assert.equal(descriptor.path, BASE_PATH)
          handler = descriptor.handler
          return () => {}
        },
      },
    }

    try {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 })
      await apply(ctx)
      await firstStartupFailed.promise
      await flushMicrotasks()
      assert.equal(managedListCount, 1)

      // Switch to healthy package while keeping rev-1 unchanged; next heartbeat must retry.
      currentRoot = healthyDir
      t.mock.timers.tick(5_000)
      await recoveredAuthorized.promise
      await flushMicrotasks()
      assert.equal(
        managedListCount,
        2,
        'next heartbeat must retry managed packages after startup failure even when revision is unchanged'
      )

      const catalogAfterRetry = await invokeHandler(handler, hostToken, {
        method: 'catalog',
        input: { providerId: '@test/heartbeat-managed/item' },
      })
      assert.equal(catalogAfterRetry.ok, true)
      const provider = catalogAfterRetry.result?.items?.find(
        item => item.id === '@test/heartbeat-managed/item'
      )
      assert.ok(provider, 'recovered provider must appear in catalog after retry')
      assert.equal(provider.displayName, 'Managed Recovered')
      assert.equal(managedListCount, 2)

      // Once startup succeeds, subsequent steady-state 5s heartbeats issue zero inventory RPCs.
      for (let tick = 0; tick < 4; tick++) {
        t.mock.timers.tick(5_000)
        await flushMicrotasks()
      }
      assert.equal(
        managedListCount,
        2,
        'steady-state heartbeats after recovery must issue zero managedPackages RPCs'
      )
    } finally {
      console.warn = originalWarn
    }
  } finally {
    t.mock.timers.reset()
    for (const dispose of cleanups.reverse()) dispose()
    ExecutorRuntimeClient.fromEnvironment = originalFromEnvironment
    await rm(root, { recursive: true, force: true })
  }
})

test('heartbeat revision arriving while an earlier managed refresh is in flight triggers a follow-up refresh', async t => {
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-inflight-race-'))
  const originalFromEnvironment = ExecutorRuntimeClient.fromEnvironment
  const cleanups = []
  try {
    const { apply, BASE_PATH } = await loadIsolatedConnectionHost(root)
    const dirV1 = join(root, 'managed-v1')
    const dirV2 = join(root, 'managed-v2')
    await writeManagedFixture(dirV1, 'Managed V1')
    await writeManagedFixture(dirV2, 'Managed V2')
    const managedKey = '@test/heartbeat-managed'
    const checksumV1 = `sha256:${'b'.repeat(64)}`
    const checksumV2 = `sha256:${'c'.repeat(64)}`

    let managedRevision = 'rev-0'
    let activeChecksum = null
    let hostToken
    let handler
    let managedListCount = 0
    const v1PrepareEntered = Promise.withResolvers()
    const v1PrepareGate = Promise.withResolvers()
    const rev2HeartbeatDelivered = Promise.withResolvers()
    const v2Authorized = Promise.withResolvers()

    ExecutorRuntimeClient.fromEnvironment = () => ({
      description: 'mock-transport-race',
      start: async () => {},
      stop: async () => {},
      request: async (method, params) => {
        if (method === 'runtime.connections.host') {
          hostToken = params.token
          if (managedRevision === 'rev-2') rev2HeartbeatDelivered.resolve()
          return {
            success: true,
            accountKey: 'acct-1',
            managedRevision,
            accountRevision: 'acc-0',
          }
        }
        if (method === 'runtime.connections.managedPackages') {
          if (params.accountOnly) return { accountKey: 'acct-1' }
          if (params.authorizeOnly) {
            const authorized = params.checksum === checksumV1 || params.checksum === checksumV2
            if (params.checksum === checksumV2) v2Authorized.resolve()
            return { accountKey: 'acct-1', authorized }
          }
          if (params.key) {
            if (params.checksum === checksumV1) {
              v1PrepareEntered.resolve()
              await v1PrepareGate.promise
              return { accountKey: 'acct-1', root: dirV1 }
            }
            if (params.checksum === checksumV2) {
              return { accountKey: 'acct-1', root: dirV2 }
            }
          }
          managedListCount++
          return {
            accountKey: 'acct-1',
            revision: managedRevision,
            items: activeChecksum
              ? [{ key: managedKey, checksum: activeChecksum, version: '0.1.0' }]
              : [],
          }
        }
        if (method === 'runtime.connections.packages') {
          if (params.accountOnly) return { accountKey: 'acct-1' }
          return { accountKey: 'acct-1', revision: 'acc-0', items: [] }
        }
        throw new Error(`Unexpected RPC ${method}`)
      },
    })

    const ctx = {
      get: () => undefined,
      profileContext: { dir: root, name: 'isolated-inflight-race' },
      effect: fn => {
        const dispose = fn()
        if (dispose) cleanups.push(dispose)
      },
      reflect: { provide: () => () => {} },
      webServer: {
        port: 43212,
        register: descriptor => {
          assert.equal(descriptor.path, BASE_PATH)
          handler = descriptor.handler
          return () => {}
        },
      },
    }

    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 })
    await apply(ctx)
    await flushMicrotasks()
    assert.equal(managedListCount, 1)

    // Trigger rev-1 refresh via heartbeat and hold it in flight inside prepare(checksumV1).
    managedRevision = 'rev-1'
    activeChecksum = checksumV1
    t.mock.timers.tick(5_000)
    await v1PrepareEntered.promise
    await flushMicrotasks()
    assert.equal(managedListCount, 2)

    // While rev-1 is still in flight, publish rev-2 and deliver its heartbeat.
    managedRevision = 'rev-2'
    activeChecksum = checksumV2
    t.mock.timers.tick(5_000)
    await rev2HeartbeatDelivered.promise
    await flushMicrotasks()

    // Release rev-1; once rev-1 finishes, the host must NOT stamp rev-2 onto rev-1's result
    // and must immediately run a follow-up refresh for rev-2 without waiting for another heartbeat.
    v1PrepareGate.resolve()
    await v2Authorized.promise
    await flushMicrotasks()

    assert.equal(
      managedListCount,
      3,
      'rev-2 arriving mid-refresh must trigger an immediate follow-up managedPackages refresh'
    )
    const catalogV2 = await invokeHandler(handler, hostToken, {
      method: 'catalog',
      input: { providerId: '@test/heartbeat-managed/item' },
    })
    assert.equal(catalogV2.ok, true)
    const providerV2 = catalogV2.result?.items?.find(
      item => item.id === '@test/heartbeat-managed/item'
    )
    assert.ok(providerV2, 'rev-2 provider must appear in catalog after follow-up refresh')
    assert.equal(providerV2.displayName, 'Managed V2')
    assert.equal(managedListCount, 3)

    // Steady-state heartbeats at rev-2 now issue zero additional inventory RPCs.
    for (let tick = 0; tick < 4; tick++) {
      t.mock.timers.tick(5_000)
      await flushMicrotasks()
    }
    assert.equal(managedListCount, 3)
  } finally {
    t.mock.timers.reset()
    for (const dispose of cleanups.reverse()) dispose()
    ExecutorRuntimeClient.fromEnvironment = originalFromEnvironment
    await rm(root, { recursive: true, force: true })
  }
})
