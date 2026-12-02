import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Script } from 'node:vm'
import { startSettings, settingsHealth } from './settings.mjs'
import { configStatus } from '../mcp/config.mjs'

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
        headers: { 'X-Private': 'SYNTHETIC-HEADER' },
        defaults: { n: 1, api_key: 'SYNTHETIC-LEGACY-DEFAULT' },
        mapping: { generate: { body: { token: 'SYNTHETIC-LEGACY-MAPPING' } } },
      },
    },
  }
  await writeFile(files.filename, JSON.stringify(original), { mode: 0o600 })
  const visible = await (await current.request('/api/config')).json()
  assert.equal(JSON.stringify(visible).includes('SYNTHETIC'), false)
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
  }
  await writeFile(files.filename, JSON.stringify(original), { mode: 0o600 })
  const current = await session(t)
  const newProvider = await current.request(
    '/api/provider',
    update({ id: 'fresh', previous_id: null })
  )
  assert.equal(newProvider.status, 400)
  assert.deepEqual(JSON.parse(await readFile(files.filename, 'utf8')), original)
  assert.equal(await readFile(externalKey, 'utf8'), 'SYNTHETIC-NULL-PROFILE-KEY')
  for (const headers of [{ Origin: 'https://example.invalid' }, { 'X-Image-Settings-Token': '' }])
    assert.equal(
      (await current.request('/api/config', undefined, headers)).status,
      403,
      JSON.stringify(headers)
    )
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
  const source = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1]
  assert.ok(source)
  new Script(source)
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

test('settings configure gateway authentication without reading disabled keys or returning headers', async t => {
  const previousIdentity = process.env.WEGENT_SKILL_USER_NAME
  delete process.env.WEGENT_SKILL_USER_NAME
  t.after(() => {
    if (previousIdentity === undefined) delete process.env.WEGENT_SKILL_USER_NAME
    else process.env.WEGENT_SKILL_USER_NAME = previousIdentity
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
    },
  }
  const files = await fixture(t, original)
  const current = await session(t)
  const visible = await (await current.request('/api/config')).json()
  assert.equal(JSON.stringify(visible).includes('SYNTHETIC'), false)
  assert.equal(visible.providers[0].has_headers, true)
  const changed = update({
    auth: 'none',
    headers: { 'X-Client': 'gateway-test', 'X-Task-User': '${task_data.user.name}' },
    header_env: { 'X-User-Binding': 'WEGENT_SKILL_USER_NAME' },
    defaults: { n: 1 },
  })
  const reply = await current.request('/api/provider', changed)
  assert.equal(reply.status, 200)
  const publicReply = await reply.json()
  assert.equal(publicReply.providers[0].auth, 'none')
  assert.equal(Object.hasOwn(publicReply.providers[0], 'headers'), false)
  assert.deepEqual(await settingsHealth(), { status: 'configured' })
  const saved = JSON.parse(await readFile(files.filename, 'utf8'))
  assert.deepEqual(saved.providers.primary.headers, {
    ...changed.headers,
    'X-Task-User': '{{user.name}}',
  })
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
  assert.equal((await current.request('/api/finish', {})).status, 200)
  assert.deepEqual(await current.outcome, { status: 'configured' })
  await assertPortClosed(current.origin)
})
