import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConnectionRegistry, parseConnections } from '../plugin-runtime/connections.js'
import { createInstalledPluginActivator } from './activate-installed-plugin.js'
import { installedProviders } from './installed-providers.js'

const VALID_CONNECTIONS = {
  apiVersion: 1,
  dependencies: {},
  providers: [
    {
      id: 'inbox',
      displayName: 'Email',
      uses: [],
      resourceKinds: ['inbox'],
      resourceLabels: { inbox: 'Inbox' },
      eventTypes: ['mail.received'],
      versionedEventTypes: [],
      collectionModes: ['poll'],
    },
  ],
}

const VALID_PLUGIN_SCRIPT = `
export const name = 'test-mail'
export const inject = ['weworkConnections']
export async function apply(ctx) {
  await ctx.weworkConnections.register(ctx, new URL('./package.json', import.meta.url), {
    inbox: {
      check: async () => ({ status: 'ready' }),
      listResources: async () => ({ items: [] }),
      validate: async () => ({ ok: true }),
      initialize: async () => ({}),
      collect: async () => ({ events: [], nextCheckpoint: {}, hasMore: false }),
    },
  })
}
`

function createRealRegistry() {
  return new ConnectionRegistry({
    inventory: async () => [],
    satisfies: () => true,
    context: () => ({}),
  })
}

function createPluginHost(registry, onMount) {
  const weworkConnections = {
    register: registry.register.bind(registry),
  }
  const ctx = {
    weworkConnections,
    plugin(mod) {
      const effects = []
      const scopedCtx = {
        weworkConnections,
        effect(fn) {
          effects.push(fn())
        },
      }
      const runEffects = () => {
        for (const dispose of effects.splice(0)) dispose?.()
      }
      if (onMount) return onMount(mod, scopedCtx, runEffects)
      const promise = Promise.resolve(mod.apply(scopedCtx))
      return Object.assign(promise, { dispose: runEffects })
    },
  }
  return ctx
}

async function createProfileFixture({
  enabled = true,
  main = 'index.js',
  script = VALID_PLUGIN_SCRIPT,
} = {}) {
  const home = await mkdtemp(join(tmpdir(), 'wework-connection-activate-'))
  const profileRoot = join(home, 'profiles', 'wework-core')
  const pluginDir = join(profileRoot, 'node_modules', '@test', 'mail')
  await mkdir(pluginDir, { recursive: true })
  await writeFile(
    join(profileRoot, 'package.json'),
    JSON.stringify({
      dependencies: { '@test/mail': '1.0.0' },
      dsh: { profile: { bundles: enabled ? ['@test/mail'] : [] } },
    })
  )
  await writeFile(
    join(pluginDir, 'package.json'),
    JSON.stringify({
      name: '@test/mail',
      type: 'module',
      main,
      wework: { connections: VALID_CONNECTIONS },
    })
  )
  if (script !== null) {
    await writeFile(join(pluginDir, 'index.js'), script)
  }
  return { home, profileRoot, pluginDir }
}

test('activates an enabled connection plugin in place without reloading and is idempotent', async () => {
  const { home, profileRoot } = await createProfileFixture()
  try {
    const registry = createRealRegistry()
    let publishCalls = 0
    let pluginMounts = 0
    const ctx = createPluginHost(registry, (mod, scopedCtx, runEffects) => {
      pluginMounts += 1
      return Object.assign(Promise.resolve(mod.apply(scopedCtx)), { dispose: runEffects })
    })
    const activate = createInstalledPluginActivator({
      ctx,
      profileRoot,
      registry,
      parseConnections,
      publishHost: async () => {
        publishCalls += 1
      },
    })

    const first = await activate('@test/mail')
    assert.deepEqual(first, { activated: true, providerIds: ['@test/mail/inbox'] })
    assert.equal(registry.entries.has('@test/mail/inbox'), true)
    assert.equal(pluginMounts, 1)
    assert.equal(publishCalls, 1)

    const second = await activate('@test/mail')
    assert.deepEqual(second, { activated: true, providerIds: ['@test/mail/inbox'] })
    assert.equal(pluginMounts, 1)
    assert.equal(publishCalls, 2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('rejects disabled plugins and entrypoint escapes outside the package root', async () => {
  const disabled = await createProfileFixture({ enabled: false })
  try {
    const activate = createInstalledPluginActivator({
      ctx: { plugin() {} },
      profileRoot: disabled.profileRoot,
      registry: createRealRegistry(),
      parseConnections,
      publishHost: async () => {},
    })
    await assert.rejects(() => activate('@test/mail'), { code: 'plugin_disabled' })
  } finally {
    await rm(disabled.home, { recursive: true, force: true })
  }

  const escaped = await createProfileFixture({ enabled: true, main: '../../outside.js' })
  try {
    await writeFile(
      join(escaped.profileRoot, 'node_modules', 'outside.js'),
      'export function apply() {}'
    )
    const activate = createInstalledPluginActivator({
      ctx: { plugin() {} },
      profileRoot: escaped.profileRoot,
      registry: createRealRegistry(),
      parseConnections,
      publishHost: async () => {},
    })
    await assert.rejects(() => activate('@test/mail'), { code: 'invalid_connection' })
  } finally {
    await rm(escaped.home, { recursive: true, force: true })
  }
})

test('disposes the mounted fiber if the plugin fails to register its declared providers', async () => {
  const { home, profileRoot } = await createProfileFixture({
    script: `
export const name = 'broken-mail'
export const inject = ['weworkConnections']
export async function apply() {}
`,
  })
  try {
    const registry = createRealRegistry()
    let disposed = false
    const ctx = createPluginHost(registry, (mod, scopedCtx, runEffects) =>
      Object.assign(Promise.resolve(mod.apply(scopedCtx)), {
        dispose() {
          disposed = true
          runEffects()
        },
      })
    )
    const activate = createInstalledPluginActivator({
      ctx,
      profileRoot,
      registry,
      parseConnections,
      publishHost: async () => {},
    })
    await assert.rejects(() => activate('@test/mail'), { code: 'connection_unavailable' })
    assert.equal(disposed, true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('times out hanging plugin activation and disposes late-mounted fibers without revoking retry entry', async () => {
  const { home, profileRoot } = await createProfileFixture()
  try {
    const registry = createRealRegistry()
    let releaseHungFiber
    let disposedCount = 0
    let attempt = 0
    const ctx = createPluginHost(registry, (mod, scopedCtx, runEffects) => {
      attempt += 1
      if (attempt === 1) {
        const hung = new Promise(resolve => {
          releaseHungFiber = resolve
        })
        return Object.assign(hung, {
          dispose() {
            disposedCount += 1
            runEffects()
          },
        })
      }
      return Object.assign(Promise.resolve(mod.apply(scopedCtx)), { dispose: runEffects })
    })
    const activate = createInstalledPluginActivator({
      ctx,
      profileRoot,
      registry,
      parseConnections,
      publishHost: async () => {},
      activationTimeoutMs: 120,
    })

    await assert.rejects(() => activate('@test/mail'), { code: 'connection_unavailable' })
    assert.equal(attempt, 1)
    assert.equal(disposedCount, 1)

    const retried = await activate('@test/mail')
    assert.deepEqual(retried, { activated: true, providerIds: ['@test/mail/inbox'] })
    const liveEntry = registry.entries.get('@test/mail/inbox')
    assert.ok(liveEntry)
    assert.equal(attempt, 2)

    // Late resolution of the timed-out fiber must dispose itself without revoking attempt 2's entry.
    releaseHungFiber()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(disposedCount, 2)
    assert.equal(registry.entries.get('@test/mail/inbox'), liveEntry)
    assert.equal(liveEntry.controller.signal.aborted, false)

    const idempotent = await activate('@test/mail')
    assert.deepEqual(idempotent, { activated: true, providerIds: ['@test/mail/inbox'] })
    assert.equal(attempt, 2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

async function readDeviceCatalog(profileRoot, registry, providerId, { checkAccounts = true } = {}) {
  const active = await registry.catalog({ checkAccounts, providerId })
  return installedProviders(profileRoot, active, parseConnections, providerId)
}

async function setProfileBundles(profileRoot, bundles) {
  await writeFile(
    join(profileRoot, 'package.json'),
    JSON.stringify({
      dependencies: { '@test/mail': '1.0.0' },
      dsh: { profile: { bundles } },
    })
  )
}

test('revokes registration immediately on startup timeout so catalog reflects rollback while async dispose blocks duplicate mounts', async () => {
  const { home, profileRoot } = await createProfileFixture()
  try {
    const registry = createRealRegistry()
    let attempt = 0
    let releaseDispose
    let firstEntry
    const ctx = createPluginHost(registry, (mod, scopedCtx, runEffects) => {
      attempt += 1
      const currentAttempt = attempt
      if (currentAttempt === 1) {
        // Register provider first, then hang during plugin startup while dispose() also hangs.
        const hungAfterRegister = mod.apply(scopedCtx).then(() => {
          firstEntry = registry.entries.get('@test/mail/inbox')
          return new Promise(() => {})
        })
        return Object.assign(hungAfterRegister, {
          dispose() {
            return new Promise(resolve => {
              releaseDispose = () => {
                runEffects()
                resolve()
              }
            })
          },
        })
      }
      return Object.assign(Promise.resolve(mod.apply(scopedCtx)), { dispose: runEffects })
    })
    const activate = createInstalledPluginActivator({
      ctx,
      profileRoot,
      registry,
      parseConnections,
      publishHost: async () => {},
      activationTimeoutMs: 120,
      cleanupTimeoutMs: 40,
    })

    await assert.rejects(() => activate('@test/mail'), { code: 'connection_unavailable' })
    assert.equal(attempt, 1)
    assert.ok(firstEntry, 'Attempt 1 registered into the real registry before hanging')
    assert.equal(
      registry.entries.has('@test/mail/inbox'),
      false,
      'Failed instance must be revoked immediately without waiting for async dispose()'
    )
    assert.equal(firstEntry.controller.signal.aborted, true)

    // While dispose() is still unfinished, catalog must not report the failed provider as active.
    const catalogBeforeRollback = await readDeviceCatalog(profileRoot, registry)
    assert.equal(catalogBeforeRollback.length, 1)
    assert.equal(catalogBeforeRollback[0].availability?.status, 'plugin_unavailable')

    // After config rollback (disabling the bundle), catalog must surface plugin_disabled immediately.
    await setProfileBundles(profileRoot, [])
    const catalogAfterRollback = await readDeviceCatalog(profileRoot, registry)
    assert.equal(catalogAfterRollback.length, 1)
    assert.equal(catalogAfterRollback[0].availability?.status, 'plugin_disabled')
    const singleProviderCatalog = await readDeviceCatalog(profileRoot, registry, '@test/mail/inbox')
    assert.equal(singleProviderCatalog.length, 1)
    assert.equal(singleProviderCatalog[0].availability?.status, 'plugin_disabled')

    // Re-enabling while async dispose() is still running must not mount a duplicate fiber.
    await setProfileBundles(profileRoot, ['@test/mail'])
    let retrySettled = false
    const retryPromise = activate('@test/mail').then(value => {
      retrySettled = true
      return value
    })
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(
      retrySettled,
      false,
      'Retry must wait for in-flight dispose() before mounting a replacement fiber'
    )
    assert.equal(attempt, 1, 'Retry must not mount a second fiber while cleanup is in progress')

    releaseDispose()
    const retried = await retryPromise
    assert.deepEqual(retried, { activated: true, providerIds: ['@test/mail/inbox'] })
    assert.equal(attempt, 2)
    const secondEntry = registry.entries.get('@test/mail/inbox')
    assert.ok(secondEntry)
    assert.notEqual(secondEntry, firstEntry)
    assert.equal(secondEntry.controller.signal.aborted, false)

    const liveCatalog = await readDeviceCatalog(profileRoot, registry)
    assert.equal(liveCatalog.length, 1)
    assert.equal(liveCatalog[0].availability?.status, 'ready')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('bounds hanging fiber cleanup, blocks retries until cleanup completes, and recovers in real registry', async () => {
  const { home, profileRoot } = await createProfileFixture()
  try {
    const registry = createRealRegistry()
    let attempt = 0
    let releaseDispose
    const ctx = createPluginHost(registry, (mod, scopedCtx, runEffects) => {
      attempt += 1
      if (attempt === 1) {
        const hung = new Promise(() => {})
        return Object.assign(hung, {
          dispose() {
            return new Promise(resolve => {
              releaseDispose = () => {
                runEffects()
                resolve()
              }
            })
          },
        })
      }
      return Object.assign(Promise.resolve(mod.apply(scopedCtx)), { dispose: runEffects })
    })
    const activate = createInstalledPluginActivator({
      ctx,
      profileRoot,
      registry,
      parseConnections,
      publishHost: async () => {},
      activationTimeoutMs: 120,
      cleanupTimeoutMs: 40,
    })

    const startedAt = performance.now()
    await assert.rejects(() => activate('@test/mail'), { code: 'connection_unavailable' })
    assert.equal(attempt, 1)
    assert.ok(performance.now() - startedAt < 1_000, 'Hanging cleanup must be bounded')

    // While cleanup is still hung, a retry must fail cleanly instead of mounting a duplicate fiber.
    await assert.rejects(() => activate('@test/mail'), { code: 'connection_unavailable' })
    assert.equal(attempt, 1)

    releaseDispose()
    const retried = await activate('@test/mail')
    assert.deepEqual(retried, { activated: true, providerIds: ['@test/mail/inbox'] })
    assert.equal(attempt, 2)
    assert.equal(registry.entries.has('@test/mail/inbox'), true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('revokes leaked registrations by instance identity when fiber dispose fails so retry succeeds in real registry', async () => {
  const { home, profileRoot } = await createProfileFixture()
  try {
    const registry = createRealRegistry()
    let attempt = 0
    let publishCalls = 0
    let failedEntry
    const ctx = createPluginHost(registry, (mod, scopedCtx, runEffects) => {
      attempt += 1
      const currentAttempt = attempt
      const promise = Promise.resolve(mod.apply(scopedCtx)).then(() => {
        if (currentAttempt === 1) failedEntry = registry.entries.get('@test/mail/inbox')
      })
      if (currentAttempt === 1) {
        // Simulate a failing dispose() that never invokes ConnectionRegistry's unregister callback.
        return Object.assign(promise, {
          dispose() {
            throw new Error('dispose crashed before unregistering')
          },
        })
      }
      return Object.assign(promise, { dispose: runEffects })
    })
    const activate = createInstalledPluginActivator({
      ctx,
      profileRoot,
      registry,
      parseConnections,
      publishHost: async () => {
        publishCalls += 1
        if (publishCalls === 1) throw new Error('host publish failed')
      },
    })

    await assert.rejects(() => activate('@test/mail'), { message: 'host publish failed' })
    assert.ok(failedEntry, 'Attempt 1 registered into the real ConnectionRegistry before failing')
    assert.equal(
      registry.entries.has('@test/mail/inbox'),
      false,
      'Failed instance entry must be revoked from the real ConnectionRegistry even if dispose() throws'
    )
    assert.equal(failedEntry.controller.signal.aborted, true)

    const revisionBeforeRetry = registry.revision
    const retried = await activate('@test/mail')
    assert.deepEqual(retried, { activated: true, providerIds: ['@test/mail/inbox'] })
    assert.equal(attempt, 2)
    const liveEntry = registry.entries.get('@test/mail/inbox')
    assert.ok(liveEntry)
    assert.notEqual(liveEntry, failedEntry)
    assert.equal(liveEntry.controller.signal.aborted, false)
    assert.ok(registry.revision > revisionBeforeRetry)

    const revisionAfterRetry = registry.revision
    assert.equal(
      registry.revokeEntry('@test/mail/inbox', failedEntry),
      false,
      'Revoking by the old instance identity must not affect the newly mounted entry'
    )
    assert.equal(registry.entries.get('@test/mail/inbox'), liveEntry)
    assert.equal(registry.revision, revisionAfterRetry)
    assert.equal(liveEntry.controller.signal.aborted, false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('revokes a late registration from an unsettled timed-out fiber before retrying in real registry', async () => {
  const { home, profileRoot } = await createProfileFixture()
  try {
    const registry = createRealRegistry()
    let attempt = 0
    let registerLate
    let settleLateFiber
    let markLateRegistered
    const lateRegistered = new Promise(resolve => {
      markLateRegistered = resolve
    })
    const ctx = createPluginHost(registry, (mod, scopedCtx, runEffects) => {
      attempt += 1
      if (attempt === 1) {
        const promise = new Promise(resolve => {
          registerLate = async () => {
            await mod.apply(scopedCtx)
            markLateRegistered()
            await new Promise(resolveTail => {
              settleLateFiber = resolveTail
            })
            resolve()
          }
        })
        return Object.assign(promise, {
          dispose() {
            throw new Error('late dispose crashed')
          },
        })
      }
      return Object.assign(Promise.resolve(mod.apply(scopedCtx)), { dispose: runEffects })
    })
    const activate = createInstalledPluginActivator({
      ctx,
      profileRoot,
      registry,
      parseConnections,
      publishHost: async () => {},
      activationTimeoutMs: 120,
      cleanupTimeoutMs: 40,
    })

    await assert.rejects(() => activate('@test/mail'), { code: 'connection_unavailable' })
    assert.equal(attempt, 1)

    // Simulate Attempt 1's still-unsettled fiber registering after cleanup completed.
    const lateWork = registerLate()
    await lateRegistered
    const leakedEntry = registry.entries.get('@test/mail/inbox')
    assert.ok(leakedEntry, 'Unsettled failed fiber leaked an entry into the real registry')

    const retried = await activate('@test/mail')
    assert.deepEqual(retried, { activated: true, providerIds: ['@test/mail/inbox'] })
    assert.equal(attempt, 2, 'Retry must revoke leaked entry and mount a fresh instance')
    const liveEntry = registry.entries.get('@test/mail/inbox')
    assert.ok(liveEntry)
    assert.notEqual(liveEntry, leakedEntry)
    assert.equal(leakedEntry.controller.signal.aborted, true)
    assert.equal(liveEntry.controller.signal.aborted, false)

    // When the late fiber finally settles and its dispose throws, liveEntry stays intact.
    settleLateFiber()
    await lateWork
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(registry.entries.get('@test/mail/inbox'), liveEntry)
    assert.equal(liveEntry.controller.signal.aborted, false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
