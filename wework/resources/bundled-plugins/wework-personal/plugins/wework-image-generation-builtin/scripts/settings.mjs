import { execFile } from 'node:child_process'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile, mkdir, open, rename, unlink, lstat } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { settingsErrorResponse } from './settings-errors.mjs'
import { pathToFileURL } from 'node:url'
import {
  configPath,
  exampleConfig,
  loadConfig,
  configStatus,
  resolveProvider,
  serviceUrl,
  ImageError,
} from '../mcp/config.mjs'

const SETUP_TIMEOUT_MS = 5 * 60 * 1000
const MAX_BODY_BYTES = 64 * 1024
const ADAPTERS = new Set(['openai-images', 'seedream', 'json'])
const STORAGE_REASONS = {
  EACCES: 'file_permissions',
  EPERM: 'file_permissions',
  EROFS: 'file_permissions',
  ENOSPC: 'disk_full',
  EDQUOT: 'disk_full',
  EIO: 'storage_unavailable',
  ENOTDIR: 'storage_unavailable',
  EISDIR: 'storage_unavailable',
  ENOENT: 'storage_unavailable',
}

function invalid(field, reason, code = 'invalid_request') {
  return new ImageError(code, 'Invalid local settings.', { field, reason })
}

function publicError(error) {
  const storage = Object.hasOwn(STORAGE_REASONS, error?.code) ? STORAGE_REASONS[error.code] : null
  return settingsErrorResponse(
    storage ? 'storage_error' : error instanceof ImageError ? error.code : 'settings_error',
    error instanceof ImageError ? error.field : null,
    storage || (error instanceof ImageError ? error.reason : null)
  )
}

export async function settingsHealth(options) {
  try {
    const status = await configStatus({ ...options, deferTaskIdentity: true })
    const ready = status.providers.some(
      provider => provider.id === status.default_provider && provider.configured
    )
    return ready
      ? { status: 'configured' }
      : {
          status: 'configuration_required',
          hint: 'Open image service settings to configure the default provider.',
        }
  } catch {
    return {
      status: 'configuration_required',
      hint: 'Open image service settings and check the local configuration.',
    }
  }
}

function publicUrl(value) {
  try {
    return serviceUrl(value).toString()
  } catch {
    return ''
  }
}

function containsCredentials(value) {
  if (Array.isArray(value)) return value.some(containsCredentials)
  if (!value || typeof value !== 'object') return false
  const privateKey =
    /^(?:api[_-]?key.*|(?:access|refresh|bearer)[_-]?token|token|.*secret.*|password|authorization|cookie|headers|header_env)$/i
  return Object.entries(value).some(
    ([key, item]) => privateKey.test(key) || containsCredentials(item)
  )
}

function publicHeaderSettings(value, environment = false) {
  if (value === undefined) return { value: {}, redacted: false }
  const readable =
    validObject(value) &&
    Object.entries(value).every(
      ([name, item]) =>
        typeof item === 'string' &&
        (environment
          ? /^[A-Za-z_][A-Za-z0-9_]*$/.test(item)
          : !/auth|cookie|token|key|secret|pass(?:word|phrase)|credential|private|signature|session|csrf|xsrf|jwt/i.test(
              name
            ))
    )
  return { value: readable ? value : null, redacted: !readable }
}

async function publicConfig(current) {
  const config = current ?? (await loadConfig())
  return {
    config_path: configPath(),
    default_provider: config.default_provider,
    providers: Object.entries(config.providers).map(([id, provider]) => {
      const headers = publicHeaderSettings(provider?.headers)
      const bindings = publicHeaderSettings(provider?.header_env, true)
      return {
        id,
        adapter: ADAPTERS.has(provider?.adapter) ? provider.adapter : 'openai-images',
        base_url: publicUrl(provider?.base_url),
        model: typeof provider?.model === 'string' ? provider.model : '',
        defaults: containsCredentials(provider?.defaults) ? null : (provider?.defaults ?? {}),
        defaults_redacted: containsCredentials(provider?.defaults),
        mapping: containsCredentials(provider?.mapping) ? null : (provider?.mapping ?? null),
        mapping_redacted: containsCredentials(provider?.mapping),
        auth: provider?.auth === 'none' ? 'none' : 'bearer',
        headers: headers.value,
        headers_redacted: headers.redacted,
        header_env: bindings.value,
        header_env_redacted: bindings.redacted,
        has_credentials: Boolean(
          provider?.api_key_file || provider?.api_key_env || provider?.auth === 'none'
        ),
      }
    }),
    examples: Object.entries(exampleConfig.providers).map(([id, provider]) => ({
      id,
      adapter: provider.adapter,
      base_url: provider.base_url,
      model: provider.model,
      defaults: provider.defaults,
    })),
  }
}

function validObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
}

function requiredText(value, field, maxLength = 4096) {
  if (typeof value !== 'string' || !value.trim()) throw invalid(field, 'required')
  if (value.length > maxLength) throw invalid(field, 'text_too_long')
  if (value.includes('\0')) throw invalid(field, 'text_invalid')
  return value.trim()
}

function headerMap(value, environment = false) {
  if (value === undefined) return undefined
  const field = environment ? 'header_env' : 'headers'
  if (!validObject(value)) throw invalid(field, 'object_required')
  if (
    Object.entries(value).some(
      ([name, item]) =>
        !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) ||
        typeof item !== 'string' ||
        /[\0\r\n]/.test(item)
    )
  ) {
    throw invalid(field, 'header_invalid')
  }
  if (environment && Object.values(value).some(item => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(item)))
    throw invalid(field, 'environment_name_invalid')
  if (!environment && containsCredentials(value)) {
    throw invalid(field, 'credentials_forbidden')
  }
  return value
}

function providerUpdate(body) {
  if (!validObject(body)) throw invalid(null, 'object_required')
  if (!ADAPTERS.has(body.adapter)) throw invalid('adapter', 'adapter_invalid')
  if (body.defaults !== undefined && !validObject(body.defaults))
    throw invalid('defaults', 'object_required')
  if (
    typeof body.api_key !== 'string' ||
    body.api_key.length > 16 * 1024 ||
    /[\0\r\n]/.test(body.api_key)
  ) {
    throw invalid('api_key', 'api_key_invalid')
  }
  if (body.mapping !== undefined && body.mapping !== null && !validObject(body.mapping)) {
    throw invalid('mapping', 'object_required')
  }
  for (const field of ['defaults', 'mapping'])
    if (containsCredentials(body[field])) throw invalid(field, 'credentials_forbidden')
  if (body.auth !== undefined && !['bearer', 'none'].includes(body.auth)) {
    throw invalid('auth', 'auth_invalid')
  }
  if (body.auth === 'none' && body.api_key.trim()) {
    throw invalid('api_key', 'auth_key_mismatch')
  }
  return {
    id: requiredText(body.id, 'id', 128),
    previousId: body.previous_id ? requiredText(body.previous_id, 'previous_id', 128) : null,
    defaultProvider: requiredText(body.default_provider, 'default_provider', 128),
    adapter: body.adapter,
    model: requiredText(body.model, 'model'),
    base_url: serviceUrl(requiredText(body.base_url, 'base_url')).toString().replace(/\/$/, ''),
    defaults: body.defaults,
    mapping: body.mapping,
    key: body.api_key.trim(),
    auth: body.auth,
    headers: headerMap(body.headers),
    header_env: headerMap(body.header_env, true),
  }
}

async function privateFile(filename, contents) {
  const file = await open(filename, 'wx', 0o600)
  try {
    await file.writeFile(contents)
    await file.sync()
  } finally {
    await file.close()
  }
}

async function persistConfig(filename, config) {
  const temporary = path.join(path.dirname(filename), `.config-${randomUUID()}.tmp`)
  try {
    await privateFile(temporary, `${JSON.stringify(config, null, 2)}\n`)
    await rename(temporary, filename)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

async function saveProvider(body) {
  const update = providerUpdate(body)
  const config = await loadConfig()
  if (update.previousId && !Object.hasOwn(config.providers, update.previousId)) {
    throw invalid('previous_id', 'provider_missing', 'invalid_provider')
  }
  if (update.id !== update.previousId && Object.hasOwn(config.providers, update.id)) {
    throw invalid('id', 'duplicate_provider')
  }
  const previous = update.previousId === null ? undefined : config.providers[update.previousId]
  const provider = {
    ...previous,
    adapter: update.adapter,
    model: update.model,
    base_url: update.base_url,
  }
  for (const field of ['auth', 'headers', 'header_env']) {
    if (update[field] !== undefined) provider[field] = update[field]
  }
  if (update.defaults !== undefined) provider.defaults = update.defaults
  else provider.defaults ??= {}
  if (update.mapping === null) delete provider.mapping
  else if (update.mapping !== undefined) provider.mapping = update.mapping
  return saveProviderConfig(config, provider, update, previous?.api_key_file)
}

async function cleanupPreviousCredential(config, previousFile, directory) {
  if (typeof previousFile !== 'string') return
  const filename = path.resolve(directory, previousFile)
  if (
    path.dirname(filename) !== directory ||
    !/^credential-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      path.basename(filename)
    )
  )
    return
  if (
    Object.values(config.providers).some(
      provider =>
        typeof provider?.api_key_file === 'string' &&
        path.resolve(directory, provider.api_key_file) === filename
    )
  )
    return
  try {
    if ((await lstat(filename)).isFile()) await unlink(filename)
  } catch {
    /* Saved configuration remains valid if an old credential cannot be removed. */
  }
}

async function saveProviderConfig(config, provider, update, previousFile) {
  const filename = configPath()
  const directory = path.dirname(filename)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  let credentialFile
  try {
    if (update.key) {
      credentialFile = path.join(directory, `credential-${randomUUID()}`)
      await privateFile(credentialFile, `${update.key}\n`)
      provider.api_key_file = credentialFile
      delete provider.api_key_env
      delete provider.api_key
    }
    Object.defineProperty(config.providers, update.id, {
      value: provider,
      configurable: true,
      enumerable: true,
      writable: true,
    })
    if (update.previousId && update.previousId !== update.id)
      delete config.providers[update.previousId]
    config.default_provider =
      update.defaultProvider === update.previousId ? update.id : update.defaultProvider
    if (!Object.hasOwn(config.providers, config.default_provider)) {
      throw invalid('default_provider', 'default_missing', 'invalid_provider')
    }
    await resolveProvider(config, update.id, { deferTaskIdentity: true })
    await persistConfig(filename, config)
  } catch (error) {
    if (credentialFile) await unlink(credentialFile).catch(() => {})
    throw error
  }
  if (credentialFile) await cleanupPreviousCredential(config, previousFile, directory)
  return publicConfig(config)
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

function tokenMatches(received, expected) {
  if (typeof received !== 'string') return false
  const actual = Buffer.from(received)
  const desired = Buffer.from(expected)
  return actual.length === desired.length && timingSafeEqual(actual, desired)
}

async function readBody(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw invalid(null, 'json_invalid')
  }
  const chunks = []
  let bytes = 0
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes > MAX_BODY_BYTES) throw invalid(null, 'request_too_large')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw invalid(null, 'json_invalid')
  }
}

function securityHeaders(response, nonce) {
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Referrer-Policy', 'no-referrer')
  response.setHeader(
    'Content-Security-Policy',
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`
  )
}

async function finishRequest(response, finish) {
  const config = await loadConfig({ requireExplicitFile: true })
  try {
    await resolveProvider(config, config.default_provider, { deferTaskIdentity: true })
  } catch (error) {
    const failure = publicError(error)
    sendJson(
      response,
      400,
      settingsErrorResponse(
        'default_provider_invalid',
        'default_provider',
        failure.reason,
        failure.field
      )
    )
    return
  }
  response.once('finish', () => finish({ status: 'configured' }))
  sendJson(response, 200, { status: 'configured' })
}

async function launchBrowser(url, signal) {
  const [program, args] =
    process.platform === 'darwin'
      ? ['/usr/bin/open', [url]]
      : process.platform === 'win32'
        ? [
            path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'),
            ['url.dll,FileProtocolHandler', url],
          ]
        : ['xdg-open', [url]]
  await new Promise((resolve, reject) => {
    execFile(program, args, { timeout: 10_000, windowsHide: true, signal }, error => {
      if (error) reject(new Error('The local settings page could not be opened.'))
      else resolve()
    })
  })
}

export async function startSettings({
  openBrowser = launchBrowser,
  timeoutMs = SETUP_TIMEOUT_MS,
} = {}) {
  const html = await readFile(new URL('./settings.html', import.meta.url), 'utf8')
  const token = randomBytes(32).toString('hex')
  const nonce = randomBytes(18).toString('base64')
  const expiresAt = Date.now() + timeoutMs
  const client = await readFile(new URL('./settings-client.mjs', import.meta.url), 'utf8')
  const errors = await readFile(new URL('./settings-errors.mjs', import.meta.url), 'utf8')
  const browser = new AbortController()
  const sockets = new Set()
  let finish
  let settled = false
  const outcome = new Promise(resolve => {
    finish = result => {
      if (settled) return
      settled = true
      resolve(result)
    }
  })
  let writes = Promise.resolve()
  let origin
  const server = createServer((request, response) => {
    securityHeaders(response, nonce)
    void handleRequest(request, response, {
      origin,
      token,
      nonce,
      html,
      client,
      errors,
      expiresAt,
      finish,
      save: body => {
        const work = writes.then(() => saveProvider(body))
        writes = work.catch(() => {})
        return work
      },
    }).catch(error => {
      if (!response.headersSent) sendJson(response, 400, publicError(error))
      else response.destroy()
    })
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  const cancel = () => finish({ status: 'cancelled', hint: 'Local image settings were cancelled.' })
  const timer = setTimeout(
    () =>
      finish({ status: 'expired', hint: 'Local image settings timed out. Open settings again.' }),
    timeoutMs
  )
  process.once('SIGTERM', cancel)
  process.once('SIGINT', cancel)
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    origin = `http://127.0.0.1:${server.address().port}`
    const opened = await Promise.race([
      Promise.resolve(openBrowser(`${origin}/#${token}`, browser.signal)).then(() => null),
      outcome.then(result => ({ result })),
    ])
    if (opened) return opened.result
    return await outcome
  } catch {
    return {
      status: 'error',
      hint: 'The local settings page could not be opened. Check the system browser and try again.',
    }
  } finally {
    clearTimeout(timer)
    browser.abort()
    process.removeListener('SIGTERM', cancel)
    process.removeListener('SIGINT', cancel)
    server.close()
    for (const socket of sockets) socket.destroy()
    await writes
  }
}

async function handleRequest(request, response, session) {
  const expected = new URL(session.origin)
  if (
    request.headers.host !== expected.host ||
    (request.headers.origin && request.headers.origin !== session.origin)
  ) {
    sendJson(response, 403, settingsErrorResponse('request_forbidden'))
    return
  }
  if (request.method === 'GET' && request.url === '/') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(
      session.html
        .replaceAll('__NONCE__', session.nonce)
        .replaceAll('__EXPIRES_AT__', String(session.expiresAt))
    )
    return
  }
  if (request.method === 'GET' && request.url === '/settings-client.mjs') {
    response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' })
    response.end(session.client)
    return
  }
  if (request.method === 'GET' && request.url === '/settings-errors.mjs') {
    response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' })
    response.end(session.errors)
    return
  }
  if (
    !tokenMatches(request.headers['x-image-settings-token'], session.token) ||
    (request.method === 'POST' && request.headers.origin !== session.origin)
  ) {
    const code =
      request.method === 'POST' && request.headers.origin !== session.origin
        ? 'request_forbidden'
        : 'session_expired'
    sendJson(response, 403, settingsErrorResponse(code))
    return
  }
  if (request.method === 'GET' && request.url === '/api/config') {
    sendJson(response, 200, await publicConfig())
  } else if (request.method === 'POST' && request.url === '/api/provider') {
    sendJson(response, 200, await session.save(await readBody(request)))
  } else if (request.method === 'POST' && request.url === '/api/finish') {
    await readBody(request)
    await finishRequest(response, session.finish)
  } else if (request.method === 'POST' && request.url === '/api/cancel') {
    await readBody(request)
    response.once('finish', () => session.finish({ status: 'cancelled' }))
    sendJson(response, 200, { status: 'cancelled' })
  } else sendJson(response, 404, { error: 'This settings endpoint does not exist.' })
}

async function main() {
  const action = process.argv[2]
  let result
  if (action === 'start') result = await startSettings()
  else result = { status: 'error', hint: 'Use start to open image settings.' }
  process.stdout.write(`${JSON.stringify(result)}\n`)
  if (!['configured', 'cancelled', 'expired'].includes(result.status)) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(() => {
    process.stdout.write('{"status":"error","hint":"Local image settings are unavailable."}\n')
    process.exitCode = 1
  })
}
