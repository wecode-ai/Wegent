import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseConnections } from '../plugin-runtime/connections.js'
import { createInstalledPluginActivator } from './activate-installed-plugin.js'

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

async function createProfileFixture({
  enabled = true,
  main = 'index.js',
  script = `
export const name = 'test-mail'
export const inject = ['weworkConnections']
export async function apply(ctx) {
  ctx.weworkConnections.register('@test/mail/inbox')
}
`,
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
    const entries = new Map()
    let publishCalls = 0
    let pluginMounts = 0
    const ctx = {
      weworkConnections: {
        register(id) {
          entries.set(id, { id })
        },
      },
      plugin(mod) {
        pluginMounts += 1
        const promise = Promise.resolve(mod.apply(ctx))
        return Object.assign(promise, { dispose: () => {} })
      },
    }
    const activate = createInstalledPluginActivator({
      ctx,
      profileRoot,
      registry: { entries },
      parseConnections,
      publishHost: async () => {
        publishCalls += 1
      },
    })

    const first = await activate('@test/mail')
    assert.deepEqual(first, { activated: true, providerIds: ['@test/mail/inbox'] })
    assert.equal(entries.has('@test/mail/inbox'), true)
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
      registry: { entries: new Map() },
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
      registry: { entries: new Map() },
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
    let disposed = false
    const ctx = {
      weworkConnections: {},
      plugin(mod) {
        const promise = Promise.resolve(mod.apply(ctx))
        return Object.assign(promise, {
          dispose() {
            disposed = true
          },
        })
      },
    }
    const activate = createInstalledPluginActivator({
      ctx,
      profileRoot,
      registry: { entries: new Map() },
      parseConnections,
      publishHost: async () => {},
    })
    await assert.rejects(() => activate('@test/mail'), { code: 'connection_unavailable' })
    assert.equal(disposed, true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('times out hanging plugin activation and disposes late-mounted fibers so retry succeeds', async () => {
  const { home, profileRoot } = await createProfileFixture()
  try {
    const entries = new Map()
    let releaseHungFiber
    let disposedCount = 0
    let attempt = 0
    const ctx = {
      weworkConnections: {
        register(id) {
          entries.set(id, { id })
        },
      },
      plugin(mod) {
        attempt += 1
        if (attempt === 1) {
          const hung = new Promise(resolve => {
            releaseHungFiber = resolve
          })
          return Object.assign(hung, {
            dispose() {
              disposedCount += 1
            },
          })
        }
        const promise = Promise.resolve(mod.apply(ctx))
        return Object.assign(promise, { dispose: () => {} })
      },
    }
    const activate = createInstalledPluginActivator({
      ctx,
      profileRoot,
      registry: { entries },
      parseConnections,
      publishHost: async () => {},
      activationTimeoutMs: 25,
    })

    await assert.rejects(() => activate('@test/mail'), { code: 'connection_unavailable' })
    assert.equal(disposedCount, 1)

    const retried = await activate('@test/mail')
    assert.deepEqual(retried, { activated: true, providerIds: ['@test/mail/inbox'] })
    assert.equal(entries.has('@test/mail/inbox'), true)
    assert.equal(attempt, 2)

    // Late resolution of the timed-out fiber must dispose itself without poisoning attempt 2's entry.
    releaseHungFiber()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(disposedCount, 2)

    const idempotent = await activate('@test/mail')
    assert.deepEqual(idempotent, { activated: true, providerIds: ['@test/mail/inbox'] })
    assert.equal(attempt, 2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('waits for an old instance to unregister before retrying so stale registrations cannot report false success', async () => {
  const { home, profileRoot } = await createProfileFixture()
  try {
    const entries = new Map()
    let attempt = 0
    let releaseDispose
    let publishCalls = 0
    const ctx = {
      weworkConnections: {
        register(id) {
          const entry = { id, attempt }
          entries.set(id, entry)
          return entry
        },
      },
      plugin(mod) {
        attempt += 1
        const currentAttempt = attempt
        const registered = []
        const scopedCtx = {
          weworkConnections: {
            register(id) {
              const entry = ctx.weworkConnections.register(id)
              registered.push(entry)
            },
          },
        }
        const promise = Promise.resolve(mod.apply(scopedCtx))
        return Object.assign(promise, {
          dispose() {
            if (currentAttempt === 1) {
              return new Promise(resolve => {
                releaseDispose = () => {
                  for (const entry of registered) {
                    if (entries.get(entry.id) === entry) entries.delete(entry.id)
                  }
                  resolve()
                }
              })
            }
            for (const entry of registered) {
              if (entries.get(entry.id) === entry) entries.delete(entry.id)
            }
          },
        })
      },
    }
    const activate = createInstalledPluginActivator({
      ctx,
      profileRoot,
      registry: { entries },
      parseConnections,
      publishHost: async () => {
        publishCalls += 1
        if (publishCalls === 1) return new Promise(() => {})
      },
      activationTimeoutMs: 40,
      cleanupTimeoutMs: 15,
    })

    await assert.rejects(() => activate('@test/mail'), { code: 'connection_unavailable' })
    // Old instance's registration is still in the registry while its async dispose() is running.
    assert.equal(entries.get('@test/mail/inbox')?.attempt, 1)

    let retrySettled = false
    const retryPromise = activate('@test/mail').then(value => {
      retrySettled = true
      return value
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(
      retrySettled,
      false,
      'Retry must not report success while the old instance is still disposing'
    )
    assert.equal(attempt, 1, 'Retry must not mount a second fiber while cleanup is in progress')

    releaseDispose()
    const retried = await retryPromise
    assert.deepEqual(retried, { activated: true, providerIds: ['@test/mail/inbox'] })
    assert.equal(attempt, 2)
    assert.equal(entries.get('@test/mail/inbox')?.attempt, 2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('bounds hanging fiber cleanup, blocks retries until cleanup completes, and recovers afterward', async () => {
  const { home, profileRoot } = await createProfileFixture()
  try {
    const entries = new Map()
    let attempt = 0
    let releaseDispose
    const ctx = {
      weworkConnections: {
        register(id) {
          entries.set(id, { id, attempt })
        },
      },
      plugin(mod) {
        attempt += 1
        if (attempt === 1) {
          const hung = new Promise(() => {})
          return Object.assign(hung, {
            dispose() {
              return new Promise(resolve => {
                releaseDispose = resolve
              })
            },
          })
        }
        const promise = Promise.resolve(mod.apply(ctx))
        return Object.assign(promise, { dispose: () => {} })
      },
    }
    const activate = createInstalledPluginActivator({
      ctx,
      profileRoot,
      registry: { entries },
      parseConnections,
      publishHost: async () => {},
      activationTimeoutMs: 25,
      cleanupTimeoutMs: 20,
    })

    const startedAt = performance.now()
    await assert.rejects(() => activate('@test/mail'), { code: 'connection_unavailable' })
    assert.ok(performance.now() - startedAt < 500, 'Hanging cleanup must be bounded')

    // While cleanup is still hung, a retry must fail cleanly instead of mounting a duplicate fiber.
    await assert.rejects(() => activate('@test/mail'), { code: 'connection_unavailable' })
    assert.equal(attempt, 1)

    releaseDispose()
    const retried = await activate('@test/mail')
    assert.deepEqual(retried, { activated: true, providerIds: ['@test/mail/inbox'] })
    assert.equal(attempt, 2)
    assert.equal(entries.get('@test/mail/inbox')?.attempt, 2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('ignores stale registrations left behind when a failed fiber dispose does not unregister them', async () => {
  const { home, profileRoot } = await createProfileFixture()
  try {
    const entries = new Map()
    let attempt = 0
    let publishCalls = 0
    const ctx = {
      weworkConnections: {
        register(id) {
          entries.set(id, { id, attempt })
        },
      },
      plugin(mod) {
        attempt += 1
        const promise = Promise.resolve(mod.apply(ctx))
        // Simulate a broken dispose() on attempt 1 that forgets to remove its registry entry.
        return Object.assign(promise, { dispose: () => {} })
      },
    }
    const activate = createInstalledPluginActivator({
      ctx,
      profileRoot,
      registry: { entries },
      parseConnections,
      publishHost: async () => {
        publishCalls += 1
        if (publishCalls === 1) throw new Error('host publish failed')
      },
    })

    await assert.rejects(() => activate('@test/mail'), { message: 'host publish failed' })
    assert.equal(entries.get('@test/mail/inbox')?.attempt, 1)

    const retried = await activate('@test/mail')
    assert.deepEqual(retried, { activated: true, providerIds: ['@test/mail/inbox'] })
    assert.equal(attempt, 2)
    assert.equal(entries.get('@test/mail/inbox')?.attempt, 2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
