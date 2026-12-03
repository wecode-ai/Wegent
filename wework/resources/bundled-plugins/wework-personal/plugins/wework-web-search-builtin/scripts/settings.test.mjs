import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { loadConfig, resolveProvider } from '../mcp/config.mjs'
import { settingsHealth, startSettings } from './settings.mjs'

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'search-settings-'))
  const configFile = path.join(directory, 'private', 'config.json')
  t.after(() => rm(directory, { recursive: true, force: true }))
  return { directory, configFile }
}

async function session(t, files) {
  let opened
  const ready = new Promise(resolve => {
    opened = resolve
  })
  const outcome = startSettings({
    configFile: files.configFile,
    openBrowser: opened,
    timeoutMs: 10_000,
  })
  const url = new URL(await ready)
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
  t.after(async () => {
    await request('/api/cancel', {}).catch(() => {})
    await outcome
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
    profile({ previous_id: 'primary', api_key: '', name: 'Edited search' })
  )
  assert.equal(response.status, 200)
  saved = JSON.parse(await readFile(files.configFile, 'utf8'))
  assert.equal(saved.providers.primary.auth.value_file, previousFile)
  response = await current.request(
    '/api/provider',
    profile({ previous_id: 'primary', api_key: 'Custom SYNTHETIC-ROTATED' })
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
  assert.equal(visible.providers[0].mapping_redacted, true)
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
  const body = profile({ previous_id: 'primary', api_key: 'Custom SYNTHETIC-NEW' })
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
