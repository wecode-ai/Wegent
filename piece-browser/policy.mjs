// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

// Only trusted deployment code selects a reader. No request, browser page or
// piece can supply a module, locator or target URL to the browser service.
export async function loadProfile({ PIECE_BROWSER_PROFILE: file }) {
  if (file !== undefined && !isAbsolute(file)) throw new Error('Expected an absolute profile path')
  const source = file ? pathToFileURL(file) : new URL('./profiles/approvals.mjs', import.meta.url)
  const { default: profile } = await import(source.href)
  if (
    !profile ||
    typeof profile.name !== 'string' ||
    !profile.name ||
    !/^\/[a-zA-Z0-9/_-]+$/.test(profile.path) ||
    typeof profile.route !== 'string' ||
    !profile.verification ||
    ['parse', 'query', 'view', 'beforeSubmit', 'updated'].some(
      key => typeof profile[key] !== 'function'
    )
  )
    throw new Error('Invalid browser profile')
  return profile
}

function requireSetting(env, name) {
  const value = env[name]?.trim()
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('Missing or invalid ' + name)
  return value
}

function origin(value, allowHttp = false) {
  const url = new URL(value)
  if (
    url.origin !== value ||
    !(url.protocol === 'https:' || (allowHttp && url.protocol === 'http:'))
  )
    throw new Error('Expected an exact origin')
  return url.origin
}

export function settings(env, profile) {
  const required = name => requireSetting(env, 'PIECE_BROWSER_' + name)
  const site = required('ORIGIN')
  const base = origin(site, site === env.PIECE_BROWSER_TRUSTED_HTTP_ORIGIN)
  const entry = new URL(profile.route, base)
  const login = new Set(
    required('LOGIN_ORIGINS')
      .split(',')
      .map(value => origin(value.trim()))
  )
  const assets = new Set(
    (env.PIECE_BROWSER_ASSET_ORIGINS ?? '')
      .split(',')
      .filter(Boolean)
      .map(value => origin(value.trim()))
  )
  if (entry.origin !== base || login.has(base)) throw new Error('Invalid browser configuration')
  return {
    entry,
    login,
    assets,
    owner: required('OWNER_LABEL'),
    socketPath: required('SOCKET'),
  }
}

export function brokerSettings(env) {
  const required = name => requireSetting(env, 'PIECE_BROWSER_' + name)
  const host = env.PIECE_BROWSER_BIND ?? '127.0.0.1'
  const port = Number(env.PIECE_BROWSER_PORT ?? '8443')
  if (!isIP(host) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Invalid broker listener')
  return {
    host,
    port,
    certFile: required('TLS_CERT'),
    keyFile: required('TLS_KEY'),
    socketPath: required('SOCKET'),
  }
}

// Access to a login origin belongs exclusively to the private display. Never
// expose the identity provider to the query browser, even on a redirect.
export function destination(config, request, interactive) {
  const url = URL.parse(request.url)
  if (!url || url.username || url.password || !['http:', 'https:'].includes(url.protocol))
    return 'deny'
  if (config.login.has(url.origin)) {
    if (interactive) return 'allow'
    return ['mainFrame', 'xhr'].includes(request.resourceType) ? 'expired' : 'deny'
  }
  if (request.resourceType === 'mainFrame') {
    if (url.origin !== config.entry.origin) return 'deny'
    if (interactive) return 'allow'
    return url.pathname === config.entry.pathname && !url.search && request.method === 'GET'
      ? 'allow'
      : 'deny'
  }
  if (request.resourceType === 'subFrame') return 'deny'
  if (
    url.origin === config.entry.origin &&
    (interactive || ['GET', 'HEAD', 'OPTIONS'].includes(request.method))
  )
    return 'allow'
  if (
    config.assets.has(url.origin) &&
    request.method === 'GET' &&
    ['script', 'stylesheet', 'image', 'font'].includes(request.resourceType)
  )
    return 'allow'
  return 'deny'
}
