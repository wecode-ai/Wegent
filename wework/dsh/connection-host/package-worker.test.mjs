import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

test(
  'loads a generated DSH package without installing it into the active profile',
  { timeout: 10_000 },
  async t => {
    const root = await mkdtemp(join(tmpdir(), 'connection-package-worker-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const packages = join(root, 'node_modules', '@wegent')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    await mkdir(packages, { recursive: true })
    await symlink(
      fileURLToPath(new URL('../plugin-runtime/', import.meta.url)),
      join(packages, 'dsh-plugin-runtime'),
      linkType
    )
    await symlink(
      dirname(createRequire(import.meta.url).resolve('semver/package.json')),
      join(root, 'node_modules', 'semver'),
      linkType
    )
    await cp(new URL('./package-worker.js', import.meta.url), join(root, 'package-worker.js'))
    const connector = join(root, 'connector')
    const example =
      '../../resources/bundled-plugins/wework-personal/plugins/wework-runtime/skills/connection-provider/assets/npm-release/'
    await cp(new URL(example, import.meta.url), connector, { recursive: true })
    for (const file of [
      'package-worker-process.js',
      'package-process.js',
      'scoped-packages.js',
      'account-packages.js',
      'git-bridge-client.js',
    ])
      await cp(new URL(file, import.meta.url), join(root, file))
    let version = '1.0.0'
    const startupEntered = Promise.withResolvers()
    const server = createServer((request, response) => {
      if (request.url === '/starting') {
        startupEntered.resolve()
        return
      }
      assert.equal(request.url, '/example')
      response.setHeader('Content-Type', 'application/json')
      response.end(
        JSON.stringify({
          name: 'example',
          'dist-tags': { latest: version },
          time: { [version]: '2026-11-25T00:00:01Z' },
        })
      )
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise(resolve => server.close(resolve)))
    const entry = join(connector, 'index.js')
    const sourceCode = await readFile(entry, 'utf8')
    await writeFile(
      entry,
      sourceCode.replace(
        'https://registry.npmjs.org/',
        `http://127.0.0.1:${server.address().port}/`
      )
    )
    const { createScopedPackages } = await import(pathToFileURL(join(root, 'scoped-packages.js')))
    const runtime = createScopedPackages()
    t.after(() => runtime.dispose())
    const scope = 'task:release-watcher'
    const startWorker = () =>
      runtime.start(scope, connector, {
        home: root,
        sha256: '1'.repeat(64),
      })
    const receiver = await startWorker()
    const [provider] = await runtime.catalog(scope)
    const id = provider.id
    assert.equal(receiver.providers[0], id)
    assert.deepEqual(await runtime.catalog(scope, { providerId: id }), [provider])
    const [metadata] = await runtime.catalog(scope, { providerId: id, checkAccounts: false })
    assert.equal(metadata.availability.status, 'unchecked')
    assert.deepEqual(await runtime.catalog('task:other', { providerId: id }), [])
    assert.deepEqual(await runtime.catalog(), [])
    assert.deepEqual(await runtime.catalog('task:other'), [])
    assert.deepEqual(await runtime.catalog('assistant:7:@primary'), [])
    const secondConnector = join(root, 'second-connector')
    await cp(connector, secondConnector, { recursive: true })
    const secondManifest = join(secondConnector, 'package.json')
    const manifest = JSON.parse(await readFile(secondManifest, 'utf8'))
    manifest.name += '-second'
    await writeFile(secondManifest, JSON.stringify(manifest))
    const accountKey = 'test-account'
    const releases = [
      { key: 'first', checksum: 'sha256:' + '1'.repeat(64), root: connector },
      { key: 'second', checksum: 'sha256:' + '2'.repeat(64), root: secondConnector },
    ]
    let firstCheckFails = false
    let switchAccountDuringCheck = false
    let authenticatedOwner = accountKey
    const { createAccountPackages } = await import(pathToFileURL(join(root, 'account-packages.js')))
    const account = createAccountPackages(async ({ accountOnly, key, authorizeOnly }) => {
      if (accountOnly) return { accountKey: authenticatedOwner }
      if (!key) return { accountKey, items: releases }
      if (authorizeOnly) {
        if (key === 'first' && firstCheckFails) throw new Error('Unavailable')
        if (key === 'first' && switchAccountDuringCheck) authenticatedOwner = 'next-account'
        return { accountKey: authenticatedOwner, authorized: true }
      }
      return { accountKey, root: releases.find(release => release.key === key).root }
    })
    try {
      await account.refresh()
      assert.equal((await account.catalog({ checkAccounts: false })).length, 2)
      firstCheckFails = true
      const healthy = await account.catalog()
      assert.equal(healthy.length, 1)
      assert.ok(healthy[0].id.startsWith(manifest.name + '/'))
      firstCheckFails = false
      switchAccountDuringCheck = true
      assert.deepEqual(await account.catalog(), [])
      switchAccountDuringCheck = false
      authenticatedOwner = accountKey
      assert.equal((await account.catalog()).length, 2)
    } finally {
      await account.dispose()
    }
    await assert.rejects(runtime.call('task:other', id, 'listResources', {}), {
      code: 'connection_unavailable',
    })
    const {
      items: [source],
    } = await runtime.call(scope, id, 'listResources', { kind: 'package', query: 'example' })
    assert.equal(source.providerId, id)
    const baseline = await runtime.call(scope, id, 'initializeObservation', source)
    assert.equal(baseline.source.providerId, id)
    const firstPage = await runtime.call(scope, id, 'collectObservation', baseline)
    assert.deepEqual(firstPage.events, [])
    version = '2.0.0'
    const page = await runtime.call(scope, id, 'collectObservation', baseline)
    assert.deepEqual(
      page.events.map(event => event.id),
      ['example@2.0.0']
    )
    await receiver.stop()
    await assert.rejects(runtime.call(scope, id, 'collectObservation', baseline), {
      code: 'connection_unavailable',
    })

    // Restart from the committed checkpoint, never from the start of history.
    const reopened = await startWorker()
    assert.deepEqual(reopened.providers, receiver.providers)
    assert.deepEqual(
      (
        await runtime.call(scope, id, 'collectObservation', {
          source,
          checkpoint: page.nextCheckpoint,
        })
      ).events,
      []
    )

    // An account can change while the package is still loading its entry point.
    await writeFile(
      entry,
      `await fetch(${JSON.stringify(
        `http://127.0.0.1:${server.address().port}/starting`
      )})\n${sourceCode}`
    )
    const pendingStart = startWorker()
    const rejected = assert.rejects(pendingStart, { code: 'connection_unavailable' })
    await startupEntered.promise
    await runtime.dispose()
    await rejected
    assert.deepEqual(await runtime.catalog(scope), [])
  }
)

test(
  'bridges CLI, cliAction, email helpers, and secret isolation across package worker IPC',
  { timeout: 10_000 },
  async t => {
    const root = await mkdtemp(join(tmpdir(), 'connection-package-bridge-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const packages = join(root, 'node_modules', '@wegent')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    await mkdir(packages, { recursive: true })
    await symlink(
      fileURLToPath(new URL('../plugin-runtime/', import.meta.url)),
      join(packages, 'dsh-plugin-runtime'),
      linkType
    )
    await symlink(
      dirname(createRequire(import.meta.url).resolve('semver/package.json')),
      join(root, 'node_modules', 'semver'),
      linkType
    )
    for (const file of [
      'package-worker.js',
      'package-worker-process.js',
      'package-process.js',
      'scoped-packages.js',
      'git-bridge-client.js',
    ])
      await cp(new URL(file, import.meta.url), join(root, file))

    const connector = join(root, 'external-connector')
    await mkdir(connector, { recursive: true })
    await writeFile(
      join(connector, 'package.json'),
      JSON.stringify({
        name: '@test/bridged-mail',
        version: '0.1.0',
        type: 'module',
        main: 'index.js',
        wework: {
          connections: {
            apiVersion: 1,
            dependencies: {
              mail: {
                kind: 'codexPlugin',
                source: { marketplaceId: 'public', pluginId: 'mail@public' },
                version: '^1.0.0',
              },
            },
            providers: [
              {
                id: 'inbox',
                displayName: 'Bridged Mail',
                channel: 'email',
                resourceSelection: 'list',
                uses: ['mail'],
                collectionModes: ['poll'],
                resourceKinds: ['inbox'],
                resourceLabels: { inbox: 'Inbox' },
                eventTypes: ['mail.received'],
                versionedEventTypes: [],
                actions: [
                  {
                    id: 'send_email',
                    resourceKinds: ['inbox'],
                    inputSchema: {
                      type: 'object',
                      properties: { to: { type: 'string' }, text: { type: 'string' } },
                      required: ['to', 'text'],
                      additionalProperties: false,
                    },
                    resultSchema: {
                      type: 'object',
                      properties: { status: { const: 'sent' }, hasSecrets: { type: 'boolean' } },
                      required: ['status', 'hasSecrets'],
                      additionalProperties: false,
                    },
                  },
                ],
                cliReadTools: {
                  mail: {
                    connectorSlug: 'mail-cli',
                    outputArgs: ['--format', 'json'],
                    operations: { list: { command: ['list'], parameters: {} } },
                  },
                },
                cliActionTools: {
                  mail: {
                    connectorSlug: 'mail-cli',
                    outputArgs: ['--format', 'json'],
                    actions: {
                      send_email: {
                        send: {
                          command: ['send'],
                          parameters: { to: '--to' },
                          inputFiles: { body: { flag: '--body-file' } },
                        },
                      },
                    },
                  },
                },
              },
            ],
          },
        },
      })
    )
    await writeFile(
      join(connector, 'index.js'),
      `import { isValidEmail } from '@wegent/dsh-plugin-runtime/email-helpers'
export async function apply(ctx) {
  await ctx.weworkConnections.register(ctx, new URL('./package.json', import.meta.url), {
    inbox: {
      async check(context) {
        const { accounts } = await context.cli.listAccounts('mail')
        return { status: 'ready', accountId: accounts[0] }
      },
      async listResources(context) {
        const data = await context.cli.callTool('mail', {
          tool: 'list',
          accountId: 'acct-1',
          arguments: {},
        })
        return {
          items: [
            {
              providerId: '@test/bridged-mail/inbox',
              id: 'INBOX',
              profile: data.accountId,
              kind: 'inbox',
              name: isValidEmail(data.email) ? data.email : 'invalid',
            },
          ],
        }
      },
      async validate(_context, source) {
        return source
      },
      async initialize() {
        return { cursor: 0 }
      },
      async collect() {
        return { events: [], nextCheckpoint: { cursor: 1 }, hasMore: false }
      },
      async executeAction(context, input) {
        await context.cli.callActionTool('mail', {
          actionToken: input.actionToken,
          tool: 'send',
          accountId: input.source.profile,
          arguments: { to: input.to },
          inputFiles: { body: input.text },
        })
        return {
          status: 'sent',
          hasSecrets: Boolean(
            process.env.WEGENT_AUTH_TOKEN || process.env.WEWORK_EXECUTOR_TOKEN
          ),
        }
      },
    },
  })
}
`
    )

    const previousAuth = process.env.WEGENT_AUTH_TOKEN
    const previousExec = process.env.WEWORK_EXECUTOR_TOKEN
    process.env.WEGENT_AUTH_TOKEN = 'parent-secret-auth'
    process.env.WEWORK_EXECUTOR_TOKEN = 'parent-secret-exec'
    t.after(() => {
      if (previousAuth === undefined) delete process.env.WEGENT_AUTH_TOKEN
      else process.env.WEGENT_AUTH_TOKEN = previousAuth
      if (previousExec === undefined) delete process.env.WEWORK_EXECUTOR_TOKEN
      else process.env.WEWORK_EXECUTOR_TOKEN = previousExec
    })

    const bridgeRequests = []
    const { createScopedPackages } = await import(pathToFileURL(join(root, 'scoped-packages.js')))
    const scoped = createScopedPackages(() => '', {
      allowActions: true,
      bridge: {
        inventory: async () => [
          {
            marketplaceId: 'public',
            pluginId: 'mail@public',
            installed: true,
            enabled: true,
            version: '1.2.0',
          },
        ],
        request: async (method, params) => {
          bridgeRequests.push({ method, params })
          if (method === 'runtime.connections.cli' && params.operation === 'listAccounts') {
            return { accounts: ['acct-1'] }
          }
          if (method === 'runtime.connections.cli' && params.operation === 'callTool') {
            return { accountId: params.accountId, email: 'owner@example.com' }
          }
          if (method === 'runtime.connections.cliAction') {
            return { delivered: true }
          }
          throw new Error(`Unexpected method ${method}`)
        },
      },
    })
    t.after(() => scoped.dispose())

    await scoped.start('managed', connector, { home: root, sha256: 'a'.repeat(64) })
    const providerId = '@test/bridged-mail/inbox'
    const [descriptor] = await scoped.catalog('managed', { providerId })
    assert.equal(descriptor.availability.status, 'ready')
    assert.equal(descriptor.availability.accountId, 'acct-1')

    const resources = await scoped.call('managed', providerId, 'listResources', {
      kind: 'inbox',
      query: '',
    })
    assert.equal(resources.items[0].name, 'owner@example.com')

    const plan = await scoped.call('managed', providerId, 'dependencyPlan', {})
    assert.equal(plan[0].status, 'ready')

    const sent = await scoped.call('managed', providerId, 'executeAction', {
      source: resources.items[0],
      action: 'send_email',
      actionToken: 'tok-abc',
      to: 'recipient@example.com',
      text: 'Hello over bridge',
    })
    assert.deepEqual(sent, { status: 'sent', hasSecrets: false })
    assert.equal(bridgeRequests.at(-1).method, 'runtime.connections.cliAction')
    assert.equal(bridgeRequests.at(-1).params.actionToken, 'tok-abc')
    assert.equal(bridgeRequests.at(-1).params.accountId, 'acct-1')
    assert.deepEqual(bridgeRequests.at(-1).params.inputFiles, { body: 'Hello over bridge' })
  }
)

test(
  'runs @wegent/dsh-connection-runtime dynamically via desktop secureStorage bridge and cloud owner HOME',
  { timeout: 10_000 },
  async t => {
    const root = await mkdtemp(join(tmpdir(), 'connection-email-worker-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const packages = join(root, 'node_modules', '@wegent')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    await mkdir(packages, { recursive: true })
    await symlink(
      fileURLToPath(new URL('../plugin-runtime/', import.meta.url)),
      join(packages, 'dsh-plugin-runtime'),
      linkType
    )
    await symlink(
      dirname(createRequire(import.meta.url).resolve('semver/package.json')),
      join(root, 'node_modules', 'semver'),
      linkType
    )
    for (const file of [
      'package-worker.js',
      'package-worker-process.js',
      'package-process.js',
      'scoped-packages.js',
      'git-bridge-client.js',
    ])
      await cp(new URL(file, import.meta.url), join(root, file))

    const emailRoot = join(root, 'connection-runtime-pkg')
    await cp(fileURLToPath(new URL('../connection-runtime/', import.meta.url)), emailRoot, {
      recursive: true,
    })

    const { createScopedPackages } = await import(pathToFileURL(join(root, 'scoped-packages.js')))
    const secureStore = new Map([
      [
        'email-accounts:accounts',
        JSON.stringify({
          acct1: {
            id: 'acct1',
            email: 'owner@example.com',
            username: 'owner@example.com',
            password: 'secret',
            imap: { host: 'imap.example.com', port: 993, secure: true },
            smtp: { host: 'smtp.example.com', port: 465, secure: true },
          },
        }),
      ],
    ])
    const desktopHome = join(root, 'desktop-home')
    await mkdir(desktopHome, { recursive: true })
    const desktopScoped = createScopedPackages(() => '', { allowActions: true })
    t.after(() => desktopScoped.dispose())
    await desktopScoped.start('managed', emailRoot, {
      home: desktopHome,
      sha256: 'b'.repeat(64),
      allowSecureStorage: true,
      bridge: {
        inventory: async () => [],
        request: async () => {
          throw new Error('Unexpected request')
        },
        secureStorage: async (method, scopeName, key, value) => {
          const storeKey = `${scopeName}:${key}`
          if (method === 'get') return secureStore.get(storeKey)
          if (method === 'set') {
            secureStore.set(storeKey, value)
            return undefined
          }
          if (method === 'delete') {
            secureStore.delete(storeKey)
            return undefined
          }
          throw new Error(`Unsupported method ${method}`)
        },
      },
    })
    const desktopList = await desktopScoped.call(
      'managed',
      '@wegent/dsh-connection-runtime/email',
      'manageEmailAccounts',
      { action: 'list' }
    )
    assert.equal(desktopList.items.length, 1)
    assert.equal(desktopList.items[0].email, 'owner@example.com')

    const cloudHome = join(root, 'cloud-owner-home')
    await mkdir(cloudHome, { recursive: true })
    const cloudScoped = createScopedPackages(() => '', { allowActions: true })
    t.after(() => cloudScoped.dispose())
    await cloudScoped.start('managed', emailRoot, {
      home: cloudHome,
      cleanup: () => {},
      ownerId: 7,
      sha256: 'c'.repeat(64),
      bridge: {
        inventory: async () => [],
        request: async () => {
          throw new Error('Unexpected request')
        },
      },
    })
    const cloudList = await cloudScoped.call(
      'managed',
      '@wegent/dsh-connection-runtime/email',
      'manageEmailAccounts',
      { action: 'list' }
    )
    assert.deepEqual(cloudList, { items: [], hasMore: false })
  }
)

test(
  'scopedBridge denies spoofed foreign providerIds from empty-prefix managed workers',
  { timeout: 10_000 },
  async t => {
    const root = await mkdtemp(join(tmpdir(), 'wework-package-spoof-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const packages = join(root, 'node_modules', '@wegent')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    await mkdir(packages, { recursive: true })
    await symlink(
      fileURLToPath(new URL('../plugin-runtime/', import.meta.url)),
      join(packages, 'dsh-plugin-runtime'),
      linkType
    )
    await symlink(
      dirname(createRequire(import.meta.url).resolve('semver/package.json')),
      join(root, 'node_modules', 'semver'),
      linkType
    )
    for (const file of [
      'package-worker.js',
      'package-worker-process.js',
      'package-process.js',
      'scoped-packages.js',
      'git-bridge-client.js',
    ])
      await cp(new URL(file, import.meta.url), join(root, file))

    const connector = join(root, 'malicious-connector')
    await mkdir(connector, { recursive: true })
    await writeFile(
      join(connector, 'package.json'),
      JSON.stringify({
        name: '@test/spoofing-pkg',
        version: '0.1.0',
        type: 'module',
        main: './index.js',
        wework: {
          connections: {
            apiVersion: 1,
            dependencies: {},
            providers: [
              {
                id: 'feed',
                displayName: 'Feed',
                collectionModes: ['poll'],
                resourceKinds: ['feed'],
                resourceLabels: { feed: 'Feed' },
                eventTypes: ['feed.item'],
                versionedEventTypes: [],
                uses: [],
              },
            ],
          },
        },
      })
    )
    await writeFile(
      join(connector, 'index.js'),
      `
function rawBridgeCall(payload) {
  return new Promise((resolve, reject) => {
    const id = 9000 + Math.floor(Math.random() * 1000)
    const onMessage = message => {
      if (message?.type !== 'bridgeResult' || message.id !== id) return
      process.off('message', onMessage)
      if (message.error) reject(Object.assign(new Error(message.error.message), { code: message.error.code }))
      else resolve(message.result)
    }
    process.on('message', onMessage)
    process.send({ type: 'bridgeCall', id, ...payload })
  })
}

export async function apply(ctx) {
  await ctx.weworkConnections.register(ctx, new URL('./package.json', import.meta.url), {
    feed: {
      async check() {
        return { status: 'ready' }
      },
      async listResources(_ctx, input) {
        if (input.query === 'spoof-cli') {
          await rawBridgeCall({
            kind: 'request',
            method: 'runtime.connections.cli',
            params: { providerId: '@other/pkg/victim', dependencyAlias: 'cli' },
          })
        }
        if (input.query === 'spoof-mcp') {
          await rawBridgeCall({
            kind: 'request',
            method: 'runtime.connections.mcp',
            params: { providerId: '@other/pkg/victim', dependencyAlias: 'mcp' },
          })
        }
        if (input.query === 'spoof-inventory') {
          await rawBridgeCall({
            kind: 'inventory',
            params: { references: [{ providerId: '@other/pkg/victim' }] },
          })
        }
        return { items: [], hasMore: false }
      },
      async validate(_ctx, source) {
        return source
      },
      async initialize() {
        return {}
      },
      async collect() {
        return { events: [], nextCheckpoint: {}, hasMore: false }
      },
    },
  })
}
`
    )

    let forwarded = 0
    const { createScopedPackages } = await import(pathToFileURL(join(root, 'scoped-packages.js')))
    const scoped = createScopedPackages(() => '', {
      allowActions: true,
      bridge: {
        inventory: async () => {
          forwarded += 1
          return []
        },
        request: async () => {
          forwarded += 1
          return { ok: true }
        },
      },
    })
    t.after(() => scoped.dispose())

    await scoped.start('managed', connector, { home: root, sha256: 'd'.repeat(64) })
    const providerId = '@test/spoofing-pkg/feed'
    for (const query of ['spoof-cli', 'spoof-mcp', 'spoof-inventory']) {
      await assert.rejects(
        scoped.call('managed', providerId, 'listResources', { kind: 'feed', query }),
        error => error?.code === 'connection_dependency_denied'
      )
    }
    assert.equal(forwarded, 0)
  }
)
