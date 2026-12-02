import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

export const configPath = () =>
  path.resolve(
    process.env.WEWORK_IMAGE_CONFIG ||
      path.join(homedir(), '.config', 'wework-image-generation', 'config.json')
  )

export const exampleConfig = JSON.parse(
  await readFile(new URL('../config/defaults.json', import.meta.url), 'utf8')
)

export class ImageError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringMap(value) {
  if (value === undefined) return {}
  if (!record(value) || Object.values(value).some(item => typeof item !== 'string')) {
    throw new ImageError('invalid_config', 'Provider headers and header_env must be string maps.')
  }
  return value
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
    throw new ImageError('invalid_config', 'JSON adapter requires at least one request mapping.')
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
        'Each JSON request mapping requires a path and object body or whole-value reference.'
      )
    }
  }
  if (
    mapping.response !== undefined &&
    (!record(mapping.response) ||
      ['items', 'b64', 'url'].some(
        key =>
          mapping.response[key] !== undefined &&
          (typeof mapping.response[key] !== 'string' ||
            (mapping.response[key] !== '' && mapping.response[key].split('.').some(part => !part)))
      ))
  ) {
    throw new ImageError('invalid_config', 'JSON response mapping fields must be dot paths.')
  }
}

export function serviceUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new ImageError('invalid_config', 'Invalid service URL.')
  }
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new ImageError(
      'invalid_config',
      'Use HTTPS without URL credentials, query or fragment (loopback HTTP is allowed).'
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
  return config
}

export async function resolveProvider(config, id = config.default_provider) {
  if (typeof id !== 'string' || !Object.hasOwn(config.providers, id))
    throw new ImageError(
      'invalid_provider',
      'Unknown image provider; inspect image_generation_config.'
    )
  const provider = config.providers[id]
  if (
    !record(provider) ||
    !['openai-images', 'seedream', 'json'].includes(provider.adapter) ||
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
  const configuredHeaders = stringMap(provider.headers)
  const environmentHeaders = stringMap(provider.header_env)
  let headers
  try {
    headers = new Headers(configuredHeaders)
  } catch {
    throw new ImageError('invalid_config', 'Provider contains an invalid HTTP header.')
  }
  for (const [name, variable] of Object.entries(environmentHeaders)) {
    if (!variable || !process.env[variable])
      throw new ImageError(
        'configuration_required',
        'A configured provider header environment variable is missing.'
      )
    try {
      headers.set(name, process.env[variable])
    } catch {
      throw new ImageError('invalid_config', 'Provider contains an invalid HTTP header.')
    }
  }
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
          'Cannot read the provider API key file. Configure credentials locally.'
        )
      }
    }
    if (!key)
      throw new ImageError(
        'configuration_required',
        'Configure this provider API key locally in image settings; never send it in chat.'
      )
    try {
      headers.set('Authorization', `Bearer ${key}`)
    } catch {
      throw new ImageError(
        'invalid_config',
        'Provider credential cannot be used in an HTTP header.'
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
  return { ...provider, id, headers: Object.fromEntries(headers), timeout_seconds: timeout }
}

export async function configStatus(options) {
  const config = await loadConfig(options)
  const providers = []
  for (const id of Object.keys(config.providers)) {
    const provider = config.providers[id]
    let configured = false
    try {
      await resolveProvider(config, id)
      configured = true
    } catch {
      /* Report readiness without exposing credentials. */
    }
    providers.push({ id, adapter: provider?.adapter, model: provider?.model, configured })
  }
  return { config_path: configPath(), default_provider: config.default_provider, providers }
}
