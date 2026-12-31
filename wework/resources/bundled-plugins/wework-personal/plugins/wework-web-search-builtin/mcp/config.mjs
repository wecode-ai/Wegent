import { open, readFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const CONFIG_FILE = Symbol('configFile')
const MISSING_CREDENTIAL = Symbol('missingCredential')
export const MAX_CONFIG_BYTES = 256 * 1024
const MAX_SECRET_BYTES = 64 * 1024
const ADAPTERS = new Set(['searxng', 'generic_json'])
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const PRIVATE_FIELD =
  /(?:^|[_-])(?:auth|authorization|cookie|tokens?|api[_-]?key|apikey|secret|password|passphrase|credential|signature|session|csrf|xsrf|jwt)(?:$|[_-])/i
const FORBIDDEN_AUTH_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'expect',
])

export class SearchError extends Error {
  constructor(code, message, { field, reason } = {}) {
    super(message)
    this.name = 'SearchError'
    this.code = code
    if (field) this.field = field
    if (reason) this.reason = reason
  }
}

export function searchErrorDetails(error) {
  if (error instanceof SearchError) {
    const { code, message, field, reason } = error
    return { code, message, field, reason }
  }
  return { code: 'search_failed', message: 'Check local search plugin settings.' }
}

export const configPath = () =>
  path.resolve(
    process.env.WEWORK_SEARCH_CONFIG ||
      path.join(homedir(), '.config', 'wework-web-search', 'config.json')
  )

export const exampleConfig = JSON.parse(
  await readFile(new URL('../config/defaults.json', import.meta.url), 'utf8')
)

export function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function invalid(field, reason, message = 'Check the local search provider configuration.') {
  return new SearchError('invalid_config', message, { field, reason })
}

export function containsPrivateFields(value) {
  if (Array.isArray(value)) return value.some(containsPrivateFields)
  if (!record(value)) return false
  return Object.entries(value).some(
    ([key, item]) =>
      PRIVATE_FIELD.test(key.replace(/([a-z0-9])([A-Z])/g, '$1_$2')) || containsPrivateFields(item)
  )
}

export function providerUrl(value, allowHttp = false) {
  let url
  try {
    if (typeof value !== 'string' || value.length > 4096) throw new Error()
    url = new URL(value)
  } catch {
    throw invalid('base_url', 'url_invalid', 'Enter the complete search endpoint URL.')
  }
  if (url.username || url.password || url.search || url.hash) {
    throw invalid(
      'base_url',
      'url_components',
      'The endpoint must not contain credentials, a query or a fragment.'
    )
  }
  const loopback =
    ['localhost', '[::1]'].includes(url.hostname) || /^127(?:\.\d{1,3}){3}$/.test(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (loopback || allowHttp))) {
    throw invalid(
      'base_url',
      'url_scheme',
      'Use HTTPS, or explicitly allow HTTP for this provider.'
    )
  }
  return url
}

async function boundedFile(filename, maximum) {
  const file = await open(filename, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > maximum) throw new Error('Unsupported configuration file.')
    const buffer = Buffer.alloc(maximum + 1)
    let size = 0
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size)
      if (!bytesRead) break
      size += bytesRead
    }
    if (size > maximum) throw new Error('File exceeds its supported size.')
    return buffer.subarray(0, size).toString('utf8')
  } finally {
    await file.close()
  }
}

export async function loadConfig({ configFile = configPath() } = {}) {
  const filename = path.resolve(configFile)
  let config
  try {
    config = JSON.parse(await boundedFile(filename, MAX_CONFIG_BYTES))
  } catch (error) {
    if (error.code === 'ENOENT') config = { version: 1, default_provider: null, providers: {} }
    else throw invalid(null, 'config_unreadable', 'Cannot read the local search configuration.')
  }
  if (
    !record(config) ||
    config.version !== 1 ||
    !record(config.providers) ||
    !(config.default_provider === null || typeof config.default_provider === 'string')
  )
    throw invalid(
      null,
      'config_invalid',
      'Search configuration requires version 1 and provider profiles.'
    )
  Object.defineProperty(config, CONFIG_FILE, { value: filename })
  return config
}

function text(value, field, { empty = false, maximum = 256 } = {}) {
  if (
    typeof value !== 'string' ||
    (!empty && !value.trim()) ||
    value.length > maximum ||
    /[\0\r\n]/.test(value)
  ) {
    throw invalid(field, 'text_invalid')
  }
  return value
}

function integer(value, field, fallback, maximum) {
  const selected = value ?? fallback
  if (!Number.isInteger(selected) || selected < 1 || selected > maximum) {
    throw invalid(field, 'number_invalid')
  }
  return selected
}

function timeout(value) {
  const selected = value ?? 30
  if (
    typeof selected !== 'number' ||
    !Number.isFinite(selected) ||
    selected <= 0 ||
    selected * 1000 > 2_147_483_647
  ) {
    throw invalid('timeout_seconds', 'number_invalid')
  }
  return selected
}

function jsonPath(value, field, empty = false) {
  text(value, field, { empty })
  if (
    value &&
    value.split('.').some(part => !part || ['__proto__', 'prototype', 'constructor'].includes(part))
  ) {
    throw invalid(field, 'path_invalid')
  }
  return value
}

function genericRequest(value) {
  const request = value ?? {}
  if (!record(request) || (request.method !== undefined && request.method !== 'GET')) {
    throw invalid('request', 'request_invalid', 'Generic JSON search supports GET requests.')
  }
  const query = text(request.query_param ?? 'q', 'query_param')
  const limit =
    request.limit_param === null ? null : text(request.limit_param ?? 'limit', 'limit_param')
  const extra = request.extra_params ?? {}
  if (
    !record(extra) ||
    containsPrivateFields(extra) ||
    Object.values(extra).some(
      item =>
        !['string', 'number', 'boolean'].includes(typeof item) ||
        (typeof item === 'number' && !Number.isFinite(item))
    )
  ) {
    throw invalid(
      'extra_params',
      'public_parameters_required',
      'Extra parameters must be public scalar values; configure credentials separately.'
    )
  }
  if (query === limit || Object.hasOwn(extra, query) || (limit && Object.hasOwn(extra, limit))) {
    throw invalid('extra_params', 'parameter_collision')
  }
  return { method: 'GET', query_param: query, limit_param: limit, extra_params: { ...extra } }
}

function genericResponse(value) {
  const response = value ?? {}
  if (!record(response) || (response.fields !== undefined && !record(response.fields))) {
    throw invalid('response', 'response_invalid')
  }
  const fields = { title: 'title', url: 'url', snippet: 'snippet', ...response.fields }
  for (const [name, value] of Object.entries(fields)) {
    if (!['title', 'url', 'snippet', 'content', 'published_at'].includes(name)) {
      throw invalid('fields', 'field_invalid')
    }
    jsonPath(value, 'fields')
  }
  return { items_path: jsonPath(response.items_path ?? 'results', 'items_path', true), fields }
}

async function credentials(auth, filename) {
  if (auth.value_file !== undefined && auth.value_env !== undefined) {
    throw invalid('auth', 'credential_reference_ambiguous')
  }
  let value
  if (auth.value_file !== undefined) {
    text(auth.value_file, 'auth', { maximum: 4096 })
    try {
      value = (
        await boundedFile(path.resolve(path.dirname(filename), auth.value_file), MAX_SECRET_BYTES)
      ).replace(/\r?\n$/, '')
    } catch (cause) {
      const error = new SearchError(
        'configuration_required',
        'The provider credential file is unavailable.',
        {
          field: 'api_key',
          reason: 'credential_file_unavailable',
        }
      )
      if (cause.code === 'ENOENT') error[MISSING_CREDENTIAL] = true
      throw error
    }
  } else if (auth.value_env !== undefined) {
    if (typeof auth.value_env !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(auth.value_env)) {
      throw invalid('auth', 'environment_name_invalid')
    }
    value = process.env[auth.value_env]
  }
  if (!value || !value.trim()) {
    throw new SearchError(
      'configuration_required',
      'Configure the provider credential in local search settings.',
      {
        field: 'api_key',
        reason: 'credential_missing',
      }
    )
  }
  if (value.length > MAX_SECRET_BYTES || /[\0\r\n]/.test(value))
    throw invalid('api_key', 'header_invalid')
  return value
}

async function providerHeaders(auth, filename) {
  if (!record(auth) || !['none', 'bearer', 'header'].includes(auth.mode)) {
    throw invalid('auth', 'auth_invalid')
  }
  const headers = new Headers({ Accept: 'application/json' })
  if (Object.hasOwn(auth, 'value') || Object.hasOwn(auth, 'api_key'))
    throw invalid('auth', 'credential_reference_required')
  if (auth.mode === 'none') {
    if (auth.value_file !== undefined || auth.value_env !== undefined)
      throw invalid('auth', 'auth_key_mismatch')
    return headers
  }
  const name = auth.mode === 'bearer' ? 'Authorization' : (auth.header ?? 'Authorization')
  if (
    typeof name !== 'string' ||
    !HEADER_NAME.test(name) ||
    FORBIDDEN_AUTH_HEADERS.has(name.toLowerCase())
  ) {
    throw invalid('auth_header', 'header_invalid')
  }
  const value = await credentials(auth, filename)
  try {
    headers.set(name, auth.mode === 'bearer' ? `Bearer ${value.trim()}` : value)
  } catch {
    throw invalid('api_key', 'header_invalid')
  }
  return headers
}

async function resolveSnapshot(config, providerId) {
  if (typeof providerId !== 'string' || !Object.hasOwn(config.providers, providerId)) {
    throw new SearchError(
      'invalid_provider',
      'Check get_search_configuration for a configured providers[].id or set up the selected profile in plugin settings.',
      { field: 'provider', reason: 'provider_missing' }
    )
  }
  const provider = config.providers[providerId]
  if (!record(provider) || !ADAPTERS.has(provider.adapter))
    throw invalid('adapter', 'adapter_invalid')
  if (provider.allow_http !== undefined && typeof provider.allow_http !== 'boolean')
    throw invalid('allow_http', 'boolean_required')
  const url = providerUrl(provider.base_url, provider.allow_http === true)
  const request =
    provider.adapter === 'searxng'
      ? { method: 'GET', query_param: 'q', limit_param: null, extra_params: { format: 'json' } }
      : genericRequest(provider.request)
  const response =
    provider.adapter === 'searxng'
      ? {
          items_path: 'results',
          fields: { title: 'title', url: 'url', snippet: 'content', published_at: 'publishedDate' },
        }
      : genericResponse(provider.response)
  const timeoutSeconds = timeout(provider.timeout_seconds)
  const maxResults = integer(provider.max_results, 'max_results', 10, 100)
  const headers = await providerHeaders(
    provider.auth ?? { mode: 'none' },
    config[CONFIG_FILE] ?? configPath()
  )
  return {
    id: providerId,
    adapter: provider.adapter,
    url,
    headers,
    timeoutSeconds,
    maxResults,
    request,
    response,
  }
}

export async function resolveProvider(config, providerId = config.default_provider) {
  try {
    return await resolveSnapshot(config, providerId)
  } catch (error) {
    if (!error[MISSING_CREDENTIAL] || !config[CONFIG_FILE]) throw error
    const current = await loadConfig({ configFile: config[CONFIG_FILE] })
    if (!Object.hasOwn(current.providers, providerId)) throw error
    const previousAuth = config.providers[providerId]?.auth
    const currentAuth = current.providers[providerId]?.auth
    if (
      !['mode', 'value_file', 'value_env'].some(key => previousAuth?.[key] !== currentAuth?.[key])
    ) {
      throw error
    }
    // Refresh only a rotated local binding, before any HTTP request is made.
    return resolveSnapshot(current, providerId)
  }
}

export async function configStatus(options = {}) {
  let config
  try {
    config = await loadConfig(options)
  } catch (error) {
    return {
      default_provider: null,
      providers: [],
      error: searchErrorDetails(error),
    }
  }
  const providers = await Promise.all(
    Object.entries(config.providers).map(async ([id, provider]) => {
      const result = {
        id,
        name: typeof provider?.name === 'string' ? provider.name : id,
        adapter: ADAPTERS.has(provider?.adapter) ? provider.adapter : null,
        configured: false,
      }
      try {
        const resolved = await resolveProvider(config, id)
        result.configured = true
        result.max_results = resolved.maxResults
      } catch (error) {
        result.error = searchErrorDetails(error)
      }
      return result
    })
  )
  return { default_provider: config.default_provider, providers }
}
