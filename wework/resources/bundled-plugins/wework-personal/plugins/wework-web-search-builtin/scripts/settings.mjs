import { randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  SearchError,
  MAX_CONFIG_BYTES,
  configPath,
  configStatus,
  containsPrivateFields,
  exampleConfig,
  loadConfig,
  providerUrl,
  record,
  resolveProvider,
} from '../mcp/config.mjs'
import { runSearch, searchFailure } from '../search/engine.mjs'
import { persistConfig, privateFile, removeOwnedCredential } from './shared/private-storage.mjs'
import {
  readBody,
  runManagedSettings,
  sendJson,
  SettingsRequestError,
  startLocalSettings,
} from './shared/session.mjs'

const ADAPTERS = new Set(['searxng', 'generic_json'])
const STORAGE_ERRORS = new Set([
  'EACCES',
  'EPERM',
  'EROFS',
  'ENOSPC',
  'EDQUOT',
  'EIO',
  'ENOTDIR',
  'EISDIR',
])

function invalid(field, reason) {
  return new SearchError('invalid_request', 'Check the highlighted search settings.', {
    field,
    reason,
  })
}

function publicError(failure) {
  if (typeof failure === 'string') {
    return { error: { code: failure, message: 'Reopen search settings from Wework.' } }
  }
  if (failure instanceof SearchError || failure instanceof SettingsRequestError) {
    return {
      error: {
        code: failure.code,
        message: failure.message,
        ...(failure.field ? { field: failure.field } : {}),
        ...(failure.reason ? { reason: failure.reason } : {}),
      },
    }
  }
  return {
    error: {
      code: STORAGE_ERRORS.has(failure?.code) ? 'storage_error' : 'settings_error',
      message:
        'Cannot save local search settings. Check file permissions and available disk space.',
    },
  }
}

export async function settingsHealth(options = {}) {
  const status = await configStatus(options)
  return status.providers.some(
    provider => provider.id === status.default_provider && provider.configured
  )
    ? { status: 'configured' }
    : {
        status: 'configuration_required',
        hint: 'Open search settings and configure the default provider.',
      }
}

function safeUrl(provider) {
  try {
    return providerUrl(provider?.base_url, provider?.allow_http === true).toString()
  } catch {
    return ''
  }
}

async function publicConfig(configFile, current) {
  const config = current ?? (await loadConfig({ configFile }))
  const configured = new Set()
  await Promise.all(
    Object.keys(config.providers).map(async id => {
      try {
        await resolveProvider(config, id)
        configured.add(id)
      } catch {
        // The editor remains available when an individual profile needs repair.
      }
    })
  )
  return {
    default_provider: config.default_provider,
    providers: Object.entries(config.providers).map(([id, provider]) => ({
      id,
      name: typeof provider?.name === 'string' ? provider.name : id,
      adapter: ADAPTERS.has(provider?.adapter) ? provider.adapter : 'searxng',
      base_url: safeUrl(provider),
      allow_http: provider?.allow_http === true,
      timeout_seconds:
        typeof provider?.timeout_seconds === 'number' ? provider.timeout_seconds : 30,
      max_results: Number.isInteger(provider?.max_results) ? provider.max_results : 10,
      auth: {
        mode: ['none', 'bearer', 'header'].includes(provider?.auth?.mode)
          ? provider.auth.mode
          : 'none',
        header: typeof provider?.auth?.header === 'string' ? provider.auth.header : 'Authorization',
        has_credentials: Boolean(provider?.auth?.value_file || provider?.auth?.value_env),
      },
      request: containsPrivateFields(provider?.request) ? null : (provider?.request ?? null),
      response: containsPrivateFields(provider?.response) ? null : (provider?.response ?? null),
      request_redacted: containsPrivateFields(provider?.request),
      response_redacted: containsPrivateFields(provider?.response),
      configured: configured.has(id),
    })),
    examples: exampleConfig.providers,
  }
}

function text(value, field, maximum = 4096) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > maximum ||
    /[\0\r\n]/.test(value)
  ) {
    throw invalid(field, 'text_invalid')
  }
  return value.trim()
}

function providerUpdate(body) {
  if (!record(body)) throw invalid(null, 'object_required')
  if (!ADAPTERS.has(body.adapter)) throw invalid('adapter', 'adapter_invalid')
  if (typeof body.allow_http !== 'boolean') throw invalid('allow_http', 'boolean_required')
  if (!record(body.auth) || !['none', 'bearer', 'header'].includes(body.auth.mode))
    throw invalid('auth', 'auth_invalid')
  if (
    typeof body.api_key !== 'string' ||
    body.api_key.length > 64 * 1024 ||
    /[\0\r\n]/.test(body.api_key)
  ) {
    throw invalid('api_key', 'header_invalid')
  }
  if (body.auth.mode === 'none' && body.api_key) throw invalid('api_key', 'auth_key_mismatch')
  if (['value', 'value_file', 'value_env'].some(field => Object.hasOwn(body.auth, field))) {
    throw invalid('auth', 'credential_reference_forbidden')
  }
  const id = text(body.id, 'id', 128)
  return {
    id,
    previousId: body.previous_id ? text(body.previous_id, 'previous_id', 128) : null,
    key: body.api_key,
    provider: {
      name: text(body.name ?? id, 'name', 128),
      adapter: body.adapter,
      base_url: providerUrl(body.base_url, body.allow_http).toString(),
      allow_http: body.allow_http,
      timeout_seconds: body.timeout_seconds,
      max_results: body.max_results,
      auth: {
        mode: body.auth.mode,
        ...(body.auth.mode === 'header'
          ? { header: text(body.auth.header, 'auth_header', 128) }
          : {}),
      },
      ...(body.request === undefined ? {} : { request: body.request }),
      ...(body.response === undefined ? {} : { response: body.response }),
    },
  }
}

async function saveProvider(body, configFile) {
  const update = providerUpdate(body)
  const config = await loadConfig({ configFile })
  if (update.previousId && !Object.hasOwn(config.providers, update.previousId))
    throw invalid('previous_id', 'provider_missing')
  if (update.id !== update.previousId && Object.hasOwn(config.providers, update.id))
    throw invalid('id', 'duplicate_provider')
  const previous = update.previousId ? config.providers[update.previousId] : null
  const provider = { ...previous, ...update.provider }
  if (update.provider.auth.mode !== 'none' && !update.key) {
    const previousUrl = safeUrl(previous)
    if (
      previous &&
      (!previousUrl || new URL(previousUrl).origin !== new URL(provider.base_url).origin)
    ) {
      throw invalid('api_key', 'credential_origin_changed')
    }
    for (const key of ['value_file', 'value_env']) {
      if (previous?.auth?.[key]) provider.auth[key] = previous.auth[key]
    }
  }
  const directory = path.dirname(configFile)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  let credentialFile
  try {
    if (update.key) {
      credentialFile = path.join(directory, `credential-${randomUUID()}`)
      await privateFile(credentialFile, `${update.key}\n`)
      provider.auth.value_file = credentialFile
    }
    Object.defineProperty(config.providers, update.id, {
      value: provider,
      configurable: true,
      enumerable: true,
      writable: true,
    })
    if (update.previousId && update.previousId !== update.id)
      delete config.providers[update.previousId]
    if (!config.default_provider || config.default_provider === update.previousId)
      config.default_provider = update.id
    await resolveProvider(config, update.id)
    await persistSearchConfig(configFile, config, 'id')
  } catch (failure) {
    if (credentialFile) await unlink(credentialFile).catch(() => {})
    throw failure
  }
  await removeOwnedCredential(previous?.auth?.value_file, directory, filename =>
    Object.values(config.providers).some(
      item =>
        typeof item?.auth?.value_file === 'string' &&
        path.resolve(directory, item.auth.value_file) === filename
    )
  )
  return publicConfig(configFile, config)
}

function persistSearchConfig(configFile, config, field) {
  return persistConfig(configFile, config, contents => {
    if (Buffer.byteLength(contents, 'utf8') > MAX_CONFIG_BYTES) {
      throw invalid(field, 'config_too_large')
    }
  })
}

async function setDefault(body, configFile) {
  const provider = text(body?.provider, 'provider', 128)
  const config = await loadConfig({ configFile })
  await resolveProvider(config, provider)
  config.default_provider = provider
  await persistSearchConfig(configFile, config, 'provider')
  return publicConfig(configFile, config)
}

async function handleRequest(request, response, session, configFile, mutate) {
  if (request.method === 'GET' && request.url === '/api/config') {
    sendJson(response, 200, await publicConfig(configFile))
    return
  }
  if (request.method !== 'POST') {
    sendJson(response, 404, {
      error: { code: 'not_found', message: 'This settings endpoint does not exist.' },
    })
    return
  }
  const body = await readBody(request)
  if (request.url === '/api/provider') {
    sendJson(response, 200, await mutate(() => saveProvider(body, configFile)))
  } else if (request.url === '/api/default') {
    sendJson(response, 200, await mutate(() => setDefault(body, configFile)))
  } else if (request.url === '/api/test') {
    const provider = text(body?.provider, 'provider', 128)
    const query = text(body?.query, 'query')
    try {
      const result = await runSearch({ provider, query, max_results: 3 }, session.signal, {
        configFile,
      })
      sendJson(response, 200, { status: 'ok', ...result })
    } catch (failure) {
      sendJson(response, 400, searchFailure(failure))
    }
  } else if (request.url === '/api/finish') {
    await mutate(async () => {
      const config = await loadConfig({ configFile })
      await resolveProvider(config)
    })
    response.once('finish', () => session.finish({ status: 'configured' }))
    sendJson(response, 200, { status: 'configured' })
  } else if (request.url === '/api/cancel') {
    response.once('finish', () => session.finish({ status: 'cancelled' }))
    sendJson(response, 200, { status: 'cancelled' })
  } else
    sendJson(response, 404, {
      error: { code: 'not_found', message: 'This settings endpoint does not exist.' },
    })
}

export async function startSettings({
  openBrowser,
  timeoutMs = null,
  configFile = configPath(),
  signal,
} = {}) {
  const filename = path.resolve(configFile)
  const [html, client, messages] = await Promise.all([
    readFile(new URL('./settings.html', import.meta.url), 'utf8'),
    readFile(new URL('./settings-client.mjs', import.meta.url), 'utf8'),
    readFile(new URL('./settings-messages.mjs', import.meta.url), 'utf8'),
  ])
  let writes = Promise.resolve()
  const mutate = action => {
    const work = writes.then(action)
    writes = work.catch(() => {})
    return work
  }
  return startLocalSettings({
    html,
    assets: { '/settings-client.mjs': client, '/settings-messages.mjs': messages },
    headerName: 'x-search-settings-token',
    openBrowser,
    timeoutMs,
    signal,
    error: publicError,
    onRequest: (request, response, session) =>
      handleRequest(request, response, session, filename, mutate),
    settled: () => writes,
  })
}

export async function runSettingsCommand({ openBrowser } = {}) {
  const action = process.argv[2]
  const result =
    action === 'start'
      ? process.env.WEWORK_PLUGIN_CONFIGURATION_SESSION === '1'
        ? await runManagedSettings(startSettings, { openBrowser })
        : await startSettings({ openBrowser })
      : { status: 'error', hint: 'Use start to open search settings.' }
  process.stdout.write(`${JSON.stringify(result)}\n`)
  if (!['configured', 'cancelled'].includes(result.status)) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runSettingsCommand().catch(() => {
    process.stdout.write('{"status":"error","hint":"Local search settings are unavailable."}\n')
    process.exitCode = 1
  })
}
