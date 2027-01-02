import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import JSZip from 'jszip'

import { waitForTerminalStatus } from '../test-support/export-status.mjs'

import { apply as applyConversationExport } from '../conversation-export/index.js'

async function loadClient({ setTimeoutImpl = setTimeout } = {}) {
  const source = await readFile(new URL('./client.js', import.meta.url), 'utf8')
  let registration
  const chunks = new Map()
  const listeners = new Map()
  const hostWindow = {
    __ModuleLoader__: {
      load(value) {
        if (value.chunk) chunks.set(value.chunk, value)
        else registration = value
      },
    },
    addEventListener(name, listener) {
      listeners.set(name, listener)
    },
    removeEventListener(name, listener) {
      if (listeners.get(name) === listener) listeners.delete(name)
    },
  }
  const sandbox = {
    Error,
    Object,
    Promise,
    String,
    Symbol,
    console,
    setTimeout: setTimeoutImpl,
    window: hostWindow,
  }
  vm.runInNewContext(source, sandbox)
  assert.ok(registration)
  const backendChunk = await readFile(
    new URL('./client.backend-request.js', import.meta.url),
    'utf8'
  )
  vm.runInNewContext(backendChunk, sandbox)

  const mountRefs = []
  const requireClient = specifier => {
    if (specifier === 'react-dom') {
      return {
        createPortal(node, container, key) {
          return { node, container, key }
        },
      }
    }
    if (specifier !== 'react') throw new Error(`Unexpected module: ${specifier}`)
    return {
      Fragment: Symbol('Fragment'),
      createElement(type, props, ...children) {
        if (typeof props?.ref === 'function') mountRefs.push(props.ref)
        return { type, props: { ...props, children } }
      },
      useCallback(callback) {
        return callback
      },
      useState(value) {
        return [value, () => {}]
      },
    }
  }
  const chunkExports = new Map()
  requireClient.async = async specifier => {
    const fileName = specifier.slice(2)
    if (!/^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/.test(fileName))
      throw new Error(`Unexpected chunk: ${specifier}`)
    if (chunkExports.has(fileName)) return chunkExports.get(fileName)
    const registration = chunks.get(fileName)
    if (!registration) throw new Error(`Missing chunk registration: ${fileName}`)
    const exports = registration.factory(requireClient)
    chunkExports.set(fileName, exports)
    return exports
  }
  const exports = registration.factory(requireClient)
  return {
    exports,
    hostWindow,
    listeners,
    mountRoot: (container = {}) => mountRefs.at(-1)(container),
  }
}

test('registers Wework as the DSH root application', async () => {
  const client = await loadClient()
  const registrations = []
  const context = {
    effect(factory) {
      return factory()
    },
    provide(name, value) {
      this[name] = value
    },
    slots: {
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
    weworkDesktop: {
      dialog: {},
    },
  }

  assert.deepEqual(Array.from(client.exports.inject), ['slots', 'weworkDesktop'])
  client.exports.apply(context)
  assert.equal(context.wework.host, context.weworkDesktop)
  assert.equal(context.wework.ui, undefined)
  const registration = registrations.find(entry => entry.options.name === 'root')
  assert.equal(registration.options.name, 'root')
  assert.equal(registration.options.priority, -100)
  assert.equal(
    JSON.stringify(registration.options.children),
    JSON.stringify({
      'wework.internal.catalog': { kind: 'single', scope: 'root' },
      'wework.internal.shell': { kind: 'single', scope: 'root' },
      'wework.internal.workspace': { kind: 'single', scope: 'root' },
    })
  )
  assert.equal(registrations.length, 4)
  const workspaceGroup = registrations.find(
    entry => entry.options.name === 'wework.internal.workspace'
  )
  assert.equal(workspaceGroup.options.children['wework.composer.action'].scope, 'session-maybe')
  assert.equal(workspaceGroup.options.children['wework.workspace.tab'].scope, 'session-maybe')
  assert.equal(workspaceGroup.options.children['wework.task.status'].scope, 'root')
  assert.equal(typeof registration.component, 'function')
})

test('registers telemetry sinks with Cordis lifecycle cleanup', async () => {
  const client = await loadClient()
  const runtime = client.exports.createExtensionRuntime()
  const cleanups = []
  const owner = {
    effect(factory) {
      const cleanup = factory()
      cleanups.push(cleanup)
      return cleanup
    },
  }
  const sink = {
    id: 'internal',
    protocol: 'telemetry-sink/v1',
    accept() {},
  }

  runtime.service.telemetry.sinks.register(owner, sink)
  assert.equal(runtime.service.telemetry.sinks.list()[0].id, sink.id)
  assert.throws(
    () => runtime.service.telemetry.sinks.register(owner, { ...sink, accept: undefined }),
    /requires accept\(\)/
  )
  assert.throws(
    () =>
      runtime.service.telemetry.sinks.register(owner, { ...sink, protocol: 'telemetry-sink/v0' }),
    /protocol/
  )

  for (const cleanup of cleanups.reverse()) cleanup()
  assert.equal(runtime.service.telemetry.sinks.list().length, 0)
})

test('projects native DSH sidebar slot entries into Wework containers', async () => {
  const client = await loadClient()
  const registrations = []
  const context = {
    effect(factory) {
      return factory()
    },
    provide(name, value) {
      this[name] = value
    },
    slots: {
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
      entriesOfSlot() {
        return [
          {
            component: () => null,
            options: { id: 'inspector', label: 'Inspector', order: 20 },
          },
        ]
      },
      subscribe() {
        return () => {}
      },
    },
  }
  client.exports.apply(context)
  context.wework.contributions.register(context, 'wework.workspace.sidebar.tab', {
    id: 'inspector',
    icon: 'search',
    placement: 'secondary',
  })
  const renderCalls = []
  const Root = registrations.find(entry => entry.options.name === 'root').component
  const WorkspaceGroup = registrations.find(
    entry => entry.options.name === 'wework.internal.workspace'
  ).component
  Root({
    renderSlot(name, props, options) {
      renderCalls.push({ name, props, options })
      return { name, props, options }
    },
  })
  const cleanup = client.mountRoot()
  assert.deepEqual(
    JSON.parse(
      JSON.stringify(client.hostWindow.__WEWORK_DSH_UI__.getEntries('wework.workspace.sidebar.tab'))
    ),
    [
      {
        icon: 'search',
        placement: 'secondary',
        id: 'inspector',
        label: 'Inspector',
        order: 20,
      },
    ]
  )

  const container = {}
  const props = { visible: true }
  const mounted = client.hostWindow.__WEWORK_DSH_UI__.attach(
    'wework.workspace.sidebar.tab',
    'inspector',
    container,
    props
  )
  Root({
    renderSlot() {
      return null
    },
  })
  const projected = WorkspaceGroup({
    renderSlot(name, owner, options) {
      renderCalls.push({ name, props: owner, options })
      return { name, owner, options }
    },
    revision: 1,
  })
  const portal = projected.props.children[0]
  assert.equal(portal.container, container)
  assert.equal(
    JSON.stringify(renderCalls.at(-1)),
    JSON.stringify({
      name: 'wework.workspace.sidebar.tab',
      props,
      options: { only: 'inspector' },
    })
  )

  mounted.dispose()
  cleanup()
})

test('keeps descriptors separate from native DSH slot components', async () => {
  const client = await loadClient()
  const registrations = []
  const ctx = {
    effect(factory) {
      return factory()
    },
    provide(name, value) {
      this[name] = value
    },
    slots: {
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
  const Component = () => null
  const descriptor = {
    id: 'quality-dashboard',
    label: 'Quality dashboard',
    order: 20,
    path: '/quality',
    telemetryFeature: 'quality',
  }

  client.exports.apply(ctx)
  ctx.wework.contributions.register(ctx, 'wework.workspace.tab', descriptor)
  ctx.slots.register(
    {
      name: 'wework.workspace.tab',
      id: descriptor.id,
      label: descriptor.label,
      order: descriptor.order,
    },
    Component
  )

  assert.equal(registrations.length, 5)
  assert.equal(
    JSON.stringify(registrations[4].options),
    JSON.stringify({
      name: 'wework.workspace.tab',
      id: 'quality-dashboard',
      label: 'Quality dashboard',
      order: 20,
    })
  )
  assert.equal(registrations[4].component, Component)
  assert.equal(Component.wework, undefined)
  assert.equal(ctx.wework.contributions.get('wework.workspace.tab', descriptor.id).path, '/quality')
})

test('rejects unnamed bottom-panel contributions at registration', async () => {
  const client = await loadClient()
  const runtime = client.exports.createExtensionRuntime()
  const owner = { effect: factory => factory() }

  assert.throws(
    () =>
      runtime.service.contributions.register(owner, 'wework.workspace.bottom-panel.tab', {
        id: 'quality.bottom-panel',
        label: ' ',
      }),
    /Bottom panel contribution label must be a non-empty string/
  )
})

test('projects native DSH workspace tab entries into Wework surfaces', async () => {
  const client = await loadClient()
  const registrations = []
  const context = {
    effect(factory) {
      return factory()
    },
    provide(name, value) {
      this[name] = value
    },
    slots: {
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
      entriesOfSlot(name) {
        if (name === 'wework.statusbar.tools') {
          const label = () => (context.wework.context.get('dashboard.visible') ? 'Hide' : 'Show')
          return [{ options: { id: 'toggle', label } }]
        }
        return name === 'wework.workspace.tab'
          ? [{ options: { id: 'dashboard', label: 'Dashboard', order: 5 } }]
          : []
      },
      subscribe() {
        return () => {}
      },
    },
  }
  client.exports.apply(context)
  const Root = registrations.find(entry => entry.options.name === 'root').component
  const WorkspaceGroup = registrations.find(
    entry => entry.options.name === 'wework.internal.workspace'
  ).component
  Root({ renderSlot: () => null })
  const cleanup = client.mountRoot()
  assert.equal(
    JSON.stringify(client.hostWindow.__WEWORK_DSH_UI__.getEntries('wework.workspace.tab')),
    JSON.stringify([{ id: 'dashboard', label: 'Dashboard', order: 5 }])
  )

  const container = {}
  const runtime = client.hostWindow.__WEWORK_DSH_UI__
  const tabs = runtime.getEntries('wework.workspace.tab')
  const removeItem = context.wework.contributions.register(context, 'wework.statusbar.item', {
    id: 'dashboard.status',
  })
  const items = runtime.getEntries('wework.statusbar.item')
  assert.equal(items[0].id, 'dashboard.status')
  const unset = context.wework.context.set(context, 'dashboard.visible', true)
  assert.equal(runtime.getEntries('wework.statusbar.item'), items)
  assert.equal(runtime.getEntries('wework.statusbar.tools')[0].label, 'Hide')
  unset()
  assert.equal(runtime.getEntries('wework.statusbar.tools')[0].label, 'Show')
  removeItem()
  assert.equal(runtime.getEntries('wework.statusbar.item').length, 0)
  assert.equal(runtime.getEntries('wework.workspace.tab'), tabs)

  const props = { visible: true, tab: { id: 'workspace-1' } }
  client.hostWindow.__WEWORK_DSH_UI__.attach('wework.workspace.tab', 'dashboard', container, props)
  Root({ renderSlot: () => null })
  const rendered = WorkspaceGroup({
    renderSlot(name, owner, options) {
      return { name, owner, options }
    },
    revision: 1,
  })
  const portal = rendered.props.children[0]
  assert.equal(portal.container, container)
  assert.equal(portal.node.name, 'wework.workspace.tab')
  assert.equal(portal.node.owner, props)
  assert.equal(portal.node.options.only, 'dashboard')
  cleanup()
})

test('registers scoped commands and removes them with their Cordis owner', async () => {
  const client = await loadClient()
  const runtime = client.exports.createExtensionRuntime()
  const cleanups = []
  const owner = {
    effect(factory) {
      const cleanup = factory()
      cleanups.push(cleanup)
      return cleanup
    },
  }

  const calls = []
  runtime.service.commands.register(
    owner,
    {
      id: 'quality.refresh',
      title: 'Refresh quality',
      enablement: { key: 'workspace.ready', equals: true },
    },
    async (args, invocation) => {
      calls.push({ args, invocation })
      return 'refreshed'
    }
  )

  await assert.rejects(runtime.service.commands.execute('quality.refresh'), /Command is disabled/)
  runtime.service.context.set(owner, 'workspace.ready', true)
  assert.equal(
    await runtime.service.commands.execute(
      'quality.refresh',
      { full: true },
      { commandId: 'spoofed.command', source: 'keybinding' }
    ),
    'refreshed'
  )
  assert.equal(
    JSON.stringify(calls),
    JSON.stringify([
      {
        args: { full: true },
        invocation: { source: 'keybinding', commandId: 'quality.refresh' },
      },
    ])
  )

  for (const cleanup of cleanups.reverse()) cleanup()
  assert.equal(runtime.service.commands.get('quality.refresh'), null)
  assert.equal(runtime.service.context.get('workspace.ready'), undefined)
})

test('calls lifecycle-safe plugin backends through the shared runtime', async () => {
  const client = await loadClient()
  const calls = []
  const runtime = client.exports.createExtensionRuntime({
    fetch: async (path, options) => {
      calls.push([path, JSON.parse(options.body)])
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, result: { languages: ['TypeScript'] } }
        },
      }
    },
  })

  const backend = runtime.service.backend.scope('workspace-copilot')
  assert.equal(
    JSON.stringify(await backend.request('analyze', { cwd: '/workspace' })),
    JSON.stringify({ languages: ['TypeScript'] })
  )
  assert.equal(
    JSON.stringify(calls),
    JSON.stringify([
      [
        '/wework/plugins/v1/rpc',
        {
          plugin: 'workspace-copilot',
          method: 'analyze',
          params: { cwd: '/workspace' },
        },
      ],
    ])
  )

  runtime.dispose()
  await assert.rejects(backend.request('analyze'), /disposed/)
})

test('retries a plugin backend that is not registered yet', async () => {
  const client = await loadClient()
  let attempts = 0
  const runtime = client.exports.createExtensionRuntime({
    fetch: async () => {
      attempts += 1
      if (attempts === 1) {
        return {
          ok: false,
          status: 404,
          async json() {
            return {
              ok: false,
              error: { code: 'plugin_not_found', message: 'not registered', retryable: false },
            }
          },
        }
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, result: { enabled: true } }
        },
      }
    },
  })

  const backend = runtime.service.backend.scope('wework-internal-telemetry')
  assert.deepEqual(await backend.request('ready', {}), { enabled: true })
  assert.equal(attempts, 2)
  runtime.dispose()
})

test('stops retrying when a plugin backend does not register in time', async () => {
  const delayed = []
  const client = await loadClient({
    setTimeoutImpl(resolve) {
      delayed.push(resolve)
      return delayed.length
    },
  })
  let attempts = 0
  const runtime = client.exports.createExtensionRuntime({
    fetch: async () => {
      attempts += 1
      return {
        ok: false,
        status: 404,
        async json() {
          return {
            ok: false,
            error: { code: 'plugin_not_found', message: 'not registered', retryable: false },
          }
        },
      }
    },
  })

  const backend = runtime.service.backend.scope('wework-internal-telemetry')
  const request = backend.request('ready', {})
  for (let retry = 0; retry < 8; retry += 1) {
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(delayed.length, 1)
    delayed.shift()()
  }

  await assert.rejects(request, /not registered/)
  assert.equal(attempts, 9)
  runtime.dispose()
})

test('does not retry a plugin backend request after its transport loses the response', async () => {
  const client = await loadClient()
  let attempts = 0
  const runtime = client.exports.createExtensionRuntime({
    fetch: async () => {
      attempts += 1
      if (attempts === 1)
        throw new TypeError('Failed to fetch after the handler wrote the response')
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, result: { enabled: true } }
        },
      }
    },
  })

  const backend = runtime.service.backend.scope('wework-internal-telemetry')
  await assert.rejects(backend.request('ready', {}), /Plugin backend is unreachable/)
  assert.equal(attempts, 1)
  runtime.dispose()
})

test(
  'does not duplicate a conversation export write after its response is lost',
  { timeout: 30_000 },
  async t => {
    const root = await mkdtemp(join(tmpdir(), 'wework-backend-retry-'))
    const destination = join(root, 'conversation.zip')
    let registration
    const cleanups = []
    applyConversationExport({
      effect(factory) {
        cleanups.push(factory())
      },
      weworkPluginRuntime: {
        register(_owner, value) {
          registration = value
        },
      },
    })
    const { exportTaskId } = await registration.methods.start({
      path: destination,
      archive: true,
      documentName: 'conversation.md',
      assetCount: 1,
    })
    const calls = new Map()
    const client = await loadClient()
    const runtime = client.exports.createExtensionRuntime({
      fetch: async (_path, options) => {
        const request = JSON.parse(options.body)
        const count = (calls.get(request.method) ?? 0) + 1
        calls.set(request.method, count)
        const result = await registration.methods[request.method](request.params)
        if (count === 1) throw new TypeError('Response lost after the handler wrote the export')
        return {
          ok: true,
          status: 200,
          async json() {
            return { ok: true, result }
          },
        }
      },
    })
    const backend = runtime.service.backend.scope('conversation-export')

    await assert.rejects(
      backend.request('append', { exportTaskId, content: 'hello\\n' }),
      /Plugin backend is unreachable/
    )
    await assert.rejects(
      backend.request('appendAsset', {
        exportTaskId,
        archivePath: 'attachments/hello.txt',
        contentBase64: Buffer.from('hello\\n').toString('base64'),
      }),
      /Plugin backend is unreachable/
    )
    assert.deepEqual(
      [...calls],
      [
        ['append', 1],
        ['appendAsset', 1],
      ]
    )

    await registration.methods.finish({ exportTaskId })
    const status = await waitForTerminalStatus(registration.methods, exportTaskId, t.signal)
    const archive = await JSZip.loadAsync(await readFile(destination))
    assert.equal(status.state, 'completed')
    assert.equal(await archive.file('conversation.md').async('string'), 'hello\\n')
    assert.equal(await archive.file('attachments/hello.txt').async('string'), 'hello\\n')

    runtime.dispose()
    for (const cleanup of cleanups) cleanup()
    await rm(root, { recursive: true, force: true })
  }
)

test('does not send a delayed retry after the extension runtime is disposed', async () => {
  let resolveDelay
  const client = await loadClient({
    setTimeoutImpl(resolve) {
      resolveDelay = resolve
      return 0
    },
  })
  let attempts = 0
  const runtime = client.exports.createExtensionRuntime({
    fetch: async () => {
      attempts += 1
      if (attempts === 1) {
        return {
          ok: false,
          status: 404,
          async json() {
            return {
              ok: false,
              error: { code: 'plugin_not_found', message: 'not registered', retryable: false },
            }
          },
        }
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, result: { enabled: true } }
        },
      }
    },
  })

  const backend = runtime.service.backend.scope('wework-internal-telemetry')
  const request = backend.request('ready', {})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(typeof resolveDelay, 'function')

  runtime.dispose()
  resolveDelay()

  await assert.rejects(request, /disposed/)
  assert.equal(attempts, 1)
})

test('surfaces plugin backend failures that retrying cannot fix', async () => {
  const client = await loadClient()
  let attempts = 0
  const runtime = client.exports.createExtensionRuntime({
    fetch: async () => {
      attempts += 1
      return {
        ok: false,
        status: 404,
        async json() {
          return {
            ok: false,
            error: { code: 'method_not_found', message: 'missing method', retryable: false },
          }
        },
      }
    },
  })

  const backend = runtime.service.backend.scope('wework-internal-telemetry')
  await assert.rejects(backend.request('ready', {}), /missing method/)
  assert.equal(attempts, 1)
  runtime.dispose()
})

test('filters menus and keybindings through shared context expressions', async () => {
  const client = await loadClient()
  const runtime = client.exports.createExtensionRuntime()
  const owner = {
    effect(factory) {
      return factory()
    },
  }

  runtime.service.commands.register(
    owner,
    { id: 'workspace.inspect', title: 'Inspect workspace' },
    () => {}
  )
  runtime.service.menus.register(owner, 'workspace.title', {
    id: 'workspace.inspect.menu',
    command: 'workspace.inspect',
    order: 20,
    when: { all: ['workspace.ready', { key: 'workspace.kind', equals: 'local' }] },
    enablement: { key: 'workspace.writable', equals: true },
  })
  runtime.service.keybindings.register(owner, {
    id: 'workspace.inspect.keybinding',
    command: 'workspace.inspect',
    key: 'Command+Shift+I',
    when: 'workspace.ready',
  })

  assert.equal(runtime.service.menus.list('workspace.title').length, 0)
  assert.equal(runtime.service.keybindings.list().length, 0)
  runtime.service.context.set(owner, 'workspace.ready', true)
  runtime.service.context.set(owner, 'workspace.kind', 'local')
  assert.equal(runtime.service.menus.list('workspace.title')[0].enabled, false)
  assert.equal(runtime.service.keybindings.list().length, 1)
  runtime.service.context.set(owner, 'workspace.writable', true)
  assert.equal(runtime.service.menus.list('workspace.title')[0].enabled, true)
})

test('localizes standalone plugin copy without private Wework imports', async () => {
  const client = await loadClient()
  let locale = 'zh-CN'
  const runtime = client.exports.createExtensionRuntime({ locale: () => locale })

  assert.equal(runtime.service.localization.getLocale(), 'zh-CN')
  assert.equal(runtime.service.localization.translate({ en: 'Refresh', 'zh-CN': '刷新' }), '刷新')
  locale = 'en-US'
  assert.equal(
    runtime.service.localization.translate({ en: 'Refresh', 'zh-CN': '刷新' }),
    'Refresh'
  )
  locale = 'zh'
  assert.equal(runtime.service.localization.translate({ en: 'Refresh', 'zh-CN': '刷新' }), '刷新')
  assert.equal(runtime.service.localization.translate({ fr: 'Actualiser' }, 'Fallback'), 'Fallback')
})

test('restores overlapping context contributions regardless of disposal order', async () => {
  const client = await loadClient()
  const runtime = client.exports.createExtensionRuntime()
  const owner = { effect: factory => factory() }

  const disposeFirst = runtime.service.context.set(owner, 'workspace.mode', 'first')
  const disposeSecond = runtime.service.context.set(owner, 'workspace.mode', 'second')
  assert.equal(runtime.service.context.get('workspace.mode'), 'second')

  disposeFirst()
  assert.equal(runtime.service.context.get('workspace.mode'), 'second')
  disposeSecond()
  assert.equal(runtime.service.context.get('workspace.mode'), undefined)
})

test('publishes searchable composer references through shared context', async () => {
  const client = await loadClient()
  const runtime = client.exports.createExtensionRuntime()
  const owner = {
    effect(factory) {
      return factory()
    },
  }

  runtime.service.composer.references.register(owner, {
    id: 'quality.report',
    title: 'Quality report',
    reference: '[$Quality](quality://report)',
    when: 'workspace.ready',
    enablement: 'workspace.writable',
  })

  assert.equal(runtime.service.composer.references.list().length, 0)
  runtime.service.context.set(owner, 'workspace.ready', true)
  assert.equal(runtime.service.composer.references.list()[0].enabled, false)
  runtime.service.context.set(owner, 'workspace.writable', true)
  assert.equal(runtime.service.composer.references.list()[0].enabled, true)
  assert.equal(
    runtime.service.composer.references.list()[0].reference,
    '[$Quality](quality://report)'
  )
})

test('registers lifecycle-scoped chat, testing, and environment providers', async () => {
  const client = await loadClient()
  const runtime = client.exports.createExtensionRuntime()
  const cleanups = []
  const owner = {
    effect(factory) {
      const cleanup = factory()
      cleanups.push(cleanup)
      return cleanup
    },
  }

  runtime.service.chat.providers.register(owner, {
    id: 'assistant',
    label: 'Assistant',
    async prepareContext(request) {
      return { text: `Context for ${request.workspacePath}` }
    },
  })
  runtime.service.testing.providers.register(owner, {
    id: 'tests',
    label: 'Tests',
    async discover(request) {
      return { path: request.workspacePath, tests: ['unit'] }
    },
    async run(request) {
      return { state: 'passed', testIds: request.testIds }
    },
  })
  runtime.service.environments.providers.register(owner, {
    id: 'containers',
    label: 'Containers',
    async inspect(request) {
      return { path: request.workspacePath, state: 'local' }
    },
    async prepare(request) {
      return { path: request.workspacePath, state: request.target }
    },
  })

  assert.equal(
    (await runtime.service.chat.prepareContext('assistant', { workspacePath: '/workspace' })).text,
    'Context for /workspace'
  )
  assert.deepEqual(
    JSON.parse(
      JSON.stringify(
        await runtime.service.testing.discover('tests', { workspacePath: '/workspace' })
      )
    ),
    { path: '/workspace', tests: ['unit'] }
  )
  assert.equal(
    (
      await runtime.service.environments.prepare('containers', {
        workspacePath: '/workspace',
        target: 'devcontainer',
      })
    ).state,
    'devcontainer'
  )

  for (const cleanup of cleanups) cleanup()
  assert.equal(runtime.service.chat.providers.list().length, 0)
  assert.equal(runtime.service.testing.providers.list().length, 0)
  assert.equal(runtime.service.environments.providers.list().length, 0)
})

test('binds the active Composer without exposing a second editor registry', async () => {
  const client = await loadClient()
  const runtime = client.exports.createExtensionRuntime()
  let value = 'before'
  let focused = false
  const dispose = runtime.service.composer.bind({
    focus() {
      focused = true
    },
    getValue() {
      return value
    },
    insertText(text) {
      value += text
    },
    setValue(next) {
      value = next
    },
  })

  assert.equal(runtime.service.composer.getValue(), 'before')
  runtime.service.composer.insertText(' after')
  runtime.service.composer.focus()
  assert.equal(value, 'before after')
  assert.equal(focused, true)
  runtime.service.composer.setValue('replaced')
  assert.equal(value, 'replaced')
  dispose()
  assert.throws(() => runtime.service.composer.insertText('missing'), /No active Wework composer/)
})

test('binds the conversation transcript controller for client plugins', async () => {
  const client = await loadClient()
  const runtime = client.exports.createExtensionRuntime()
  const reference = { deviceId: 'device-1', taskId: 'task-1' }
  const snapshot = { reference, title: 'Conversation', turns: [] }
  const dispose = runtime.bindConversationController({
    async getTranscript(value) {
      assert.deepEqual(value, reference)
      return snapshot
    },
    async readAssetChunk(value, request) {
      assert.deepEqual(value, reference)
      assert.deepEqual(request, { path: '/tmp/image.png', offset: 0, length: 4 })
      return { chunkBase64: 'AQIDBA==', bytesRead: 4, eof: true, size: 4 }
    },
  })

  assert.deepEqual(
    JSON.parse(JSON.stringify(await runtime.service.conversations.getTranscript(reference))),
    snapshot
  )
  assert.deepEqual(
    JSON.parse(
      JSON.stringify(
        await runtime.service.conversations.readAssetChunk(reference, {
          path: '/tmp/image.png',
          offset: 0,
          length: 4,
        })
      )
    ),
    { chunkBase64: 'AQIDBA==', bytesRead: 4, eof: true, size: 4 }
  )
  assert.equal(runtime.host.conversations.bind, undefined)
  dispose()
  await assert.rejects(
    async () => runtime.service.conversations.getTranscript(reference),
    /No active Wework conversation controller/
  )
})

test('exposes only the save dialog capability to contribution modules', async () => {
  const client = await loadClient()
  const calls = []
  const runtime = client.exports.createExtensionRuntime({
    async saveDialog(options) {
      calls.push(options)
      return { canceled: false, filePath: '/tmp/conversation.html' }
    },
  })

  assert.deepEqual(
    JSON.parse(
      JSON.stringify(
        await runtime.host.dialog.save({
          defaultPath: 'conversation.html',
        })
      )
    ),
    { canceled: false, filePath: '/tmp/conversation.html' }
  )
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ defaultPath: 'conversation.html' }])
  assert.equal('host' in runtime.host, false)
})

test('provides namespaced state and validated configuration', async () => {
  const client = await loadClient()
  const values = new Map()
  const runtime = client.exports.createExtensionRuntime({
    storage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: key => values.delete(key),
    },
  })
  const owner = {
    effect(factory) {
      return factory()
    },
  }

  const state = runtime.service.storage.scope('quality')
  state.set('last-run', { passed: 4 })
  assert.equal(JSON.stringify(state.get('last-run')), JSON.stringify({ passed: 4 }))
  values.set('wework.plugin.quality.corrupted', '{invalid')
  assert.equal(state.get('corrupted', 'fallback'), 'fallback')

  runtime.service.configuration.register(owner, {
    id: 'quality',
    title: 'Quality',
    defaults: { threshold: 80 },
    validate(value) {
      if (value.threshold < 0) throw new Error('Threshold is invalid')
    },
  })
  values.set('wework.plugin.configuration.quality', '{invalid')
  assert.equal(runtime.service.configuration.get('quality').threshold, 80)
  assert.equal(runtime.service.configuration.update('quality', { threshold: 90 }).threshold, 90)
  assert.throws(
    () => runtime.service.configuration.update('quality', { threshold: -1 }),
    /Threshold is invalid/
  )
})

test('does not expose a credential registry through either renderer SDK surface', async () => {
  const client = await loadClient()
  const runtime = client.exports.createExtensionRuntime()
  assert.equal('secrets' in runtime.service, false)
  assert.equal('secrets' in runtime.host, false)
})

test('mounts the Wework bundle with the active DSH context', async () => {
  const client = await loadClient()
  const context = { slots: {} }
  const disposeCalls = []
  const container = {}
  client.hostWindow.__WEWORK_APP_RUNTIME__ = {
    async mount(target, receivedContext) {
      assert.equal(target, container)
      assert.equal(receivedContext, context)
      return () => disposeCalls.push('disposed')
    },
  }

  context.slots.entriesOfSlot = () => []
  context.slots.subscribe = () => () => {}
  const Root = client.exports.createWeworkRoot(context, client.hostWindow)
  const element = Root({ renderSlot: () => null })
  const appRoot = element.props.children[0]
  assert.equal(appRoot.props['data-testid'], 'wework-dsh-root')
  const cleanup = client.mountRoot(container)
  await Promise.resolve()
  cleanup()
  assert.deepEqual(disposeCalls, ['disposed'])
})

test('waits for the Wework application bundle when it loads after DSH plugins', async () => {
  const client = await loadClient()
  const context = { slots: {} }
  const container = {}
  let mounted = false
  context.slots.entriesOfSlot = () => []
  context.slots.subscribe = () => () => {}
  const Root = client.exports.createWeworkRoot(context, client.hostWindow)
  Root({ renderSlot: () => null })
  const cleanup = client.mountRoot(container)

  assert.equal(client.listeners.has(client.exports.APP_RUNTIME_READY_EVENT), true)
  client.hostWindow.__WEWORK_APP_RUNTIME__ = {
    async mount() {
      mounted = true
      return () => {}
    },
  }
  client.listeners.get(client.exports.APP_RUNTIME_READY_EVENT)()
  await Promise.resolve()
  assert.equal(mounted, true)
  cleanup()
})
