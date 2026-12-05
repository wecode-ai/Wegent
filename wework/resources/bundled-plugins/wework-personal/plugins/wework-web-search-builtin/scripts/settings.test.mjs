import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { MAX_CONFIG_BYTES, loadConfig, resolveProvider } from '../mcp/config.mjs'
import { settingsHealth, startSettings } from './settings.mjs'

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'search-settings-'))
  const configFile = path.join(directory, 'private', 'config.json')
  t.after(() => rm(directory, { recursive: true, force: true }))
  return { directory, configFile }
}

async function session(t, files, options = {}) {
  const owner = new AbortController()
  let outcome
  t.after(async () => {
    owner.abort()
    await outcome
  })
  let opened
  const ready = new Promise(resolve => {
    opened = resolve
  })
  outcome = startSettings({
    configFile: files.configFile,
    openBrowser: opened,
    timeoutMs: 10_000,
    ...options,
    signal: options.signal ? AbortSignal.any([owner.signal, options.signal]) : owner.signal,
  })
  const url = new URL(
    await Promise.race([
      ready,
      outcome.then(() => {
        throw new Error('Search settings closed before opening.')
      }),
    ])
  )
  const token = url.hash.slice(1)
  const origin = url.origin
  const request = (route, body, extra = {}) =>
    fetch(`${origin}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Origin: origin,
        'X-Search-Settings-Token': token,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...extra,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  return { origin, token, outcome, request }
}

const profile = overrides => ({
  id: 'primary',
  previous_id: null,
  name: 'Primary search',
  adapter: 'generic_json',
  base_url: 'https://search.example.invalid/api',
  allow_http: false,
  timeout_seconds: 30,
  max_results: 10,
  auth: { mode: 'header', header: 'Authorization' },
  api_key: 'Custom SYNTHETIC-SECRET',
  request: { query_param: 'query', limit_param: 'limit', extra_params: { language: 'zh-CN' } },
  response: { items_path: 'results', fields: { title: 'title', url: 'url', snippet: 'snippet' } },
  ...overrides,
})

async function bounded(promise, description) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(description)), 3000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function mailbox() {
  const queued = []
  const waiting = []
  return {
    push(value) {
      const receiver = waiting.shift()
      if (receiver) receiver(value)
      else queued.push(value)
    },
    next(description) {
      const value = queued.length
        ? Promise.resolve(queued.shift())
        : new Promise(resolve => waiting.push(resolve))
      return bounded(value, description)
    },
  }
}

async function settingsProcess(t, files, { managed = true, failOpen = 0, holdOpen = false } = {}) {
  const entry = path.join(files.directory, 'settings-entry.mjs')
  await writeFile(
    entry,
    `
import { writeFile } from 'node:fs/promises'
import { runSettingsCommand } from ${JSON.stringify(new URL('./settings.mjs', import.meta.url).href)}
let opening = false
let count = 0
try {
  await runSettingsCommand({ openBrowser: async (url, signal) => {
    if (opening) throw new Error('SYNTHETIC concurrent browser launch')
    opening = true
    try {
      count += 1
      await writeFile(${JSON.stringify(path.join(files.directory, 'browser-open'))}, String(count), { mode: 0o600 })
      process.send({ browserUrl: url })
      if (count === ${failOpen}) throw new Error('SYNTHETIC private browser error ' + url)
      if (${holdOpen}) await new Promise((_, reject) => {
        const cancel = () => reject(new Error('SYNTHETIC cancelled browser launch'))
        signal.addEventListener('abort', cancel, { once: true })
        if (signal.aborted) cancel()
      })
    } finally { opening = false }
  } })
} finally { process.disconnect() }
`,
    { mode: 0o600 }
  )
  const allowed = new Set([
    'PATH',
    'PATHEXT',
    'SYSTEMROOT',
    'SystemRoot',
    'WINDIR',
    'TEMP',
    'TMP',
    'TMPDIR',
  ])
  const child = spawn(process.execPath, [entry, 'start'], {
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key))),
      HOME: files.directory,
      USERPROFILE: files.directory,
      WEWORK_SEARCH_CONFIG: files.configFile,
      ...(managed ? { WEWORK_PLUGIN_CONFIGURATION_SESSION: '1' } : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  })
  const results = mailbox()
  const browsers = mailbox()
  let address
  let output = ''
  let stderr = ''
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on('line', line => {
    output += `${line}\n`
    try {
      results.push(JSON.parse(line))
    } catch {
      results.push({ invalidOutput: true })
    }
  })
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr += chunk
  })
  child.on('message', message => {
    address = new URL(message.browserUrl)
    browsers.push(address.href)
  })
  const exited = new Promise(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal }))
    child.once('error', error => resolve({ error: error.code }))
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.stdin.end()
    try {
      await bounded(exited, 'Settings process did not stop after ownership ended')
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      lines.close()
    }
  })
  return {
    child,
    next: () => results.next('Settings process did not return a protocol result'),
    browser: () => browsers.next('Settings process did not open a browser'),
    exited: () => bounded(exited, 'Settings process did not exit'),
    output: () => output,
    stderr: () => stderr,
    request: (route, body) =>
      fetch(new URL(route, address), {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Origin: address.origin,
          'X-Search-Settings-Token': address.hash.slice(1),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
  }
}

test('managed settings reopen one private session serially and stop after explicit cancellation', async t => {
  const current = await settingsProcess(t, await fixture(t))
  assert.deepEqual(await current.next(), { status: 'opened' })
  const address = await current.browser()
  current.child.stdin.write('open\nopen\n')
  for (let index = 0; index < 2; index += 1) {
    assert.deepEqual(await current.next(), { status: 'opened' })
    assert.equal(await current.browser(), address)
  }
  assert.equal((await current.request('/api/config')).status, 200)
  assert.equal((await current.request('/api/cancel', {})).status, 200)
  assert.deepEqual(await current.next(), { status: 'cancelled' })
  assert.deepEqual(await current.exited(), { code: 0, signal: null })
  assert.equal(current.output().includes(address), false)
  assert.equal(current.output().includes(new URL(address).hash.slice(1)), false)
  assert.equal(current.stderr(), '')
  await assert.rejects(current.request('/api/config'))
})

test('managed settings finish through HTTP and cancel when the owner pipe ends', async t => {
  const finished = await settingsProcess(t, await fixture(t))
  assert.deepEqual(await finished.next(), { status: 'opened' })
  await finished.browser()
  assert.equal((await finished.request('/api/provider', profile())).status, 200)
  assert.equal((await finished.request('/api/finish', {})).status, 200)
  assert.deepEqual(await finished.next(), { status: 'configured' })
  assert.deepEqual(await finished.exited(), { code: 0, signal: null })
  const abandoned = await settingsProcess(t, await fixture(t))
  assert.deepEqual(await abandoned.next(), { status: 'opened' })
  await abandoned.browser()
  abandoned.child.stdin.end()
  assert.deepEqual(await abandoned.next(), { status: 'cancelled' })
  assert.deepEqual(await abandoned.exited(), { code: 0, signal: null })
  await assert.rejects(abandoned.request('/api/config'))
  const disconnected = await settingsProcess(t, await fixture(t))
  disconnected.child.stdin.end()
  assert.deepEqual(await disconnected.next(), { status: 'cancelled' })
  assert.deepEqual(await disconnected.exited(), { code: 0, signal: null })
  const opening = await settingsProcess(t, await fixture(t), { holdOpen: true })
  await opening.browser()
  opening.child.stdin.end()
  assert.deepEqual(await opening.next(), { status: 'cancelled' })
  assert.deepEqual(await opening.exited(), { code: 0, signal: null })
  assert.equal(opening.output().includes('opened'), false)
  await assert.rejects(opening.request('/api/config'))
})

test('managed browser failures end the session with a safe error result', async t => {
  for (const failOpen of [1, 2]) {
    const current = await settingsProcess(t, await fixture(t), { failOpen })
    if (failOpen === 2) {
      assert.deepEqual(await current.next(), { status: 'opened' })
      await current.browser()
      current.child.stdin.write('open\n')
    }
    const result = await current.next()
    const address = await current.browser()
    assert.equal(result.status, 'error')
    assert.match(result.hint, /could not be opened/)
    assert.deepEqual(await current.exited(), { code: 1, signal: null })
    assert.equal(current.output().includes(address), false)
    assert.equal(current.output().includes('SYNTHETIC'), false)
    assert.equal(current.stderr(), '')
    await assert.rejects(current.request('/api/config'))
  }
  const invalid = await settingsProcess(t, await fixture(t))
  assert.deepEqual(await invalid.next(), { status: 'opened' })
  await invalid.browser()
  invalid.child.stdin.write('SYNTHETIC invalid control request')
  const result = await invalid.next()
  assert.equal(result.status, 'error')
  assert.match(result.hint, /control request is invalid/)
  assert.deepEqual(await invalid.exited(), { code: 1, signal: null })
  assert.equal(invalid.output().includes('SYNTHETIC'), false)
})

test('standalone settings report only the final result without managed protocol notifications', async t => {
  const current = await settingsProcess(t, await fixture(t), { managed: false })
  await current.browser()
  assert.equal((await current.request('/api/cancel', {})).status, 200)
  assert.deepEqual(await current.next(), { status: 'cancelled' })
  assert.deepEqual(await current.exited(), { code: 0, signal: null })
  assert.deepEqual(current.output().trim().split('\n'), ['{"status":"cancelled"}'])
})

test('default search settings outlive timed sessions and still close on completion or cancellation', async t => {
  const files = await fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await assert.rejects(session(t, files, { signal: AbortSignal.abort() }), {
    message: 'Search settings closed before opening.',
  })
  const unbounded = await session(t, files, { timeoutMs: undefined })
  const bounded = await session(t, files, { timeoutMs: 100 })
  t.mock.timers.tick(24 * 60 * 60 * 1000)
  assert.equal((await bounded.outcome).status, 'expired')
  assert.equal((await unbounded.request('/api/config')).status, 200)
  assert.equal((await unbounded.request('/api/provider', profile())).status, 200)
  assert.equal((await unbounded.request('/api/finish', {})).status, 200)
  assert.equal((await unbounded.outcome).status, 'configured')
  const cancelled = await session(t, files, { timeoutMs: null })
  t.mock.timers.tick(24 * 60 * 60 * 1000)
  assert.equal((await cancelled.request('/api/config')).status, 200)
  assert.equal((await cancelled.request('/api/cancel', {})).status, 200)
  assert.equal((await cancelled.outcome).status, 'cancelled')
})

test('settings save private credentials, preserve blank keys, rotate owned files and complete', async t => {
  const files = await fixture(t)
  assert.equal((await settingsHealth(files)).status, 'configuration_required')
  const current = await session(t, files)
  assert.equal((await current.request('/api/finish', {})).status, 400)
  let response = await current.request('/api/provider', profile())
  assert.equal(response.status, 200)
  assert.equal(JSON.stringify(await response.json()).includes('SYNTHETIC'), false)
  let saved = JSON.parse(await readFile(files.configFile, 'utf8'))
  const previousFile = saved.providers.primary.auth.value_file
  assert.equal((await readFile(previousFile, 'utf8')).trim(), 'Custom SYNTHETIC-SECRET')
  assert.equal(JSON.stringify(saved).includes('SYNTHETIC'), false)
  if (process.platform !== 'win32') {
    assert.equal((await stat(files.configFile)).mode & 0o777, 0o600)
    assert.equal((await stat(previousFile)).mode & 0o777, 0o600)
    assert.equal((await stat(path.dirname(files.configFile))).mode & 0o777, 0o700)
  }
  response = await current.request(
    '/api/provider',
    profile({
      previous_id: 'primary',
      api_key: '',
      name: 'Edited search',
      base_url: 'https://SEARCH.example.invalid:443/renamed',
    })
  )
  assert.equal(response.status, 200)
  saved = JSON.parse(await readFile(files.configFile, 'utf8'))
  assert.equal(saved.providers.primary.auth.value_file, previousFile)
  const before = await readFile(files.configFile, 'utf8')
  const contents = await readdir(path.dirname(files.configFile))
  for (const base_url of [
    'https://other.example.invalid/api',
    'https://search.example.invalid:444/api',
    'http://search.example.invalid/api',
  ]) {
    const rejected = await current.request(
      '/api/provider',
      profile({ previous_id: 'primary', api_key: '', base_url, allow_http: true })
    )
    assert.equal(rejected.status, 400)
    assert.equal((await rejected.json()).error.reason, 'credential_origin_changed')
    assert.equal(await readFile(files.configFile, 'utf8'), before)
    assert.deepEqual(await readdir(path.dirname(files.configFile)), contents)
    assert.equal((await readFile(previousFile, 'utf8')).trim(), 'Custom SYNTHETIC-SECRET')
  }
  response = await current.request(
    '/api/provider',
    profile({
      previous_id: 'primary',
      api_key: 'Custom SYNTHETIC-ROTATED',
      base_url: 'https://other.example.invalid/api',
    })
  )
  assert.equal(response.status, 200)
  await assert.rejects(readFile(previousFile), { code: 'ENOENT' })
  const resolved = await resolveProvider(await loadConfig(files))
  assert.equal(resolved.headers.get('authorization'), 'Custom SYNTHETIC-ROTATED')
  const visible = await (await current.request('/api/config')).json()
  assert.equal(visible.providers[0].auth.has_credentials, true)
  assert.equal(JSON.stringify(visible).includes('SYNTHETIC'), false)
  assert.equal(JSON.stringify(visible).includes(files.directory), false)
  assert.equal((await settingsHealth(files)).status, 'configured')
  assert.equal((await current.request('/api/finish', {})).status, 200)
  assert.equal((await current.outcome).status, 'configured')
})

test('renaming a provider retains environment credentials only within the saved origin', async t => {
  const files = await fixture(t)
  const current = await session(t, files)
  const binding = 'WEWORK_SEARCH_SETTINGS_ORIGIN_TEST_KEY'
  const previous = process.env[binding]
  process.env[binding] = 'SYNTHETIC-ENV-CREDENTIAL'
  t.after(() => {
    if (previous === undefined) delete process.env[binding]
    else process.env[binding] = previous
  })
  assert.equal((await current.request('/api/provider', profile())).status, 200)
  const config = await loadConfig(files)
  const credentialFile = config.providers.primary.auth.value_file
  config.providers.primary.auth = { mode: 'bearer', value_env: binding }
  await writeFile(files.configFile, JSON.stringify(config))
  const update = profile({
    id: 'renamed',
    previous_id: 'primary',
    auth: { mode: 'bearer' },
    api_key: '',
    base_url: 'https://SEARCH.example.invalid:443/renamed',
  })
  assert.equal((await current.request('/api/provider', update)).status, 200)
  assert.equal((await loadConfig(files)).providers.renamed.auth.value_env, binding)
  const before = await readFile(files.configFile, 'utf8')
  const rejected = await current.request('/api/provider', {
    ...update,
    previous_id: 'renamed',
    base_url: 'https://other.example.invalid/api',
  })
  assert.equal(rejected.status, 400)
  assert.deepEqual((await rejected.json()).error, {
    code: 'invalid_request',
    message: 'Check the highlighted search settings.',
    field: 'api_key',
    reason: 'credential_origin_changed',
  })
  assert.equal(await readFile(files.configFile, 'utf8'), before)
  assert.equal((await readFile(credentialFile, 'utf8')).trim(), 'Custom SYNTHETIC-SECRET')
  assert.equal(process.env[binding], 'SYNTHETIC-ENV-CREDENTIAL')
})

test('invalid updates leave persisted configuration and externally owned credentials intact', async t => {
  const files = await fixture(t)
  const current = await session(t, files)
  assert.equal((await current.request('/api/provider', profile())).status, 200)
  const config = JSON.parse(await readFile(files.configFile, 'utf8'))
  const external = path.join(files.directory, 'external-key')
  await writeFile(external, 'Custom SYNTHETIC-EXTERNAL', { mode: 0o600 })
  config.providers.primary.auth.value_file = external
  config.providers.primary.response.private_token = 'SYNTHETIC-MAPPING-SECRET'
  await writeFile(files.configFile, JSON.stringify(config))
  let visible = await (await current.request('/api/config')).json()
  assert.equal(visible.providers[0].response, null)
  assert.equal(visible.providers[0].request_redacted, false)
  assert.equal(visible.providers[0].response_redacted, true)
  assert.equal(JSON.stringify(visible).includes('SYNTHETIC'), false)
  const before = await readFile(files.configFile, 'utf8')
  const contents = await readdir(path.dirname(files.configFile))
  const rejected = await current.request(
    '/api/provider',
    profile({ previous_id: 'primary', base_url: 'https://user:SYNTHETIC-URL@search.example/api' })
  )
  assert.equal(rejected.status, 400)
  assert.equal((await rejected.text()).includes('SYNTHETIC'), false)
  assert.equal(await readFile(files.configFile, 'utf8'), before)
  assert.deepEqual(await readdir(path.dirname(files.configFile)), contents)
  const body = profile({
    previous_id: 'primary',
    api_key: 'Custom SYNTHETIC-NEW',
    base_url: 'https://other.example.invalid/api',
  })
  delete body.response
  assert.equal((await current.request('/api/provider', body)).status, 200)
  assert.equal(await readFile(external, 'utf8'), 'Custom SYNTHETIC-EXTERNAL')
  visible = await (await current.request('/api/config')).json()
  assert.equal(visible.providers[0].response, null)
})

test('multiple profiles can be selected as default without modifying the other profile', async t => {
  const files = await fixture(t)
  const current = await session(t, files)
  assert.equal((await current.request('/api/provider', profile())).status, 200)
  const previous = JSON.parse(await readFile(files.configFile, 'utf8')).providers.primary
  const second = profile({
    id: 'local',
    name: 'Local SearXNG',
    adapter: 'searxng',
    base_url: 'http://127.0.0.1:8080/search',
    auth: { mode: 'none' },
    api_key: '',
  })
  assert.equal((await current.request('/api/provider', second)).status, 200)
  assert.equal((await current.request('/api/default', { provider: 'missing' })).status, 400)
  const result = await (await current.request('/api/default', { provider: 'local' })).json()
  assert.equal(result.default_provider, 'local')
  assert.deepEqual(JSON.parse(await readFile(files.configFile, 'utf8')).providers.primary, previous)
  assert.equal((await current.request('/api/cancel', {})).status, 200)
  assert.equal((await current.outcome).status, 'cancelled')
  assert.equal((await settingsHealth(files)).status, 'configured')
})

test('settings cap exact serialized UTF-8 bytes and preserve config and keys when save or default exceeds it', async t => {
  const files = await fixture(t)
  const current = await session(t, files)
  assert.equal((await current.request('/api/provider', profile())).status, 200)
  assert.equal(
    (
      await current.request(
        '/api/provider',
        profile({ id: 'secondary', api_key: '', auth: { mode: 'none' } })
      )
    ).status,
    200
  )
  const config = await loadConfig(files)
  config.padding = ''
  const available = MAX_CONFIG_BYTES - Buffer.byteLength(`${JSON.stringify(config, null, 2)}\n`)
  config.padding = '界'.repeat(Math.floor(available / 3)) + 'x'.repeat(available % 3)
  await writeFile(files.configFile, JSON.stringify(config))
  assert.equal((await current.request('/api/default', { provider: 'primary' })).status, 200)
  const before = await readFile(files.configFile, 'utf8')
  assert.equal(Buffer.byteLength(before), MAX_CONFIG_BYTES)
  const contents = await readdir(path.dirname(files.configFile))
  const credentialFile = config.providers.primary.auth.value_file
  for (const [route, body, field] of [
    [
      '/api/provider',
      profile({ previous_id: 'primary', name: 'Primary search!', api_key: 'SYNTHETIC-NEW' }),
      'id',
    ],
    ['/api/default', { provider: 'secondary' }, 'provider'],
  ]) {
    const response = await current.request(route, body)
    assert.equal(response.status, 400)
    const { error } = await response.json()
    assert.equal(error.field, field)
    assert.equal(error.reason, 'config_too_large')
    assert.equal(await readFile(files.configFile, 'utf8'), before)
    assert.deepEqual(await readdir(path.dirname(files.configFile)), contents)
    assert.equal((await readFile(credentialFile, 'utf8')).trim(), 'Custom SYNTHETIC-SECRET')
    assert.equal((await resolveProvider(await loadConfig(files))).id, 'primary')
  }
})

test('settings reject forged host, origin, token and oversized bodies without leaking session tokens', async t => {
  const files = await fixture(t)
  const current = await session(t, files)
  const page = await fetch(current.origin)
  const html = await page.text()
  assert.equal(html.includes(current.token), false)
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  assert.equal(page.headers.get('cache-control'), 'no-store')
  assert.equal(
    (await current.request('/api/config', undefined, { 'X-Search-Settings-Token': 'wrong' }))
      .status,
    403
  )
  assert.equal(
    (await current.request('/api/provider', profile(), { Origin: 'https://attacker.invalid' }))
      .status,
    403
  )
  const hostStatus = await new Promise((resolve, reject) => {
    const request = httpRequest(
      `${current.origin}/api/config`,
      { headers: { Host: 'attacker.invalid', 'X-Search-Settings-Token': current.token } },
      response => {
        response.resume()
        resolve(response.statusCode)
      }
    )
    request.once('error', reject)
    request.end()
  })
  assert.equal(hostStatus, 403)
  for (const contentType of ['Application/JSON', 'application/json ; charset=utf-8']) {
    const response = await current.request(
      '/api/default',
      { provider: 'missing' },
      { 'Content-Type': contentType }
    )
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.reason, 'provider_missing')
  }
  for (const contentType of ['text/plain', 'application/jsonp']) {
    const response = await current.request('/api/provider', profile(), {
      'Content-Type': contentType,
    })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.reason, 'json_invalid')
  }
  const malformed = await fetch(`${current.origin}/api/provider`, {
    method: 'POST',
    headers: {
      Origin: current.origin,
      'X-Search-Settings-Token': current.token,
      'Content-Type': 'Application/JSON ; charset=utf-8',
    },
    body: '{',
  })
  assert.equal(malformed.status, 400)
  assert.equal((await malformed.json()).error.reason, 'json_invalid')
  const huge = await current.request('/api/provider', { value: 'SYNTHETIC'.repeat(10_000) })
  assert.equal(huge.status, 400)
  assert.equal((await huge.text()).includes('SYNTHETIC'), false)
  await assert.rejects(readFile(files.configFile), { code: 'ENOENT' })
})

test('settings reject an unfinished oversized upload with JSON before closing its connection', async t => {
  const files = await fixture(t)
  const current = await session(t, files)
  const rejected = await new Promise((resolve, reject) => {
    let received
    const request = httpRequest(
      `${current.origin}/api/provider`,
      {
        method: 'POST',
        headers: {
          Origin: current.origin,
          'X-Search-Settings-Token': current.token,
          'Content-Type': 'application/json',
        },
      },
      response => {
        const chunks = []
        response.on('data', chunk => chunks.push(chunk))
        response.once('error', reject)
        response.once('end', () => {
          received = {
            status: response.statusCode,
            connection: response.headers.connection,
            body: Buffer.concat(chunks).toString('utf8'),
            uploadEnded: request.writableEnded,
          }
        })
      }
    )
    t.after(() => request.destroy())
    request.once('error', reject)
    request.once('close', () => {
      if (received) resolve(received)
      else reject(new Error('Settings closed before returning the complete JSON error.'))
    })
    request.setTimeout(2000, () => request.destroy(new Error('Oversized upload was not rejected.')))
    request.write(Buffer.alloc(64 * 1024 + 1, 65))
  })
  assert.equal(rejected.status, 400)
  assert.equal(rejected.connection, 'close')
  assert.equal(JSON.parse(rejected.body).error.reason, 'request_too_large')
  assert.equal(rejected.uploadEnded, false)
  assert.equal((await current.request('/api/config')).status, 200)
  await assert.rejects(readFile(files.configFile), { code: 'ENOENT' })
})
