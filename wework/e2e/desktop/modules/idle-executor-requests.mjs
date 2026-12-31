import assert from 'node:assert/strict'

const EXECUTOR_PATH = '/wework/executor/v1'
const READ_PLUGIN_MANIFEST = 'executor.plugins.manifest.read'
const READ_COMPOSER_CATALOG = 'runtime.composer.catalog.read'
const ONCE_AT_STARTUP = new Set(['todos.my_work', 'runtime.automation_runs.missed'])
const BOOTSTRAP_REQUESTS = new Set([
  'runtime.keybindings.get',
  'executor.backend.configure',
  'runtime.connectors.clear',
  'runtime.codex.runtime_config.update',
  'runtime.codex.ensure_started',
  'runtime.models.sync_creation_profiles',
  'runtime.codex.models.list',
  'runtime.runner.catalog',
  READ_COMPOSER_CATALOG,
  'executor.plugins.initialize_bundled_marketplace',
  'runtime.codex.plugin.reconcile_bundled_marketplace',
  'runtime.codex.plugin.sync_bundled',
  'executor.plugins.personal.list',
  'executor.plugins.store.list',
  'executor.plugins.links.list',
  READ_PLUGIN_MANIFEST,
  'executor.codex_home.config.read',
  'codex.app_server_request',
  'device.execute_command',
  'projects.list',
  'files.list',
  'todos.list',
  ...ONCE_AT_STARTUP,
])

/** Retain protocol identity and flags, never RPC bodies, headers or query strings. */
export function summarizeExecutorTraffic(events) {
  const navigation = events.find(
    event => event.method === 'Network.requestWillBeSent' && event.params.type === 'Document'
  )
  assert.ok(navigation, 'The real main renderer was not reloaded during observation')
  const navigationLoaderId = navigation.params.loaderId
  const navigationFrameId = navigation.params.frameId
  const responses = new Map()
  const failures = new Set()
  const pluginImages = new Set()
  const pluginManifests = new Set()
  for (const event of events) {
    if (event.method === 'Network.responseReceived')
      responses.set(event.params.requestId, event.params.response.status)
    if (event.method === 'Network.loadingFailed') failures.add(event.params.requestId)
  }
  return events.flatMap(event => {
    if (event.method !== 'Network.requestWillBeSent' || event.timestamp < navigation.timestamp)
      return []
    // Requests emitted by the outgoing document before reload commits carry the old loaderId.
    if (
      navigationLoaderId &&
      event.params.loaderId &&
      (!navigationFrameId || !event.params.frameId || event.params.frameId === navigationFrameId) &&
      event.params.loaderId !== navigationLoaderId
    ) {
      return []
    }
    const { request, requestId } = event.params
    const url = new URL(request.url)
    const path = url.pathname
    if (path !== EXECUTOR_PATH && !path.startsWith(`${EXECUTOR_PATH}/`)) return []
    const transport = {
      at: event.timestamp,
      status: responses.get(requestId),
      failed: failures.has(requestId),
    }
    if (path === `${EXECUTOR_PATH}/plugin-image`) {
      assert.ok(
        request.method === 'GET' && event.params.type === 'Image',
        'Unexpected plugin image request'
      )
      const imagePath = url.searchParams.get('path')
      assert.ok(imagePath && url.searchParams.size === 1, 'Invalid plugin image request')
      const repeated = pluginImages.has(imagePath)
      pluginImages.add(imagePath)
      return [{ ...transport, resource: 'plugin-image', repeated }]
    }
    let method = path === EXECUTOR_PATH ? 'executor.describe' : 'executor.events'
    let params = {}
    if (path === `${EXECUTOR_PATH}/rpc`) {
      let body
      try {
        body = JSON.parse(request.postData)
      } catch {
        assert.fail('Executor RPC request is not valid JSON')
      }
      assert.equal(typeof body?.method, 'string', 'Executor RPC method is missing')
      method = body.method
      params = body.params ?? {}
    } else {
      assert.ok(
        [EXECUTOR_PATH, `${EXECUTOR_PATH}/events`].includes(path),
        'Unexpected Executor route'
      )
    }
    let manifestRead
    if (method === READ_PLUGIN_MANIFEST) {
      const { marketplacePath, pluginName } = params
      assert.ok(
        typeof marketplacePath === 'string' &&
          marketplacePath &&
          typeof pluginName === 'string' &&
          pluginName,
        'Plugin manifest read has no source identity'
      )
      const key = JSON.stringify([marketplacePath, pluginName])
      manifestRead = { repeated: pluginManifests.has(key) }
      pluginManifests.add(key)
    }
    return [
      {
        method,
        ...transport,
        pendingOnly: params.pendingOnly === true,
        preferCached: params.preferCached === true,
        ...manifestRead,
        ...(method === 'runtime.stand_in.telemetry.configure'
          ? { consentEnabled: params.enabled }
          : {}),
      },
    ]
  })
}

export function assertIdleExecutorTraffic(rows, windows) {
  const count = method => rows.filter(row => row.method === method).length
  assert.equal(
    count('runtime.worktrees.capabilities'),
    1,
    'Startup rediscovered worktree capabilities'
  )
  assert.equal(
    count('runtime.stand_in.telemetry.configure'),
    1,
    'Consent was written more than once'
  )
  assert.equal(count('executor.events'), 1, 'Renderer subscribers opened duplicate SSE streams')
  for (const method of ONCE_AT_STARTUP) {
    assert.equal(count(method), 1, method + ' must load once at startup')
    assert.equal(rows.find(row => row.method === method).status, 200, method + ' failed at startup')
  }
  assert.ok(count('runtime.runner.catalog') <= 2, 'Startup reloaded the execution tool catalog')
  assert.ok(count(READ_COMPOSER_CATALOG) <= 1, 'Startup reloaded the composer catalog')
  const consent = rows.find(row => row.method === 'runtime.stand_in.telemetry.configure')
  assert.equal(consent.consentEnabled, false, 'The isolated fixture must decline telemetry')
  assert.equal(consent.status, 200, 'Consent synchronization did not succeed')
  for (const row of rows) {
    assert.equal(row.failed, false, `Executor transport failed: ${row.method ?? row.resource}`)
    if (row.resource === 'plugin-image') {
      assert.equal(row.status, 200, 'Plugin image did not load')
      continue
    }
    assert.ok(row.status === undefined || row.status === 200, `Executor RPC failed: ${row.method}`)
    assert.ok(
      [
        'executor.describe',
        'executor.events',
        'runtime.tasks.list',
        'runtime.worktrees.capabilities',
        'runtime.stand_in.telemetry.configure',
      ].includes(row.method) || BOOTSTRAP_REQUESTS.has(row.method),
      `Unclassified Executor request: ${row.method}`
    )
  }
  for (const window of windows) {
    assert.ok(window.end - window.start >= 6_000, `${window.name} did not cross a poll interval`)
    const observed = rows.filter(row => row.at >= window.start && row.at <= window.end)
    assert.ok(
      !observed.some(row => row.resource === 'plugin-image' && row.repeated),
      `${window.name} reloaded plugin images while idle`
    )
    assert.ok(
      !observed.some(
        row => row.method === READ_PLUGIN_MANIFEST && (row.repeated || window.name === 'background')
      ),
      `${window.name} reread plugin manifests while idle`
    )
    const pending = observed.filter(row => row.method === 'runtime.tasks.list')
    assert.ok(pending.length > 0, `${window.name} stopped pending-interaction discovery`)
    assert.ok(
      observed.some(row => row.method === 'executor.describe'),
      `${window.name} lost identity checks`
    )
    for (const row of pending)
      assert.ok(
        row.pendingOnly && row.preferCached,
        `${window.name} reloaded the full task catalog`
      )
    assert.ok(
      !observed.some(row =>
        [
          'runtime.worktrees.capabilities',
          'runtime.stand_in.telemetry.configure',
          'executor.events',
          ...ONCE_AT_STARTUP,
          'runtime.runner.catalog',
          READ_COMPOSER_CATALOG,
        ].includes(row.method)
      ),
      `${window.name} repeated startup configuration or discovery`
    )
  }
}
