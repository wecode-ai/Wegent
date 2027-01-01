import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

import {
  prepareHarnessRuntimeRoots,
  resolveDesktopCodexBinary,
  writeCodexConfig,
} from './desktop-build-flows.mjs'
import { DesktopE2EServer } from './desktop-server.mjs'
import { createPreparationObserver } from './preparation-progress.mjs'

const execute = promisify(execFile)

test('resolves the per-run coding CLI instead of inheriting another run configuration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wework-codex-selection-'))
  const inherited = process.env.WEWORK_E2E_CODEX_BIN
  process.env.WEWORK_E2E_CODEX_BIN = join(root, 'unrelated-codex')
  try {
    assert.equal(
      await resolveDesktopCodexBinary({ WEWORK_E2E_CODEX_BIN: process.execPath }),
      resolve(process.execPath)
    )
  } finally {
    if (inherited === undefined) delete process.env.WEWORK_E2E_CODEX_BIN
    else process.env.WEWORK_E2E_CODEX_BIN = inherited
    await rm(root, { recursive: true, force: true })
  }
})

test('isolated Codex configuration routes ChatGPT requests to a stalled response', async () => {
  const home = await mkdtemp(join(tmpdir(), 'wework-chatgpt-timeout-'))
  const server = new DesktopE2EServer(home)
  try {
    await server.start({ modelPort: 0, controlPort: 0 })
    await writeCodexConfig(home, server.url)
    const config = await readFile(join(home, 'config.toml'), 'utf8')
    const [, backendUrl] = config.match(/^chatgpt_base_url = "([^"]+)"$/m) ?? []
    assert.ok(backendUrl)
    assert.ok(config.includes(`base_url = "${server.url}/v1"`))

    const requestUrl = new URL('wham/settings/user', backendUrl)
    await assert.rejects(fetch(requestUrl, { signal: AbortSignal.timeout(500) }), {
      name: 'TimeoutError',
    })
    const request = server.httpRequests.find(entry => entry.pathname === requestUrl.pathname)
    assert.ok(request, 'The request must reach the fixture before timing out')
    assert.equal(request.finishedAtUnixMs, undefined)

    const authFixture = 'chatgpt_base_url = "https://example.test/backend-api/"'
    await writeCodexConfig(home, server.url, authFixture)
    const override = await readFile(join(home, 'config.toml'), 'utf8')
    assert.deepEqual(override.match(/^chatgpt_base_url = .*$/gm), [authFixture])
  } finally {
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('desktop reads do not consume the input interval, including between two clicks', async t => {
  const server = new DesktopE2EServer(tmpdir())
  await server.start({ modelPort: 0, controlPort: 0 })
  t.after(() => server.close())
  const clientId = 'input-pacing'
  const post = async (route, data) => {
    const response = await fetch(server.controlUrl + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId, ...data }),
    })
    assert.equal(response.status, 200, route)
    await response.json()
  }
  const poll = () => fetch(server.controlUrl + '/commands?clientId=' + clientId)
  const complete = async (action, pending) => {
    const response = await poll()
    assert.equal(response.status, 200, action)
    const command = await response.json()
    assert.equal(command.action, action)
    assert.equal(command.selector, 'body')
    assert.notEqual(command.id, 'stale')
    await post('/started', { id: command.id, action })
    await post('/results', { id: command.id, ok: true, value: 'done' })
    assert.equal(await pending, 'done')
  }

  await post('/ready', { windowLabel: 'main' })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  await complete('click', server.command('click', 'body'))
  await assert.rejects(server.command('getElementMetrics', 'body', { value: '{' }), SyntaxError)
  for (const [value, paced] of [
    [undefined, { clickSelector: 'button' }],
    ['includeText', { includeText: true, clickSelector: 'button' }],
    [
      JSON.stringify({ attributeNames: ['data-testid'], includeSelection: true }),
      { unknown: true },
    ],
    [JSON.stringify({ waitForMatch: true, includeText: true }), { clickSelector: 'button' }],
  ]) {
    t.mock.timers.tick(100)
    await complete(
      'getElementMetrics',
      server.command('getElementMetrics', 'body', {
        value,
        action: 'click',
        id: 'stale',
        selector: 'a',
      })
    )
    for (const action of [
      'getComputedStyleValue',
      'getStyle',
      'getInlineStyle',
      'getStartupSplashSnapshot',
      'getValue',
      'getActiveElementTestId',
    ]) {
      await complete(action, server.command(action, 'body'))
    }
    const metrics = server.command('getElementMetrics', 'body', {
      value: JSON.stringify(paced),
    })
    t.mock.timers.tick(149)
    assert.equal((await poll()).status, 204)
    t.mock.timers.tick(1)
    await complete('getElementMetrics', metrics)

    const click = server.command('click', 'body')
    t.mock.timers.tick(249)
    assert.equal((await poll()).status, 204)
    t.mock.timers.tick(1)
    await complete('click', click)
  }

  const highlight = 'getConversationSearchHighlightMetrics'
  const first = server.command(highlight, 'body')
  t.mock.timers.tick(249)
  assert.equal((await poll()).status, 204)
  t.mock.timers.tick(1)
  await complete(highlight, first)
  const next = server.command(highlight, 'body')
  t.mock.timers.tick(249)
  assert.equal((await poll()).status, 204)
  t.mock.timers.tick(1)
  await complete(highlight, next)
  await complete('fill', server.command('fill', 'body'))

  const click = server.command('click', 'body')
  t.mock.timers.tick(249)
  assert.equal((await poll()).status, 204)
  t.mock.timers.tick(1)
  await complete('click', click)
})

test('desktop fixture enforces department revisions and directory availability for Site access', async () => {
  const home = await mkdtemp(join(tmpdir(), 'wework-site-access-'))
  const server = new DesktopE2EServer(home)
  try {
    await server.start({ modelPort: 0, controlPort: 0 })
    const accessUrl = `${server.url}/api/sites/prj_e2e_product/access`
    const departmentUrl = `${server.url}/api/groups/search?q=team&limit=20&include_organization=true&include_member_counts=false`
    const putAccess = (body, key) =>
      fetch(accessUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify(body),
      })

    const initial = await (await fetch(accessUrl)).json()
    assert.equal(initial.department_sharing, true)
    assert.deepEqual(initial.department_targets, [])

    const departments = await (await fetch(departmentUrl)).json()
    assert.deepEqual(
      departments.items.map(item => [item.id, item.name, item.display_name]),
      [
        [7001, 'engineering/team', 'Team'],
        [7002, 'design/team', 'Team'],
      ]
    )
    const pluginShareDepartments = await (
      await fetch(`${server.url}/api/groups/search?q=team&limit=20&include_organization=true`)
    ).json()
    assert.deepEqual(
      pluginShareDepartments.items.map(item => [item.id, item.member_count]),
      [
        [7001, 6],
        [7002, 6],
      ]
    )

    const savedResponse = await putAccess(
      {
        audience: 'custom',
        subjects: ['e2e-viewer-a', 'e2e-viewer-b'],
        department_targets: [{ entity_type: 'namespace', entity_id: '7001', display_name: 'Team' }],
        expected_revision_number: 2,
      },
      'site-access-1'
    )
    assert.equal(savedResponse.status, 200)
    const saved = await savedResponse.json()
    assert.deepEqual(saved.department_targets, [
      { entity_type: 'namespace', entity_id: '7001', display_name: 'Team' },
    ])
    assert.equal(saved.department_targets[0].display_name, 'Team')
    assert.equal(saved.revision_number, 3)

    const staleResponse = await putAccess(
      {
        audience: 'custom',
        subjects: ['e2e-viewer-a'],
        department_targets: [{ entity_type: 'namespace', entity_id: '7001', display_name: 'Team' }],
        expected_revision_number: 2,
      },
      'site-access-2'
    )
    assert.equal(staleResponse.status, 409)
    assert.equal((await staleResponse.json()).detail.details.reason, 'access_revision_conflict')

    server.setSiteDirectoryUnavailable(true)
    assert.equal((await fetch(departmentUrl)).status, 503)
    const unavailableSave = await putAccess(
      {
        audience: 'custom',
        subjects: ['e2e-viewer-a'],
        department_targets: [{ entity_type: 'namespace', entity_id: '7001', display_name: 'Team' }],
        expected_revision_number: 3,
      },
      'site-access-3'
    )
    assert.equal(unavailableSave.status, 503)
    assert.equal(
      (await unavailableSave.json()).detail.details.reason,
      'department_directory_unavailable'
    )
    assert.equal((await (await fetch(accessUrl)).json()).revision_number, 3)

    server.setSiteDirectoryUnavailable(false)
    assert.equal((await fetch(departmentUrl)).status, 200)
  } finally {
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('preparation observations retain the operation result and expose only phase metadata', async () => {
  const records = []
  let clock = 10
  let calls = 0
  const result = { token: 'must-not-be-logged' }
  const observe = createPreparationObserver({
    checkpoint: 'harness-app-development',
    now: () => clock,
    write: line => records.push(JSON.parse(line.slice('[desktop-e2e-preparation] '.length))),
  })
  assert.equal(
    await observe('cloud-start', async () => {
      calls++
      clock = 85
      return result
    }),
    result
  )
  assert.equal(calls, 1)
  assert.deepEqual(records, [
    {
      checkpoint: 'harness-app-development',
      stage: 'cloud-start',
      status: 'started',
      elapsedMs: 0,
    },
    {
      checkpoint: 'harness-app-development',
      stage: 'cloud-start',
      status: 'completed',
      elapsedMs: 75,
    },
  ])
  assert.equal(JSON.stringify(records).includes(result.token), false)
})

test('a preparation observer never replaces an operation error with a diagnostic error', async () => {
  const failure = new Error('Original preparation failed')
  let calls = 0
  const observe = createPreparationObserver({
    checkpoint: 'harness-app-development',
    write: () => {
      throw new Error('Diagnostic sink failed')
    },
  })
  await assert.rejects(
    observe('cloud-start', () => {
      calls++
      throw failure
    }),
    error => error === failure
  )
  assert.equal(calls, 1)
  const result = {}
  assert.equal(await observe('successful-start', async () => result), result)
})

test('preparation observations preserve concurrent operations and their independent failures', async () => {
  const started = []
  const records = []
  const observe = createPreparationObserver({
    checkpoint: 'fixture',
    write: value => records.push(value),
  })
  let release
  const pending = new Promise(resolve => {
    release = resolve
  })
  const first = observe('first', async () => {
    started.push('first')
    await pending
    return 'first-result'
  })
  const failure = new Error('Second operation failed')
  const second = observe('second', async () => {
    started.push('second')
    throw failure
  })
  assert.deepEqual(started, ['first', 'second'])
  await assert.rejects(second, error => error === failure)
  release()
  assert.equal(await first, 'first-result')
  assert.equal(records.length, 4)
  assert.equal(
    records.some(value => value.includes(failure.message)),
    false
  )
})

test('extracts packaged harness runtimes through native tar paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wework-harness-runtime-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  // Keep the fixture paths non-trivial so regressions in native path handling
  // stay visible; Windows drive-letter behavior is covered by the Windows probe.
  const appRoot = join(root, process.platform === 'win32' ? 'app' : 'local:results')
  const appBinary =
    process.platform === 'darwin'
      ? join(appRoot, 'WeWork.app', 'Contents', 'MacOS', 'WeWork')
      : join(appRoot, process.platform === 'win32' ? 'WeWork.exe' : 'WeWork')
  const resourcesRoot =
    process.platform === 'darwin'
      ? join(appRoot, 'WeWork.app', 'Contents', 'Resources')
      : join(appRoot, 'resources')
  const packagedResources = join(resourcesRoot, 'harness-runtime')
  const source = join(root, 'runtime-source')
  const sourceEntry = join(source, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')

  await mkdir(dirname(sourceEntry), { recursive: true })
  await writeFile(sourceEntry, 'module.exports = {}\n')
  await mkdir(packagedResources, { recursive: true })
  // Use relative operands so this fixture also runs under Git Bash/GNU tar.
  await execute(
    'tar',
    ['-czf', './runtime.tar.gz', '-C', relative(packagedResources, source), '.'],
    { cwd: packagedResources }
  )
  await writeFile(
    join(packagedResources, 'runtimes.json'),
    JSON.stringify({
      runtimes: [{ sourceFingerprint: 'fingerprint', assetName: 'runtime.tar.gz' }],
    })
  )
  await mkdir(join(resourcesRoot, 'wework-core-plugins'), { recursive: true })
  await writeFile(
    join(resourcesRoot, 'components.json'),
    JSON.stringify({
      components: {
        weworkCorePlugins: { path: 'wework-core-plugins' },
      },
    })
  )

  const destinationRoot = join(
    root,
    process.platform === 'win32' ? 'destination' : 'destination:results'
  )
  const result = await prepareHarnessRuntimeRoots(appBinary, destinationRoot)

  assert.equal(result.harnessRuntimeRoot, join(destinationRoot, 'harness-runtime'))
  assert.equal(
    await readFile(
      join(
        result.harnessRuntimeRoot,
        'fingerprint',
        'node_modules',
        '@deepseek-ai',
        'dsh',
        'lib',
        'bin.js'
      ),
      'utf8'
    ),
    'module.exports = {}\n'
  )
  assert.equal(result.corePluginsRoot, join(resourcesRoot, 'wework-core-plugins'))
})
