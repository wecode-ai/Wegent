import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { templateReference } from './template-reference.mjs'

export const configPath = () =>
  path.resolve(
    process.env.WEWORK_IMAGE_CONFIG ||
      path.join(homedir(), '.config', 'wework-image-generation', 'config.json')
  )

export const exampleConfig = JSON.parse(
  await readFile(new URL('../config/defaults.json', import.meta.url), 'utf8')
)

export const imageAdapters = new Set([
  'json',
  ...Object.values(exampleConfig.providers).map(provider => provider.adapter),
])

export class ImageError extends Error {
  constructor(code, message, { field, reason } = {}) {
    super(message)
    this.code = code
    this.field = field
    this.reason = reason
  }
}

export function imageErrorDetails(error, fallback) {
  if (error instanceof ImageError) {
    const { code, message, field, reason } = error
    return { code, message, field, reason }
  }
  return fallback ?? {
    code: 'configuration_error',
    message: 'Check local image plugin settings. Never send credentials in chat.',
  }
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringMap(value, field) {
  if (value === undefined) return {}
  if (!record(value) || Object.values(value).some(item => typeof item !== 'string')) {
    throw new ImageError('invalid_config', 'Provider headers and header_env must be string maps.', {
      field,
      reason: 'object_required',
    })
  }
  return value
}

const TASK_USER_ENV = 'WEGENT_SKILL_USER_NAME'
const LEGACY_TASK_USER_REFERENCE = /^\$\{(?:task_data\.)?user\.(?:name|user_name)\}$/

function normalizeProviderHeaders(provider) {
  if (!record(provider?.headers)) return
  provider.headers = Object.fromEntries(
    Object.entries(provider.headers).map(([name, value]) => [
      name,
      typeof value === 'string' && LEGACY_TASK_USER_REFERENCE.test(value) ? '{{user.name}}' : value,
    ])
  )
}

function requiresTaskIdentity(provider) {
  const bindings = record(provider?.header_env) ? provider.header_env : {}
  const headers = record(provider?.headers) ? provider.headers : {}
  const boundNames = new Set(Object.keys(bindings).map(name => name.toLowerCase()))
  return (
    Object.values(bindings).includes(TASK_USER_ENV) ||
    Object.entries(headers).some(
      ([name, value]) =>
        !boundNames.has(name.toLowerCase()) &&
        typeof value === 'string' &&
        templateReference(value) === 'user.name'
    )
  )
}

function taskUsername(deferTaskIdentity) {
  const username = process.env[TASK_USER_ENV]?.trim()
  if (username || deferTaskIdentity) return username
  throw new ImageError(
    'identity_required',
    'This image service requires the current Wework task identity. Run the plugin task command while signed in; do not supply a username in chat.',
    { field: 'headers', reason: 'identity_required' }
  )
}

function providerHeaders(provider, deferTaskIdentity) {
  const headers = new Headers()
  const configured = stringMap(provider.headers, 'headers')
  const bindings = stringMap(provider.header_env, 'header_env')
  const boundNames = new Set(Object.keys(bindings).map(name => name.toLowerCase()))
  const setHeader = (name, value, field = 'headers') => {
    try {
      headers.set(name, value)
    } catch {
      throw new ImageError('invalid_config', 'Provider contains an invalid HTTP header.', {
        field,
        reason: 'header_invalid',
      })
    }
  }
  for (const [name, value] of Object.entries(configured)) {
    if (boundNames.has(name.toLowerCase())) continue
    const reference = templateReference(value)
    if (
      (reference !== undefined && reference !== 'user.name') ||
      (reference === undefined &&
        (value.includes('{{') || value.includes('}}') || /\$\{[^}]+\}/.test(value)))
    )
      throw new ImageError(
        'invalid_config',
        'Header templates require the whole value {{user.name}}; use header_env for other environment bindings.',
        { field: 'headers', reason: 'template_invalid' }
      )
    setHeader(name, reference === 'user.name' ? (taskUsername(deferTaskIdentity) ?? '') : value)
  }
  for (const [name, variable] of Object.entries(bindings)) {
    const value =
      variable === TASK_USER_ENV ? taskUsername(deferTaskIdentity) : process.env[variable]
    if (!value && !(deferTaskIdentity && variable === TASK_USER_ENV))
      throw new ImageError(
        'configuration_required',
        'A configured provider header environment variable is missing.',
        { field: 'header_env', reason: 'environment_missing' }
      )
    setHeader(name, value ?? '', 'header_env')
  }
  return headers
}

function validateAdapter(provider) {
  if (
    provider.paths !== undefined &&
    (!record(provider.paths) ||
      Object.values(provider.paths).some(value => typeof value !== 'string' || !value.trim()))
  ) {
    throw new ImageError('invalid_config', 'Provider paths must be a map of non-empty API paths.')
  }
  if (
    provider.edit_encoding !== undefined &&
    !['multipart', 'json'].includes(provider.edit_encoding)
  ) {
    throw new ImageError('invalid_config', 'Provider edit_encoding must be multipart or json.')
  }
  if (provider.adapter !== 'json') return
  const mapping = provider.mapping
  if (
    !record(mapping) ||
    !['generate', 'edit'].some(operation => Object.hasOwn(mapping, operation))
  ) {
    throw new ImageError('invalid_config', 'JSON adapter requires at least one request mapping.', {
      field: 'mapping',
      reason: 'mapping_invalid',
    })
  }
  for (const operation of ['generate', 'edit']) {
    if (!Object.hasOwn(mapping, operation)) continue
    const request = mapping[operation]
    if (
      !record(request) ||
      typeof request.path !== 'string' ||
      !request.path.trim() ||
      !(
        record(request.body) ||
        (typeof request.body === 'string' && /^\{\{[^{}\s]+\}\}$/.test(request.body))
      )
    ) {
      throw new ImageError(
        'invalid_config',
        'Each JSON request mapping requires a path and object body or whole-value reference.',
        { field: 'mapping', reason: 'mapping_invalid' }
      )
    }
  }
  if (
    mapping.response !== undefined &&
    (!record(mapping.response) ||
      ['items', 'b64', 'url', 'revised_prompt'].some(
        key =>
          mapping.response[key] !== undefined &&
          (typeof mapping.response[key] !== 'string' ||
            (mapping.response[key] !== '' && mapping.response[key].split('.').some(part => !part)))
      ))
  ) {
    throw new ImageError('invalid_config', 'JSON response mapping fields must be dot paths.', {
      field: 'mapping',
      reason: 'mapping_invalid',
    })
  }
}

export function serviceUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new ImageError('invalid_config', 'Invalid service URL.', {
      field: 'base_url',
      reason: 'url_invalid',
    })
  }
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new ImageError(
      'invalid_config',
      'Use HTTPS without URL credentials, query or fragment (loopback HTTP is allowed).',
      { field: 'base_url', reason: 'url_scheme' }
    )
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ImageError(
      'invalid_config',
      'Use a service base URL without credentials, query or fragment.',
      { field: 'base_url', reason: 'url_components' }
    )
  }
  return url
}

export async function loadConfig({ requireExplicitFile = false } = {}) {
  let config = structuredClone(exampleConfig)
  try {
    config = JSON.parse(await readFile(configPath(), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT' && requireExplicitFile && process.env.WEWORK_IMAGE_CONFIG) {
      throw new ImageError(
        'configuration_required',
        'The explicitly configured image settings file is missing. Create it in local image settings before generating images.'
      )
    }
    if (error.code !== 'ENOENT')
      throw new ImageError(
        'invalid_config',
        'Cannot read image configuration; check the local configuration file.'
      )
  }
  if (
    !record(config) ||
    config.version !== 1 ||
    !record(config.providers) ||
    typeof config.default_provider !== 'string' ||
    !Object.hasOwn(config.providers, config.default_provider)
  ) {
    throw new ImageError(
      'invalid_config',
      'Configuration requires version 1, providers and a valid default_provider.'
    )
  }
  for (const provider of Object.values(config.providers)) normalizeProviderHeaders(provider)
  return config
}

export async function resolveProvider(
  config,
  id = config.default_provider,
  { deferTaskIdentity = false } = {}
) {
  if (typeof id !== 'string' || !Object.hasOwn(config.providers, id))
    throw new ImageError(
      'invalid_provider',
      'Unknown image provider; inspect image_generation_config.'
    )
  const provider = config.providers[id]
  if (
    !record(provider) ||
    !imageAdapters.has(provider.adapter) ||
    typeof provider.model !== 'string' ||
    !provider.model.trim()
  ) {
    throw new ImageError('invalid_config', 'Provider requires an adapter and model.')
  }
  if (
    typeof provider.base_url !== 'string' ||
    (provider.defaults !== undefined && !record(provider.defaults))
  ) {
    throw new ImageError(
      'invalid_config',
      'Provider requires a base_url string and object defaults.'
    )
  }
  for (const key of ['api_key_env', 'api_key_file']) {
    if (
      provider[key] !== undefined &&
      (typeof provider[key] !== 'string' || !provider[key].trim())
    ) {
      throw new ImageError(
        'invalid_config',
        'Provider credential references must be non-empty strings.'
      )
    }
  }
  if (provider.auth !== undefined && !['none', 'bearer'].includes(provider.auth)) {
    throw new ImageError('invalid_config', 'Provider auth must be bearer or none.')
  }
  serviceUrl(provider.base_url)
  validateAdapter(provider)
  normalizeProviderHeaders(provider)
  const headers = providerHeaders(provider, deferTaskIdentity)
  if (provider.auth !== 'none') {
    let key = provider.api_key_env ? process.env[provider.api_key_env] : undefined
    if (provider.api_key_file) {
      const filename = path.isAbsolute(provider.api_key_file)
        ? provider.api_key_file
        : path.resolve(path.dirname(configPath()), provider.api_key_file)
      try {
        key = (await readFile(filename, 'utf8')).trim()
      } catch {
        throw new ImageError(
          'configuration_required',
          'Cannot read the provider API key file. Configure credentials locally.',
          { field: 'api_key', reason: 'credential_file_unavailable' }
        )
      }
    }
    if (!key)
      throw new ImageError(
        'configuration_required',
        'Configure this provider API key locally in image settings; never send it in chat.',
        { field: 'api_key', reason: 'api_key_missing' }
      )
    try {
      headers.set('Authorization', `Bearer ${key}`)
    } catch {
      throw new ImageError(
        'invalid_config',
        'Provider credential cannot be used in an HTTP header.',
        { field: 'api_key', reason: 'header_invalid' }
      )
    }
  }
  const timeout = provider.timeout_seconds ?? 180
  if (
    typeof timeout !== 'number' ||
    !Number.isFinite(timeout) ||
    timeout <= 0 ||
    timeout * 1000 > 2_147_483_647
  )
    throw new ImageError('invalid_config', 'timeout_seconds must be positive and fit a Node timer.')
  return {
    ...provider,
    id,
    headers: Object.fromEntries(headers),
    timeout_seconds: provider.adapter === 'minimax-h3' ? Math.max(600, timeout) : timeout,
  }
}

export async function configStatus({ deferTaskIdentity = false, ...options } = {}) {
  const config = await loadConfig(options)
  const providers = []
  for (const id of Object.keys(config.providers)) {
    const provider = config.providers[id]
    const result = {
      id,
      adapter: imageAdapters.has(provider?.adapter) ? provider.adapter : null,
      model: typeof provider?.model === 'string' ? provider.model : null,
      configured: false,
      requires_task_identity: requiresTaskIdentity(provider),
    }
    try {
      await resolveProvider(config, id, { deferTaskIdentity })
      result.configured = true
    } catch (error) {
      result.error = imageErrorDetails(error)
    }
    providers.push(result)
  }
  return { config_path: configPath(), default_provider: config.default_provider, providers }
}
