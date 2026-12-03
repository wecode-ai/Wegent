import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { startSettings, settingsHealth } from './settings.mjs'
import { configStatus } from '../mcp/config.mjs'
import { settingsErrorResponse } from './settings-errors.mjs'

async function fixture(t, config) {
  const directory = await mkdtemp(path.join(tmpdir(), 'image-settings-'))
  const filename = path.join(directory, 'config', 'config.json')
  const previous = process.env.WEWORK_IMAGE_CONFIG
  process.env.WEWORK_IMAGE_CONFIG = filename
  await mkdir(path.dirname(filename), { recursive: true })
  if (config) await writeFile(filename, JSON.stringify(config), { mode: 0o600 })
  t.after(async () => {
    if (previous === undefined) delete process.env.WEWORK_IMAGE_CONFIG
    else process.env.WEWORK_IMAGE_CONFIG = previous
    await rm(directory, { recursive: true, force: true })
  })
  return { directory, filename }
}

async function session(t, options = {}) {
  let opened
  const ready = new Promise(resolve => {
    opened = resolve
  })
  const outcome = startSettings({ openBrowser: opened, timeoutMs: 5000, ...options })
  const url = new URL(await ready)
  const token = url.hash.slice(1)
  const origin = url.origin
  t.after(async () => {
    try {
      await fetch(`${origin}/api/cancel`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Content-Type': 'application/json',
          'X-Image-Settings-Token': token,
        },
        body: '{}',
      })
    } catch {
      /* A completed session has already closed its listener. */
    }
    await outcome
  })
  const request = (route, body, extra = {}) =>
    fetch(`${origin}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Origin: origin,
        'X-Image-Settings-Token': token,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...extra,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  return { origin, token, request, outcome }
}

function update(overrides = {}) {
  return {
    id: 'primary',
    previous_id: 'primary',
    adapter: 'openai-images',
    model: 'fixture-image-model',
    base_url: 'https://example.invalid/v1',
    api_key: '',
    default_provider: 'primary',
    ...overrides,
  }
}

async function assertPortClosed(origin) {
  const url = new URL(origin)
  await new Promise((resolve, reject) => {
    const socket = createConnection({ host: url.hostname, port: Number(url.port) })
    socket.setTimeout(1000, () => {
      socket.destroy()
      reject(new Error('Settings listener did not close.'))
    })
    socket.once('connect', () => {
      socket.destroy()
      reject(new Error('Settings port is still open.'))
    })
    socket.once('error', error => {
      try {
        assert.equal(error.code, 'ECONNREFUSED')
        resolve()
      } catch (failure) {
        reject(failure)
      }
    })
  })
}

test('settings preserve profiles and hidden fields, rotate owned credentials and close after completion', async t => {
  const files = await fixture(t)
  const previousKey = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = 'SYNTHETIC-DEFAULT-ENV-KEY'
  t.after(() => {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = previousKey
  })
  const current = await session(t)
  assert.equal((await current.request('/api/config')).status, 200)
  assert.equal((await current.request('/api/finish', {})).status, 400)
  await assert.rejects(readFile(files.filename), { code: 'ENOENT' })
  const external = path.join(files.directory, 'user-credential')
  await writeFile(external, 'SYNTHETIC-INITIAL-KEY', { mode: 0o600 })
  const original = {
    version: 1,
    default_provider: 'primary',
    providers: {
      primary: {
        adapter: 'openai-images',
        model: 'old-model',
        base_url: 'https://example.invalid/v1',
        api_key_file: external,
        headers: {
          'X-Client': 'routing-value',
          'X-Private': 'SYNTHETIC-HEADER',
          'X-Api-Key': 'SYNTHETIC-API-KEY-HEADER',
          'X-Auth-Token': 'SYNTHETIC-AUTH-TOKEN-HEADER',
        },
        defaults: { n: 1, api_key: 'SYNTHETIC-LEGACY-DEFAULT' },
        mapping: { generate: { body: { token: 'SYNTHETIC-LEGACY-MAPPING' } } },
      },
    },
  }
  await writeFile(files.filename, JSON.stringify(original), { mode: 0o600 })
  const visible = await (await current.request('/api/config')).json()
  assert.equal(JSON.stringify(visible).includes('SYNTHETIC'), false)
  assert.equal(JSON.stringify(visible).includes(external), false)
  assert.equal(visible.providers[0].headers, null)
  assert.equal(visible.providers[0].headers_redacted, true)
  assert.equal(visible.providers[0].defaults_redacted, true)
  assert.equal(visible.providers[0].mapping_redacted, true)
  assert.equal(visible.providers[0].defaults, null)
  assert.equal(visible.providers[0].mapping, null)
  assert.equal((await current.request('/api/provider', update())).status, 200)
  let saved = JSON.parse(await readFile(files.filename, 'utf8'))
  assert.deepEqual(saved.providers.primary, {
    ...original.providers.primary,
    model: 'fixture-image-model',
  })
  const added = update({
    id: 'secondary',
    previous_id: null,
    adapter: 'seedream',
    api_key: 'SYNTHETIC-NEW-KEY',
    defaults: { size: '2K' },
    default_provider: 'secondary',
  })
  const reply = await current.request('/api/provider', added)
  assert.equal(reply.status, 200)
  assert.equal((await reply.text()).includes('SYNTHETIC'), false)
  saved = JSON.parse(await readFile(files.filename, 'utf8'))
  assert.equal(saved.default_provider, 'secondary')
  assert.equal(Object.keys(saved.providers).length, 2)
  const credential = saved.providers.secondary.api_key_file
  assert.equal(path.dirname(credential), path.dirname(files.filename))
  assert.match(path.basename(credential), /^credential-[0-9a-f-]{36}$/)
  assert.equal(await readFile(credential, 'utf8'), 'SYNTHETIC-NEW-KEY\n')
  assert.equal((await readFile(files.filename, 'utf8')).includes('SYNTHETIC-NEW-KEY'), false)
  if (process.platform !== 'win32') {
    assert.equal((await stat(credential)).mode & 0o777, 0o600)
    assert.equal((await stat(files.filename)).mode & 0o777, 0o600)
  }
  assert.equal(
    (await current.request('/api/provider', { ...added, previous_id: 'secondary', api_key: '' }))
      .status,
    200
  )
  assert.equal(await readFile(credential, 'utf8'), 'SYNTHETIC-NEW-KEY\n')
  assert.equal(
    (
      await current.request('/api/provider', {
        ...added,
        previous_id: 'secondary',
        api_key: 'SYNTHETIC-ROTATED-KEY',
      })
    ).status,
    200
  )
  await assert.rejects(readFile(credential), { code: 'ENOENT' })
  assert.equal(await readFile(external, 'utf8'), 'SYNTHETIC-INITIAL-KEY')
  assert.deepEqual(await settingsHealth(), { status: 'configured' })
  assert.equal((await current.request('/api/finish', {})).status, 200)
  assert.deepEqual(await current.outcome, { status: 'configured' })
  await assertPortClosed(current.origin)
})

test('settings reject foreign origins, hosts, missing tokens, oversized bodies and embedded credentials', async t => {
  const original = {
    version: 1,
    default_provider: 'primary',
    providers: {
      primary: {
        adapter: 'openai-images',
        model: 'fixture',
        base_url: 'https://example.invalid/v1',
        auth: 'none',
      },
    },
  }
  const files = await fixture(t, original)
  const externalKey = path.join(files.directory, 'null-profile-credential')
  await writeFile(externalKey, 'SYNTHETIC-NULL-PROFILE-KEY', { mode: 0o600 })
  original.providers.null = {
    adapter: 'openai-images',
    model: 'private-model',
    base_url: 'https://example.invalid/v1',
    api_key_file: externalKey,
    headers: { 'X-Private': 'SYNTHETIC-NULL-PROFILE-HEADER' },
    header_env: { 'X-Project': 'SYNTHETIC INVALID BINDING' },
  }
  const sensitiveHeaders = ['X-Signature', 'X-Session-Id', 'X-CSRF']
  for (const name of sensitiveHeaders) {
    original.providers[name] = {
      ...original.providers.primary,
      headers: { [name]: `SYNTHETIC-${name}` },
    }
  }
  await writeFile(files.filename, JSON.stringify(original), { mode: 0o600 })
  const current = await session(t)
  const visible = await (await current.request('/api/config')).json()
  const hidden = visible.providers.find(provider => provider.id === 'null')
  assert.equal(hidden.header_env, null)
  assert.equal(hidden.header_env_redacted, true)
  for (const name of sensitiveHeaders) {
    const provider = visible.providers.find(provider => provider.id === name)
    assert.equal(provider.headers, null, `${name} must be hidden independently`)
    assert.equal(provider.headers_redacted, true)
  }
  assert.equal(JSON.stringify(visible).includes('SYNTHETIC'), false)
  const newProvider = await current.request(
    '/api/provider',
    update({ id: 'fresh', previous_id: null })
  )
  assert.equal(newProvider.status, 400)
  assert.deepEqual(JSON.parse(await readFile(files.filename, 'utf8')), original)
  assert.equal(await readFile(externalKey, 'utf8'), 'SYNTHETIC-NULL-PROFILE-KEY')
  for (const [change, field, reason] of [
    [{ id: '' }, 'id', 'required'],
    [{ model: '' }, 'model', 'required'],
    [
      { base_url: 'http://images.example.invalid/v1?key=SYNTHETIC-PRIVATE' },
      'base_url',
      'url_scheme',
    ],
    [
      { base_url: 'https://SYNTHETIC-PRIVATE:secret@images.example.invalid/v1' },
      'base_url',
      'url_components',
    ],
    [{ adapter: 'SYNTHETIC-UNKNOWN' }, 'adapter', 'adapter_invalid'],
    [{ auth: 'SYNTHETIC-UNKNOWN' }, 'auth', 'auth_invalid'],
    [{ defaults: [] }, 'defaults', 'object_required'],
    [{ mapping: [] }, 'mapping', 'object_required'],
    [{ defaults: { authorization: 'SYNTHETIC-PRIVATE' } }, 'defaults', 'credentials_forbidden'],
    [{ headers: { 'Bad Header': 'SYNTHETIC-PRIVATE' } }, 'headers', 'header_invalid'],
    [
      { header_env: { 'X-Private': 'SYNTHETIC INVALID' } },
      'header_env',
      'environment_name_invalid',
    ],
    [{ id: 'null' }, 'id', 'duplicate_provider'],
    [{ previous_id: 'missing' }, 'previous_id', 'provider_missing'],
    [{ default_provider: 'missing' }, 'default_provider', 'default_missing'],
    [{ auth: 'none', api_key: 'SYNTHETIC-PRIVATE' }, 'api_key', 'auth_key_mismatch'],
    [{ auth: 'bearer', previous_id: null, id: 'missing-key' }, 'api_key', 'api_key_missing'],
  ]) {
    const response = await current.request('/api/provider', update(change))
    assert.equal(response.status, 400)
    const error = await response.json()
    assert.equal(error.field, field)
    assert.equal(error.reason, reason)
    assert.match(error.error, /[\u4e00-\u9fff]/)
    assert.equal(JSON.stringify(error).includes('SYNTHETIC'), false)
    assert.deepEqual(JSON.parse(await readFile(files.filename, 'utf8')), original)
  }
  for (const [headers, code] of [
    [{ Origin: 'https://example.invalid' }, 'request_forbidden'],
    [{ 'X-Image-Settings-Token': '' }, 'session_expired'],
  ]) {
    const response = await current.request('/api/config', undefined, headers)
    assert.equal(response.status, 403)
    assert.equal((await response.json()).code, code)
  }
  const foreignHost = await new Promise((resolve, reject) => {
    const request = httpRequest(
      `${current.origin}/api/config`,
      {
        headers: {
          Host: 'attacker.invalid',
          Origin: current.origin,
          'X-Image-Settings-Token': current.token,
        },
      },
      response => {
        response.resume()
        resolve(response.statusCode)
      }
    )
    request.once('error', reject)
    request.end()
  })
  assert.equal(foreignHost, 403)
  assert.equal(
    (
      await current.request(
        '/api/provider',
        update({ defaults: { authorization: 'SYNTHETIC-REJECT' } })
      )
    ).status,
    400
  )
  const oversized = update({ defaults: { prompt: 'x'.repeat(65 * 1024) } })
  try {
    assert.equal((await current.request('/api/provider', oversized)).status, 400)
  } catch (error) {
    assert.ok(error instanceof TypeError && error.cause)
  }
  assert.deepEqual(JSON.parse(await readFile(files.filename, 'utf8')), original)
  const page = await fetch(`${current.origin}/`)
  assert.ok(page.headers.get('content-security-policy').includes("default-src 'none'"))
  const html = await page.text()
  const client = await fetch(`${current.origin}/settings-client.mjs`)
  assert.equal(client.status, 200)
  assert.match(client.headers.get('content-type'), /javascript/)
  const source = await client.text()
  const errors = await fetch(`${current.origin}/settings-errors.mjs`)
  assert.equal(errors.status, 200)
  const catalog = await import(
    `data:text/javascript;base64,${Buffer.from(await errors.text()).toString('base64')}`
  )
  assert.ok(catalog.HTTP_ERRORS.settings_error)
  const safe = settingsErrorResponse('SYNTHETIC-UNKNOWN', 'SYNTHETIC-FIELD', 'SYNTHETIC-REASON')
  assert.equal(safe.code, 'settings_error')
  assert.equal(JSON.stringify(safe).includes('SYNTHETIC'), false)
  assert.equal(source.includes(current.token), false)
  assert.match(html, /<script type="module" nonce="[^"]+" src="\/settings-client\.mjs"><\/script>/)
  assert.equal((await current.request('/api/cancel', {})).status, 200)
  assert.deepEqual(await current.outcome, { status: 'cancelled' })
  await assertPortClosed(current.origin)
})

test('settings expiration closes the listener and browser failures disclose only a fixed hint', async t => {
  await fixture(t)
  const current = await session(t, { timeoutMs: 100 })
  assert.equal((await current.outcome).status, 'expired')
  await assertPortClosed(current.origin)
  const failed = await startSettings({
    openBrowser: () => {
      throw new Error('SYNTHETIC-PRIVATE-LAUNCH-DETAIL')
    },
  })
  assert.equal(failed.status, 'error')
  assert.equal(JSON.stringify(failed).includes('SYNTHETIC'), false)
})

test('settings round-trip safe gateway headers and isolate the invalid default provider', async t => {
  const previousIdentity = process.env.WEGENT_SKILL_USER_NAME
  const previousProject = process.env.WEWORK_IMAGE_SETTINGS_PROJECT
  const previousKey = process.env.WEWORK_IMAGE_SETTINGS_MISSING_KEY
  delete process.env.WEGENT_SKILL_USER_NAME
  delete process.env.WEWORK_IMAGE_SETTINGS_MISSING_KEY
  process.env.WEWORK_IMAGE_SETTINGS_PROJECT = 'SYNTHETIC-BOUND-ENV-VALUE'
  t.after(() => {
    if (previousIdentity === undefined) delete process.env.WEGENT_SKILL_USER_NAME
    else process.env.WEGENT_SKILL_USER_NAME = previousIdentity
    if (previousProject === undefined) delete process.env.WEWORK_IMAGE_SETTINGS_PROJECT
    else process.env.WEWORK_IMAGE_SETTINGS_PROJECT = previousProject
    if (previousKey === undefined) delete process.env.WEWORK_IMAGE_SETTINGS_MISSING_KEY
    else process.env.WEWORK_IMAGE_SETTINGS_MISSING_KEY = previousKey
  })
  const original = {
    version: 1,
    default_provider: 'primary',
    providers: {
      primary: {
        adapter: 'openai-images',
        model: 'fixture',
        base_url: 'https://example.invalid/v1',
        api_key_file: '/nonexistent/disabled-key-must-not-be-read',
        headers: { Authorization: 'SYNTHETIC-EXISTING-HEADER' },
      },
      openai: {
        adapter: 'openai-images',
        model: 'other-model',
        base_url: 'https://example.invalid/v1',
        api_key_env: 'WEWORK_IMAGE_SETTINGS_MISSING_KEY',
        defaults: { n: 2 },
      },
    },
  }
  const files = await fixture(t, original)
  const current = await session(t)
  const visible = await (await current.request('/api/config')).json()
  assert.equal(JSON.stringify(visible).includes('SYNTHETIC'), false)
  assert.equal(visible.providers[0].headers, null)
  assert.equal(visible.providers[0].headers_redacted, true)
  const changed = update({
    auth: 'none',
    headers: { 'X-Client': 'gateway-test', 'X-Task-User': '${task_data.user.name}' },
    header_env: {
      'X-User-Binding': 'WEGENT_SKILL_USER_NAME',
      'X-Project': 'WEWORK_IMAGE_SETTINGS_PROJECT',
    },
    defaults: { n: 1 },
  })
  const reply = await current.request('/api/provider', changed)
  assert.equal(reply.status, 200)
  const publicReply = await reply.json()
  assert.equal(publicReply.providers[0].auth, 'none')
  const safeHeaders = { ...changed.headers, 'X-Task-User': '{{user.name}}' }
  assert.deepEqual(publicReply.providers[0].headers, safeHeaders)
  assert.equal(publicReply.providers[0].headers_redacted, false)
  assert.deepEqual(publicReply.providers[0].header_env, changed.header_env)
  assert.equal(publicReply.providers[0].header_env_redacted, false)
  assert.equal(JSON.stringify(publicReply).includes('SYNTHETIC'), false)
  const reopened = await (await current.request('/api/config')).json()
  assert.deepEqual(reopened.providers[0].headers, safeHeaders)
  assert.deepEqual(reopened.providers[0].header_env, changed.header_env)
  assert.deepEqual(await settingsHealth(), { status: 'configured' })
  const saved = JSON.parse(await readFile(files.filename, 'utf8'))
  assert.deepEqual(saved.providers.primary.headers, safeHeaders)
  assert.deepEqual(saved.providers.primary.header_env, changed.header_env)
  const readiness = await configStatus({ requireExplicitFile: true })
  assert.equal(readiness.providers[0].requires_task_identity, true)
  assert.equal(readiness.providers[0].configured, false)
  assert.equal(
    (
      await current.request('/api/provider', {
        ...changed,
        headers: { Authorization: 'SYNTHETIC-REJECT' },
      })
    ).status,
    400
  )
  assert.equal(
    (
      await current.request('/api/provider', {
        ...changed,
        header_env: { 'X-Project': 'not a variable name' },
      })
    ).status,
    400
  )
  assert.equal(
    (await current.request('/api/provider', { ...changed, api_key: 'SYNTHETIC-UNUSED-KEY' }))
      .status,
    400
  )
  assert.deepEqual(JSON.parse(await readFile(files.filename, 'utf8')), saved)
  assert.equal((await current.request('/api/provider', update({ auth: 'none' }))).status, 200)
  let preserved = JSON.parse(await readFile(files.filename, 'utf8'))
  assert.deepEqual(preserved.providers.primary.headers, safeHeaders)
  assert.deepEqual(preserved.providers.primary.header_env, changed.header_env)
  assert.deepEqual(preserved.providers.openai, original.providers.openai)
  assert.equal(
    (
      await current.request(
        '/api/provider',
        update({ auth: 'none', headers: {}, header_env: {}, default_provider: 'openai' })
      )
    ).status,
    200
  )
  preserved = JSON.parse(await readFile(files.filename, 'utf8'))
  assert.deepEqual(preserved.providers.primary.headers, {})
  assert.deepEqual(preserved.providers.primary.header_env, {})
  assert.deepEqual(preserved.providers.openai, original.providers.openai)
  const beforeFinish = await readFile(files.filename, 'utf8')
  const failed = await current.request('/api/finish', {})
  assert.equal(failed.status, 400)
  const error = await failed.json()
  assert.equal(error.code, 'default_provider_invalid')
  assert.equal(error.field, 'default_provider')
  assert.equal(error.detail_field, 'api_key')
  assert.equal(error.reason, 'api_key_missing')
  assert.match(error.error, /API Key/)
  assert.equal(JSON.stringify(error).includes('openai'), false)
  assert.equal(JSON.stringify(error).includes('SYNTHETIC'), false)
  assert.equal(await readFile(files.filename, 'utf8'), beforeFinish)
  assert.equal((await current.request('/api/provider', update({ auth: 'none' }))).status, 200)
  assert.equal((await current.request('/api/finish', {})).status, 200)
  assert.deepEqual(await current.outcome, { status: 'configured' })
  await assertPortClosed(current.origin)
})
