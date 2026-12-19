import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { configStatus, loadConfig, resolveProvider, SearchError } from '../mcp/config.mjs'

async function fixture(t, value) {
  const directory = await mkdtemp(path.join(tmpdir(), 'search-config-'))
  const configFile = path.join(directory, 'config.json')
  if (value) await writeFile(configFile, JSON.stringify(value), { mode: 0o600 })
  t.after(() => rm(directory, { recursive: true, force: true }))
  return { directory, configFile }
}

const searxng = overrides => ({
  adapter: 'searxng',
  base_url: 'http://localhost:8080/search',
  auth: { mode: 'none' },
  ...overrides,
})
const config = providers => ({
  version: 1,
  default_provider: Object.keys(providers)[0] ?? null,
  providers,
})

test('missing or damaged configuration never invents a ready service or exposes file content', async t => {
  const files = await fixture(t)
  assert.deepEqual(await loadConfig(files), { version: 1, default_provider: null, providers: {} })
  assert.deepEqual(await configStatus(files), { default_provider: null, providers: [] })
  await writeFile(files.configFile, '{"api_key":"SYNTHETIC-CONFIG-SECRET"')
  const status = await configStatus(files)
  assert.equal(status.error.code, 'invalid_config')
  assert.equal(JSON.stringify(status).includes('SYNTHETIC'), false)
  assert.equal(JSON.stringify(status).includes(files.configFile), false)
})

test('an unconfigured default does not block another profile and status redacts credentials', async t => {
  const files = await fixture(
    t,
    config({
      broken: searxng({ auth: { mode: 'bearer', value_file: 'missing-secret-file' } }),
      other: searxng(),
    })
  )
  const loaded = await loadConfig(files)
  assert.equal((await resolveProvider(loaded, 'other')).id, 'other')
  const status = await configStatus(files)
  assert.equal(status.providers[0].configured, false)
  assert.equal(status.providers[1].configured, true)
  assert.equal(JSON.stringify(status).includes('missing-secret-file'), false)
  assert.equal(JSON.stringify(status).includes('base_url'), false)
  assert.equal(JSON.stringify(status).includes('headers'), false)
})

test('generic JSON accepts public scalar parameters and normalizes a root-array response', async () => {
  const provider = await resolveProvider(
    config({
      custom: {
        adapter: 'generic_json',
        base_url: 'https://search.example.invalid/api',
        request: {
          query_param: 'query',
          limit_param: null,
          extra_params: { author: 'Ada', count: 3, compact: true },
        },
        response: {
          items_path: '',
          fields: { title: 'metadata.title', url: 'link', snippet: 'description' },
        },
      },
    })
  )
  assert.deepEqual(provider.request.extra_params, { author: 'Ada', count: 3, compact: true })
  assert.equal(provider.response.items_path, '')
  assert.equal(provider.request.limit_param, null)
  for (const key of ['api_key', 'accessToken', 'clientSecret']) {
    await assert.rejects(
      resolveProvider(
        config({
          custom: {
            adapter: 'generic_json',
            base_url: 'https://search.example.invalid/api',
            request: { extra_params: { [key]: 'SYNTHETIC-SECRET' } },
          },
        })
      ),
      error =>
        error instanceof SearchError &&
        error.reason === 'public_parameters_required' &&
        !error.message.includes('SYNTHETIC')
    )
  }
})

test('endpoints require explicit non-loopback HTTP consent and cannot hide credentials in URL components', async () => {
  await resolveProvider(config({ local: searxng({ base_url: 'http://127.1.2.3/search' }) }))
  await resolveProvider(config({ local: searxng({ base_url: 'http://[::1]:8080/search' }) }))
  await resolveProvider(config({ internal: searxng({ base_url: 'https://search.internal/api' }) }))
  await resolveProvider(
    config({ internal: searxng({ base_url: 'http://search.internal/api', allow_http: true }) })
  )
  for (const base_url of [
    'http://search.internal/api',
    'https://user:SYNTHETIC@search.example/api',
    'https://search.example/api?key=SYNTHETIC',
    'https://search.example/api#SYNTHETIC',
  ]) {
    await assert.rejects(
      resolveProvider(config({ invalid: searxng({ base_url }) })),
      error =>
        error instanceof SearchError &&
        error.field === 'base_url' &&
        !error.message.includes('SYNTHETIC')
    )
  }
})

test('header mode sends its complete value without a Bearer prefix and reloads referenced secrets', async t => {
  const files = await fixture(
    t,
    config({
      custom: searxng({
        auth: { mode: 'header', header: 'Authorization', value_file: 'key' },
        timeout_seconds: 0.1,
      }),
    })
  )
  await writeFile(path.join(files.directory, 'key'), 'Custom SYNTHETIC-FIRST\n', { mode: 0o600 })
  const loaded = await loadConfig(files)
  assert.equal(
    (await resolveProvider(loaded)).headers.get('authorization'),
    'Custom SYNTHETIC-FIRST'
  )
  await writeFile(path.join(files.directory, 'key'), 'Custom SYNTHETIC-SECOND\n')
  assert.equal(
    (await resolveProvider(loaded)).headers.get('authorization'),
    'Custom SYNTHETIC-SECOND'
  )
  assert.equal((await resolveProvider(loaded)).timeoutSeconds, 0.1)
  assert.equal(JSON.stringify(await configStatus(files)).includes('SYNTHETIC'), false)
  assert.equal(JSON.stringify(await configStatus(files)).includes(files.directory), false)
  loaded.providers.custom.auth.header = 'Expect'
  await assert.rejects(
    resolveProvider(loaded),
    error => error.field === 'auth_header' && error.reason === 'header_invalid'
  )
  await writeFile(files.configFile, JSON.stringify(loaded))
  const unsupported = await configStatus(files)
  assert.equal(unsupported.providers[0].configured, false)
  assert.equal(unsupported.providers[0].error.field, 'auth_header')
  loaded.providers.custom.auth.header = 'Authorization'
  await writeFile(path.join(files.directory, 'key'), 'Custom SECRET\r\nInjected: value')
  await assert.rejects(
    resolveProvider(loaded),
    error => error.reason === 'header_invalid' && !error.message.includes('SECRET')
  )
})

test('credential rotation refreshes one local snapshot without changing the selected provider', async t => {
  const initial = config({
    selected: searxng({ auth: { mode: 'header', header: 'Authorization', value_file: 'old-key' } }),
    other: searxng(),
  })
  const files = await fixture(t, initial)
  await writeFile(path.join(files.directory, 'old-key'), 'Custom SYNTHETIC-OLD\n', { mode: 0o600 })
  const stale = await loadConfig(files)
  await writeFile(path.join(files.directory, 'new-key'), 'Custom SYNTHETIC-ROTATED\n', {
    mode: 0o600,
  })
  initial.default_provider = 'other'
  initial.providers.selected.auth.value_file = 'new-key'
  await writeFile(files.configFile, JSON.stringify(initial))
  await rm(path.join(files.directory, 'old-key'))
  const current = await resolveProvider(stale)
  assert.equal(current.id, 'selected')
  assert.equal(current.headers.get('authorization'), 'Custom SYNTHETIC-ROTATED')

  await rm(path.join(files.directory, 'new-key'))
  await assert.rejects(
    resolveProvider(stale),
    error =>
      error.reason === 'credential_file_unavailable' && !JSON.stringify(error).includes('SYNTHETIC')
  )
  await assert.rejects(
    resolveProvider(await loadConfig(files), 'selected'),
    error => error.reason === 'credential_file_unavailable'
  )
})

test('credential references reject non-files, oversize input and ambiguous bindings without hanging', async t => {
  const files = await fixture(t)
  const credential = path.join(files.directory, 'credential')
  await mkdir(credential)
  const make = () =>
    config({ custom: searxng({ auth: { mode: 'bearer', value_file: credential } }) })
  await assert.rejects(
    resolveProvider(make()),
    error => error.reason === 'credential_file_unavailable'
  )
  await rm(credential, { recursive: true })
  await writeFile(credential, Buffer.alloc(64 * 1024 + 1, 65))
  await assert.rejects(
    resolveProvider(make()),
    error => error.reason === 'credential_file_unavailable'
  )
  await assert.rejects(
    resolveProvider(
      config({
        custom: searxng({
          auth: { mode: 'bearer', value_file: credential, value_env: 'NOT_READ' },
        }),
      })
    ),
    error => error.reason === 'credential_reference_ambiguous'
  )
  if (process.platform !== 'win32') {
    await rm(credential)
    await promisify(execFile)('mkfifo', [credential])
    await assert.rejects(
      resolveProvider(make()),
      error => error.reason === 'credential_file_unavailable'
    )
    await assert.rejects(
      loadConfig({ configFile: credential }),
      error => error.code === 'invalid_config'
    )
  }
  assert.equal((await readFile(files.configFile).catch(() => Buffer.alloc(0))).length, 0)
})
