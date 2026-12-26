// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type {
  AdminConnectorApp,
  AdminConnectorAppCreate,
  ConnectorAuthType,
  ConnectorHttpToolDefinition,
  ConnectorToolCallResponse,
  ConnectorToolLoadingMode,
  ConnectorTransport,
  ConnectorVisibility,
} from '@/apis/admin'

export interface ConnectorForm {
  slug: string
  name: string
  description: string
  iconUrl: string
  enabled: boolean
  visibility: ConnectorVisibility
  allowedRoles: string
  authType: ConnectorAuthType
  oauthScope: string
  transport: ConnectorTransport
  mcpUrl: string
  toolLoadingMode: ConnectorToolLoadingMode
  keywords: string
  providerHeaders: string
  clearProviderHeaders: boolean
  toolAllowlist: string
  httpTools: string
}

export const EMPTY_FORM: ConnectorForm = {
  slug: '',
  name: '',
  description: '',
  iconUrl: '',
  enabled: true,
  visibility: 'all',
  allowedRoles: '',
  authType: 'oauth2',
  oauthScope: '',
  transport: 'streamable-http',
  mcpUrl: '',
  toolLoadingMode: 'lazy',
  keywords: '',
  providerHeaders: '',
  clearProviderHeaders: false,
  toolAllowlist: '',
  httpTools: '',
}

export function lines(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map(item => item.trim())
    .filter(Boolean)
}

export const CONNECTOR_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]*$/

export function normalizeConnectorSlug(value: string): string {
  return value.trim().toLowerCase()
}

export function defaultConnectorKeywords(name: string, slug: string): string {
  const displayName = name.trim()
  const slugWords = normalizeConnectorSlug(slug).replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim()
  return [...new Set([displayName, slugWords].filter(Boolean))].join('\n')
}

function normalizeToolLoadingMode(value?: string): ConnectorToolLoadingMode {
  return value === 'lazy' || value === 'skill' ? 'lazy' : 'static'
}

function toolResultText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const text = content
    .map(item => {
      if (!item || typeof item !== 'object') return null
      const value = (item as { text?: unknown }).text
      return typeof value === 'string' ? value : null
    })
    .filter(Boolean)
    .join('\n')
  return text || undefined
}

export function toolTestResult(response: ConnectorToolCallResponse) {
  const description = toolResultText(response.content)
  if (response.is_error || !description) return { description, failed: response.is_error }
  // Some MCP servers report failures in a JSON payload without setting isError.
  try {
    const payload = JSON.parse(description) as { status?: unknown }
    return { description, failed: payload?.status === 'error' }
  } catch {
    return { description, failed: false }
  }
}

export function formFromApp(app: AdminConnectorApp): ConnectorForm {
  return {
    slug: app.slug,
    name: app.name,
    description: app.description,
    iconUrl: app.icon_url ?? '',
    enabled: app.enabled,
    visibility: app.visibility,
    allowedRoles: app.allowed_roles.join('\n'),
    authType: app.auth_type,
    oauthScope: app.oauth_scope ?? '',
    transport: app.transport,
    mcpUrl: app.mcp_url,
    toolLoadingMode: normalizeToolLoadingMode(app.tool_loading_mode),
    keywords: (app.keywords ?? []).join('\n'),
    providerHeaders: '',
    clearProviderHeaders: false,
    toolAllowlist: app.tool_allowlist.join('\n'),
    httpTools: app.http_tools.length ? JSON.stringify(app.http_tools, null, 2) : '',
  }
}

export function parseHeaders(value: string): Record<string, string> | undefined {
  if (!value.trim()) return undefined
  const parsed: unknown = JSON.parse(value)
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error('provider_headers_invalid')
  }
  if (Object.values(parsed).some(item => typeof item !== 'string')) {
    throw new Error('provider_headers_invalid')
  }
  return parsed as Record<string, string>
}

export function parseHttpTools(value: string): ConnectorHttpToolDefinition[] {
  if (!value.trim()) return []
  const parsed: unknown = JSON.parse(value)
  if (!Array.isArray(parsed) || parsed.some(item => !item || typeof item !== 'object')) {
    throw new Error('http_tools_invalid')
  }
  return parsed as ConnectorHttpToolDefinition[]
}

export function payloadFromForm(form: ConnectorForm): AdminConnectorAppCreate {
  return {
    slug: normalizeConnectorSlug(form.slug),
    name: form.name.trim(),
    description: form.description.trim(),
    icon_url: form.iconUrl.trim() || null,
    enabled: form.enabled,
    visibility: form.visibility,
    allowed_roles: lines(form.allowedRoles),
    auth_type: form.authType,
    oauth_scope: form.authType === 'oauth2' ? form.oauthScope.trim() || null : null,
    transport: form.transport,
    mcp_url: form.mcpUrl.trim(),
    tool_loading_mode: normalizeToolLoadingMode(form.toolLoadingMode),
    keywords: lines(form.keywords),
    provider_headers: parseHeaders(form.providerHeaders) ?? {},
    tool_allowlist: lines(form.toolAllowlist),
    http_tools: parseHttpTools(form.httpTools),
  }
}
