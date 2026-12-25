// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

export type HttpService = {
  type?: 'http' | 'streamable-http'
  url: string
  headers?: Record<string, string>
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function editableHttp(value: unknown): value is HttpService {
  return (
    record(value) &&
    typeof value.url === 'string' &&
    !value.url.includes('${{') &&
    (value.type === undefined || value.type === 'http' || value.type === 'streamable-http') &&
    Object.keys(value).every(key => ['type', 'url', 'headers'].includes(key)) &&
    (value.headers === undefined ||
      (record(value.headers) &&
        Object.values(value.headers).every(header => typeof header === 'string')))
  )
}

export function sensitiveHeader(name: string) {
  return /authorization|cookie|api[-_]?key|token|secret|password|credential|signature|session|(?:^|[-_])(?:auth|key)(?:$|[-_])/i.test(
    name
  )
}

export function headerAuth(headers: [string, unknown][]) {
  for (const [key, value] of headers) {
    if (typeof value === 'string' && value.includes('${{task_token}}')) return 'task'
    if (sensitiveHeader(key) && typeof value === 'string' && value.trim()) return 'credential'
  }
}

const gateway = '${{backend_api_url}}/mcp/connectors/sse'
const identity = 'Bearer ${{task_token}}'

const personalSlug = /^umcp-[a-f0-9]{32}$/
export function managedServer(slug: string) {
  return {
    type: 'streamable-http',
    url: gateway,
    headers: {
      Authorization: identity,
      'X-Connector-App': slug,
      ...(personalSlug.test(slug) ? { 'X-Connector-Loading': 'lazy' } : {}),
    },
    timeout: 180,
  }
}

export function managedSlug(value: unknown) {
  if (
    !record(value) ||
    value.url !== gateway ||
    value.type !== 'streamable-http' ||
    value.timeout !== 180 ||
    Object.keys(value).length !== 4 ||
    !record(value.headers) ||
    value.headers.Authorization !== identity
  )
    return
  const slug = value.headers['X-Connector-App']
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(slug)) return
  if (personalSlug.test(slug))
    return Object.keys(value.headers).length === 3 &&
      value.headers['X-Connector-Loading'] === 'lazy'
      ? slug
      : undefined
  if (Object.keys(value.headers).length === 2) return slug
}

export function serviceAuth(config: unknown) {
  if (managedSlug(config)) return 'oauth'
  if (!record(config)) return 'unknown'
  if (Object.keys(config).length === 0) return 'hidden'
  const headers = config.headers ?? config.http_headers ?? config.httpHeaders
  const auth = record(headers) ? headerAuth(Object.entries(headers)) : undefined
  if (auth) return auth
  if (config.oauth || config.oauth_client_id || config.oauthClientId) return 'oauth'
  if (config.bearer_token_env_var || config.env_http_headers) return 'environment'
  return config.url ? 'unknown' : 'custom'
}

export function validHeaders(entries: [string, string][]) {
  const names = new Set<string>()
  for (const [key, value] of entries) {
    const name = key.toLowerCase()
    if (!/^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/.test(key) || names.has(name) || /[\r\n\0]/.test(value))
      return false
    names.add(name)
  }
  return true
}

export function resourceUrl(value: string) {
  if (!URL.canParse(value)) return null
  const url = new URL(value)
  return url.protocol === 'https:' && !url.username && !url.password && !/[?#]/.test(url.href)
    ? url
    : null
}

// RFC 9728. Never probe the tool endpoint or forward the agent's headers.
export async function declaresOAuth(resource: URL, signal: AbortSignal) {
  const root = resource.origin + '/.well-known/oauth-protected-resource'
  const locations = resource.pathname === '/' ? [root] : [root + resource.pathname, root]
  for (const location of locations) {
    if (signal.aborted) return false
    try {
      const response = await fetch(location, {
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal,
        headers: { Accept: 'application/json' },
      })
      if (!response.ok) {
        await response.body?.cancel()
        continue
      }
      if (!response.body) continue
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let text = ''
      let size = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.length
        if (size > 65536) {
          await reader.cancel()
          break
        }
        text += decoder.decode(value, { stream: true })
      }
      if (size > 65536) continue
      const data: unknown = JSON.parse(text + decoder.decode())
      if (
        record(data) &&
        typeof data.resource === 'string' &&
        resourceUrl(data.resource)?.href === resource.href &&
        Array.isArray(data.authorization_servers) &&
        data.authorization_servers.some(
          (issuer: unknown) => typeof issuer === 'string' && resourceUrl(issuer)
        )
      )
        return true
    } catch {
      // Cross-origin restrictions and absent metadata cannot establish anonymous access.
    }
  }
  return false
}
