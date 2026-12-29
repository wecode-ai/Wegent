import {
  connectorNames,
  readOnlyConnectorTools,
  connectorValue,
  type RuntimeConnectorTool,
} from '@wegent/collaboration/project-integrations/connector'
import { beginOperation } from '@/telemetry/operationBus'
import { pluginTelemetryIdentityFromParts } from '@/telemetry/pluginIdentity'
import { observeOperation } from '@/telemetry/observeOperation'
import { ApiError, createHttpClient } from '@/api/http'
import { isElectronRuntime } from '@/lib/runtime-environment'

export interface WegentConnectorToken {
  access_token: string
  token_type: 'bearer'
  expires_in: number
}

export interface WegentConnectorConnection {
  status: 'disconnected' | 'pending' | 'connected' | 'expired' | 'error'
  external_account_name: string | null
  granted_scopes: string[]
  expires_at: string | null
}

export interface WegentConnectorApp {
  credential_fields?: { key: string; label: string; secret: boolean }[]
  credential_revision?: string
  oauth_resource_sha256?: string
  id: number
  slug: string
  name: string
  description: string
  icon_url: string | null
  auth_type: 'none' | 'bearer' | 'oauth2'
  tool_loading_mode: 'static' | 'lazy'
  connection: WegentConnectorConnection
}

export function hasPersonalCredentials(app: WegentConnectorApp): app is WegentConnectorApp & {
  credential_revision: string
  credential_fields: NonNullable<WegentConnectorApp['credential_fields']>
} {
  return (
    app.auth_type === 'bearer' && Boolean(app.credential_fields?.length && app.credential_revision)
  )
}

export interface WegentInstalledConnectorTool {
  name: string
  title: string | null
  description: string
  raw_tool_name: string | null
}

export interface WegentInstalledConnectorApp {
  id: string
  slug: string
  name?: string
  description?: string
  icon_url?: string | null
  runtime_name: string | null
  enabled: boolean
  callable: boolean
  tool_loading_mode?: 'static' | 'lazy'
  connection: WegentConnectorConnection
  tool_summaries?: WegentInstalledConnectorTool[]
}

export interface WegentInstalledConnectorResponse {
  apps: WegentInstalledConnectorApp[]
}

export interface ConnectorOAuthSession {
  session_id: string
  poll_token: string
  authorize_url: string
  expires_at: number
  poll_interval_seconds: number
}

export interface ConnectorOAuthPollResult {
  status: 'pending' | 'success' | 'declined' | 'failed'
  connection?: WegentConnectorConnection | null
  error?: string | null
}

export type ConnectorAuthorizationErrorCode =
  | 'declined'
  | 'failed'
  | 'timeout'
  | 'connection_missing'
  | 'invalid_url'

export class ConnectorAuthorizationError extends Error {
  readonly code: ConnectorAuthorizationErrorCode

  constructor(code: ConnectorAuthorizationErrorCode, message?: string) {
    super(message || code)
    this.code = code
    this.name = 'ConnectorAuthorizationError'
  }
}

const CONNECTOR_AUTHORIZATION_ERROR_KEYS: Record<ConnectorAuthorizationErrorCode, string> = {
  declined: 'workbench.plugins_connector_auth_declined',
  failed: 'workbench.plugins_connector_auth_failed',
  timeout: 'workbench.plugins_connector_auth_timeout',
  connection_missing: 'workbench.plugins_connector_auth_connection_missing',
  invalid_url: 'workbench.plugins_connector_auth_invalid_url',
}

/** Localize an authorization failure without embedding a provider name. */
export function connectorAuthorizationErrorMessage(
  cause: unknown,
  name: string,
  t: (key: string, values?: Record<string, unknown>) => string
): string {
  if (!(cause instanceof ConnectorAuthorizationError)) {
    return cause instanceof Error ? cause.message : String(cause)
  }
  if (cause.code === 'failed' && cause.message !== 'failed') return cause.message
  return t(CONNECTOR_AUTHORIZATION_ERROR_KEYS[cause.code], { name })
}

export const CONNECTOR_AUTHORIZATION_CHANGED_EVENT = 'wegent:connector-authorization-changed'

// Announce only callable slugs, after the current executor has accepted a publication.
export const CONNECTOR_TOOLS_READY_EVENT = 'wegent:connector-tools-ready'

export interface ConnectorToolsReady {
  scope?: string
  has: (slug: string) => boolean
}

export interface ConnectorAuthorizationChange {
  slug?: string
  sync?: Promise<boolean>
}

export function notifyConnectorAuthorizationChanged(slug?: string) {
  // A read started before the mutation cannot acknowledge it.
  if (slug) scopedReads.delete(slug)
  else scopedReads.clear()
  const detail: ConnectorAuthorizationChange = { slug }
  window.dispatchEvent(new CustomEvent(CONNECTOR_AUTHORIZATION_CHANGED_EVENT, { detail }))
  return detail.sync
}

function client(apiBaseUrl: string, token: string, sensitive = false) {
  return createHttpClient({
    baseUrl: apiBaseUrl,
    getToken: () => token,
    sensitive,
    redirectOnUnauthorized: false,
  })
}

export function issueWegentConnectorToken(
  apiBaseUrl: string,
  token: string,
  signal?: AbortSignal
): Promise<WegentConnectorToken> {
  return client(apiBaseUrl, token).post<WegentConnectorToken>(
    '/connector-runtime/token',
    undefined,
    { signal }
  )
}

export function registerPersonalMcp(
  apiBaseUrl: string,
  token: string,
  url: string,
  signal: AbortSignal
) {
  return client(apiBaseUrl, token).post<WegentConnectorApp>(
    '/connector-apps/personal',
    { url },
    { signal }
  )
}

// Settings and the runtime bridge react to the same change. Share only an
// in-flight read of the same account and app. Caller-owned aborts stay private.
const scopedReads = new Map<
  string,
  {
    apiBaseUrl: string
    token: string
    request: Promise<WegentConnectorApp[]>
  }
>()

export function listWegentConnectorApps(
  apiBaseUrl: string,
  token: string,
  signal?: AbortSignal,
  slug?: string
): Promise<WegentConnectorApp[]> {
  const read = () =>
    client(apiBaseUrl, token).get<WegentConnectorApp[]>('/connector-apps', {
      signal,
      headers: slug ? { 'X-Connector-App': slug } : undefined,
    })
  if (!slug || signal) return read()
  const pending = scopedReads.get(slug)
  if (pending?.apiBaseUrl === apiBaseUrl && pending.token === token) return pending.request
  // Match the local publication queue budget without blocking unrelated reads.
  if (!pending && scopedReads.size >= 32) return read()
  const request = read().finally(() => {
    if (scopedReads.get(slug)?.request === request) scopedReads.delete(slug)
  })
  scopedReads.set(slug, { apiBaseUrl, token, request })
  return request
}

/** Discover only the selected application's tools. Never expose the runtime
 * credential to a workbench or probe other connected services. */
export async function listReadOnlyConnectorTools(
  apiBaseUrl: string,
  token: string,
  slug: string,
  signal: AbortSignal
) {
  signal.throwIfAborted()
  const { tools } = await readConnectorCatalog(apiBaseUrl, token, slug, signal)
  return tools
}

async function readConnectorCatalog(
  apiBaseUrl: string,
  token: string,
  slug: string,
  signal: AbortSignal
) {
  const runtime = await issueWegentConnectorToken(apiBaseUrl, token, signal)
  signal.throwIfAborted()
  const { tools } = await client(apiBaseUrl, runtime.access_token).get<{
    tools: RuntimeConnectorTool[]
  }>('/connector-runtime/tools', { headers: { 'X-Connector-App': slug }, signal })
  const allowed = readOnlyConnectorTools(slug, tools)
  return { tools: allowed, runtime }
}

/** Share discovery inside one synchronization only. The guest sees just tool results. */
export async function projectConnectorReader(
  apiBaseUrl: string,
  token: string,
  slug: string,
  signal: AbortSignal
) {
  signal.throwIfAborted()
  const { runtime, tools } = await readConnectorCatalog(apiBaseUrl, token, slug, signal)
  const names = connectorNames(tools)
  const transport = client(apiBaseUrl, runtime.access_token)
  return async (tool: string, args: Record<string, unknown>) => {
    signal.throwIfAborted()
    const name = names.get(tool)
    if (!name) throw new ApiError('Read-only connector tool is not authorized', 403)
    const result = await transport.post<Record<string, unknown>>(
      '/connector-runtime/call',
      { name, arguments: args },
      { headers: { 'X-Connector-App': slug }, signal }
    )
    return connectorValue(result)
  }
}

export function listWegentInstalledConnectorApps(
  apiBaseUrl: string,
  token: string,
  options: { loading: 'compact' | 'cached'; slug?: string }
): Promise<WegentInstalledConnectorResponse> {
  return client(apiBaseUrl, token).get<WegentInstalledConnectorResponse>('/apps/installed', {
    headers: {
      'X-Connector-Loading': options.loading,
      ...(options.slug ? { 'X-Connector-App': options.slug } : {}),
    },
  })
}

export function createConnectorOAuthSession(
  apiBaseUrl: string,
  token: string,
  slug: string
): Promise<ConnectorOAuthSession> {
  return client(apiBaseUrl, token).post<ConnectorOAuthSession>(
    `/connector-apps/${encodeURIComponent(slug)}/oauth/sessions`,
    isElectronRuntime() ? { source: 'wework_desktop' } : undefined
  )
}

export function pollConnectorOAuthSession(
  apiBaseUrl: string,
  token: string,
  session: ConnectorOAuthSession
): Promise<ConnectorOAuthPollResult> {
  return client(apiBaseUrl, token).get<ConnectorOAuthPollResult>(
    `/connector-apps/oauth/sessions/${encodeURIComponent(
      session.session_id
    )}/poll?poll_token=${encodeURIComponent(session.poll_token)}`,
    { redirectOnUnauthorized: false }
  )
}

export function saveWegentConnectorCredentials(
  apiBaseUrl: string,
  token: string,
  slug: string,
  revision: string,
  fields: Record<string, string>
) {
  return client(apiBaseUrl, token, true).requestJson<WegentConnectorConnection>(
    `/connector-apps/${encodeURIComponent(slug)}/credentials`,
    {
      method: 'PUT',
      body: JSON.stringify({ fields, revision }),
      cache: 'no-store',
      redirect: 'error',
    }
  )
}

export function disconnectWegentConnector(
  apiBaseUrl: string,
  token: string,
  slug: string
): Promise<null> {
  return observeOperation('plugin.disconnect', () =>
    client(apiBaseUrl, token).delete<null>(`/connector-apps/${encodeURIComponent(slug)}/connection`)
  )
}

export function refreshWegentConnector(
  apiBaseUrl: string,
  token: string,
  slug: string
): Promise<WegentConnectorConnection> {
  return client(apiBaseUrl, token).post<WegentConnectorConnection>(
    `/connector-apps/${encodeURIComponent(slug)}/connection/refresh`
  )
}

/**
 * Wait until the installed-app catalog exposes the connector's tools.
 *
 * The blocked turn resumes with whatever surface the catalog reports, so
 * resuming before discovery lands would run the continuation without the
 * connector. The wait is bounded: a catalog that never syncs must not trap the
 * user, and the runtime rediscovers on the next call anyway.
 */
export async function waitForConnectorToolCatalog(
  apiBaseUrl: string,
  token: string,
  slug: string,
  options: { timeoutMs?: number; intervalMs?: number; isCurrent?: () => boolean } = {}
): Promise<boolean> {
  const deadline = Date.now() + (options.timeoutMs ?? 20_000)
  const intervalMs = options.intervalMs ?? 500
  for (;;) {
    if (options.isCurrent?.() === false) return false
    try {
      const catalog = await listWegentInstalledConnectorApps(apiBaseUrl, token, {
        slug,
        loading: 'compact',
      })
      const app = catalog.apps.find(item => item.slug === slug)
      if (
        app?.callable &&
        (app.tool_loading_mode === 'lazy' || (app.tool_summaries?.length ?? 0) > 0)
      )
        return true
    } catch {
      // A transient catalog read is retried until the deadline.
    }
    if (Date.now() >= deadline) return false
    await delay(intervalMs)
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => window.setTimeout(resolve, ms))
}

/** Distinguishes a cancelled attempt from an authorization failure. */
function abortError(): Error {
  const error = new Error('Connector authorization was cancelled')
  error.name = 'AbortError'
  return error
}

export async function authorizeWegentConnector(
  apiBaseUrl: string,
  token: string,
  slug: string,
  openAuthorizationUrl: (url: string) => Promise<void>,
  options: {
    /**
     * Returning false stops waiting for this attempt, so a signed-out or
     * unmounted caller cannot act on a result for the old account.
     */
    onSync?: (sync: Promise<boolean> | undefined) => void
    isCurrent?: () => boolean
  } = {}
): Promise<WegentConnectorConnection> {
  const attempt = beginOperation('plugin.authorize', {
    properties: pluginTelemetryIdentityFromParts({
      marketplace: 'connector',
      pluginKey: slug,
    }),
  })
  const assertCurrent = () => {
    if (options.isCurrent && !options.isCurrent()) {
      attempt.cancel()
      throw abortError()
    }
  }
  try {
    assertCurrent()
    const session = await createConnectorOAuthSession(apiBaseUrl, token, slug)
    assertCurrent()
    await openAuthorizationUrl(session.authorize_url)
    assertCurrent()
    const intervalMs = Math.max(500, session.poll_interval_seconds * 1000)
    const expiresAtMs = session.expires_at * 1000
    while (Date.now() < expiresAtMs) {
      await delay(Math.min(intervalMs, expiresAtMs - Date.now()))
      assertCurrent()
      const result = await pollConnectorOAuthSession(apiBaseUrl, token, session).catch(error => {
        if (error instanceof ApiError && error.status === 404 && Date.now() >= expiresAtMs)
          return null
        throw error
      })
      assertCurrent()
      if (!result) break
      if (result.status === 'pending') continue
      if (result.status === 'declined') {
        attempt.cancel()
        throw new ConnectorAuthorizationError('declined')
      }
      if (result.status === 'failed') {
        attempt.fail('confirm')
        throw new ConnectorAuthorizationError('failed', result.error || undefined)
      }
      if (!result.connection) {
        attempt.fail('confirm')
        throw new ConnectorAuthorizationError('connection_missing')
      }
      if (result.connection.status === 'connected') attempt.succeed()
      else attempt.fail('confirm')
      const sync = notifyConnectorAuthorizationChanged(slug)
      options.onSync?.(sync)
      return result.connection
    }
    attempt.fail('confirm')
    throw new ConnectorAuthorizationError('timeout')
  } catch (error) {
    assertCurrent()
    attempt.fail('request')
    throw error
  }
}
