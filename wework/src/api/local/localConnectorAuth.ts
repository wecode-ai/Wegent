import { observeOperation } from '@/telemetry/observeOperation'
import { ensureLocalExecutorStarted, requestLocalExecutor } from '@/desktop/localExecutor'
import type { InstalledPluginComponents, PluginLocalAuthDefinition } from '@/types/api'
import {
  isOpenAiOfficialMarketplaceId,
  isWegentCloudMarketplaceId,
} from '@/features/plugins/marketplaceIdentity'
import { GITHUB_CLI_TARGET, isGithubCliTarget } from './githubCli'
import { notifyLocalConnectorAuthChanged } from './localConnectorAuthEvents'

export type LocalConnectorAuthStatus =
  | 'ok'
  | 'preparing'
  | 'waiting_browser'
  | 'verifying'
  | 'need_login'
  | 'need_scan'
  | 'waiting_scan'
  | 'scanned'
  | 'expired'
  | 'cancelled'
  | 'refresh_required'
  | 'refreshing'
  | 'recovering'
  | 'waiting_source'
  | 'error'

export type ManagedConnectorAuthState =
  | 'ready'
  | 'refresh_required'
  | 'refreshing'
  | 'recovering'
  | 'waiting_source'
  | 'needs_auth'
  | 'disabled'
  | 'unavailable'

export interface LocalConnectorAuthResult {
  status: LocalConnectorAuthStatus
  rawStatus?: string | null
  hint?: string | null
  sid?: string | null
  qrPath?: string | null
  qrImage?: {
    mimeType?: string
    dataUrl?: string
    path?: string
  } | null
  title?: string | null
  finalUrl?: string | null
  sessionId?: string | null
  accountRevoked?: boolean
  retryable?: boolean
  connected?: boolean
  errorCode?: string
  verificationUrl?: string | null
  userCode?: string | null
  localAvailable?: boolean | null
  localSyncPending?: boolean
  managedState?: ManagedConnectorAuthState | null
  probeOutcome?: 'confirmed' | 'retryable_failure' | 'reauth_required'
  actionScope?: 'local' | 'managed'
  reasonCode?: string
  accountId?: string | null
  connectionId?: string | null
  credentialExpiresAt?: number | null
}

export class LocalConnectorAuthLogoutError extends Error {
  readonly accountRevoked: boolean
  readonly errorCode?: string

  constructor(result: LocalConnectorAuthResult) {
    super('local_auth_logout_failed')
    this.name = 'LocalConnectorAuthLogoutError'
    this.accountRevoked = result.accountRevoked === true
    this.errorCode = result.errorCode
  }
}

export interface LocalConnectorAuthTarget {
  /** Instance binding for host-owned GitLab CLI device authorization. */
  instance?: string
  pluginKey: string
  connectorSlug: string
  marketplaceId?: string
  localAuth?: PluginLocalAuthDefinition | null
  pluginRoot?: string | null
  purpose?: 'local' | 'local_with_sync' | 'managed_recovery'
  preferLocalLogin?: boolean
  actionScope?: 'local' | 'managed'
  accountId?: string | null
  connectionId?: string | null
}

type StartTarget = LocalConnectorAuthTarget & {
  /** Try the existing CLI credential without starting an interactive login. */
  reuseLocalAuth?: boolean
}

export interface LocalConnectorAuthTransport {
  start(target: LocalConnectorAuthTarget): Promise<LocalConnectorAuthResult>
  poll(
    target: LocalConnectorAuthTarget,
    sessionId?: string | null
  ): Promise<LocalConnectorAuthResult>
  cancel(target: LocalConnectorAuthTarget, sessionId: string): Promise<unknown>
}

/** Resolve host-owned authentication without changing the cached plugin manifest. */
export function pluginLocalConnectorAuthTarget(
  pluginKey: string,
  marketplaceId: string,
  connector: NonNullable<InstalledPluginComponents['connectors']>[number],
  managedStore = false
): LocalConnectorAuthTarget | null {
  if (
    isOpenAiOfficialMarketplaceId(marketplaceId) &&
    pluginKey.toLowerCase() === 'github' &&
    connector.slug.toLowerCase() === 'github'
  ) {
    return GITHUB_CLI_TARGET
  }
  return isLocalConnector(connector)
    ? {
        pluginKey,
        connectorSlug: connector.slug,
        localAuth: connector.localAuth ?? null,
        ...(connector.accountAuth && managedStore
          ? { purpose: 'managed_recovery' as const, actionScope: 'managed' as const }
          : { purpose: 'local' as const, actionScope: 'local' as const }),
        ...(!managedStore && marketplaceId && !isWegentCloudMarketplaceId(marketplaceId)
          ? { marketplaceId }
          : {}),
      }
    : null
}

/** Targeted recovery needs its own authorization proof. */
export function canSyncLocalLogin(target: LocalConnectorAuthTarget): boolean {
  return target.purpose === 'managed_recovery' && !target.accountId && !target.connectionId
}

/** Device management may use an independent profile. Keep explicit account recovery targeted. */
export function deviceAuthTarget(target: LocalConnectorAuthTarget): LocalConnectorAuthTarget {
  if (!canSyncLocalLogin(target)) return target
  return {
    ...target,
    purpose: 'local_with_sync',
    ...(target.localAuth?.managedRecovery ? { preferLocalLogin: true } : {}),
  }
}

interface LocalConnectorAuthHealthOptions {
  chatRecovery?: boolean
  chatSyncWaitMs?: number
  sdkRejection?: string
  bypassCache?: boolean
  prepareRuntime?: boolean
}

export function isPythonRuntimeUnavailableError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'python_runtime_unavailable'
}

export function isLocalConnectorAuthBusy(error: unknown): boolean {
  const code = 'plugin_auth_busy_retry_later'
  if (error === code) return true
  if (!(error instanceof Error)) return false
  return (
    ('code' in error && error.code === code) ||
    (error instanceof LocalConnectorAuthLogoutError && error.errorCode === code) ||
    error.message === code
  )
}

/** Reuse recent success for management views; runtime authorization recovery bypasses it. */
const OK_HEALTH_TTL_MS = 120_000
const MAX_HEALTH_CACHE_ENTRIES = 256
const okHealthCache = new Map<string, { validUntil: number; result: LocalConnectorAuthResult }>()
const pendingHealth = new Map<string, Promise<LocalConnectorAuthResult>>()
let healthCacheRevision = 0

function healthCacheKey(target: LocalConnectorAuthTarget): string {
  return JSON.stringify([
    target.marketplaceId ?? null,
    target.pluginKey.trim().toLowerCase(),
    target.connectorSlug.trim().toLowerCase(),
    target.instance ?? null,
    target.pluginRoot ?? null,
    target.purpose ?? null,
    target.actionScope ?? null,
    target.accountId ?? null,
    target.connectionId ?? null,
    target.preferLocalLogin === true,
  ])
}

export function clearLocalConnectorAuthHealthCache(): void {
  healthCacheRevision += 1
  okHealthCache.clear()
  pendingHealth.clear()
  notifyLocalConnectorAuthChanged()
}

async function callLocalConnectorAuth(
  method: 'health' | 'start' | 'poll' | 'cancel' | 'logout',
  target: StartTarget,
  sessionId?: string | null,
  options: LocalConnectorAuthHealthOptions = {}
): Promise<LocalConnectorAuthResult> {
  await ensureLocalExecutorStarted()
  const result = await requestLocalExecutor<LocalConnectorAuthResult>(
    `runtime.local_connector_auth.${method}`,
    {
      pluginKey: target.pluginKey,
      connectorSlug: target.connectorSlug,
      ...(target.marketplaceId ? { marketplaceId: target.marketplaceId } : {}),
      pluginRoot: target.pluginRoot ?? undefined,
      sessionId: sessionId ?? undefined,
      ...(options.prepareRuntime ? { prepareRuntime: true } : {}),
      ...(options.chatRecovery ? { chatRecovery: true } : {}),
      ...(options.chatSyncWaitMs != null ? { chatSyncWaitMs: options.chatSyncWaitMs } : {}),
      ...(options.sdkRejection ? { sdkRejection: options.sdkRejection } : {}),
      ...(target.preferLocalLogin ? { preferLocalLogin: true } : {}),
      ...(target.instance ? { instance: target.instance } : {}),
      ...(target.purpose ? { purpose: target.purpose } : {}),
      ...(method === 'start' && target.purpose === 'local_with_sync' && target.reuseLocalAuth
        ? { reuseLocalAuth: true }
        : {}),
      ...(target.actionScope ? { actionScope: target.actionScope } : {}),
      ...(target.accountId ? { accountId: target.accountId } : {}),
      ...(target.connectionId ? { connectionId: target.connectionId } : {}),
    }
  )
  if (result?.status === 'ok' && ['start', 'poll', 'logout'].includes(method)) {
    clearLocalConnectorAuthHealthCache()
  }
  return result
}

export function localConnectorAuthHealth(
  target: LocalConnectorAuthTarget,
  healthOptions: LocalConnectorAuthHealthOptions = {}
): Promise<LocalConnectorAuthResult> {
  const key = healthCacheKey(target)
  const revision = healthCacheRevision
  const cached = okHealthCache.get(key)
  if (
    !isGithubCliTarget(target) &&
    !healthOptions.bypassCache &&
    !healthOptions.prepareRuntime &&
    cached != null &&
    Date.now() < cached.validUntil
  ) {
    return Promise.resolve(cached.result)
  }
  const requestKey = JSON.stringify([
    key,
    healthOptions.prepareRuntime === true,
    healthOptions.chatRecovery === true,
    healthOptions.chatSyncWaitMs ?? null,
    healthOptions.sdkRejection ?? null,
  ])
  const pending = pendingHealth.get(requestKey)
  if (pending) return pending
  const request = callLocalConnectorAuth('health', target, undefined, healthOptions).then(
    result => {
      if (revision !== healthCacheRevision) {
        return {
          status: 'error' as const,
          probeOutcome: 'retryable_failure' as const,
          reasonCode: 'plugin_auth_owner_changed',
        }
      }
      if (
        // A completed transfer may replace the CLI profile with a managed
        // logout target. Coalesce concurrent reads, but resolve it on reopen.
        !healthOptions.sdkRejection &&
        target.purpose !== 'local_with_sync' &&
        !result.localSyncPending &&
        localQrManageActionFromHealth(result) === 'logout' &&
        !isGithubCliTarget(target)
      ) {
        okHealthCache.delete(key)
        const now = Date.now()
        const expiry = result.credentialExpiresAt
        const validUntil =
          typeof expiry === 'number' && Number.isFinite(expiry)
            ? Math.min(now + OK_HEALTH_TTL_MS, expiry * 1000 - 30_000)
            : result.managedState && expiry === undefined
              ? now
              : now + OK_HEALTH_TTL_MS
        if (validUntil > now) okHealthCache.set(key, { validUntil, result })
        if (okHealthCache.size > MAX_HEALTH_CACHE_ENTRIES) {
          const oldest = okHealthCache.keys().next().value
          if (oldest !== undefined) okHealthCache.delete(oldest)
        }
      } else okHealthCache.delete(key)
      return result
    }
  )
  pendingHealth.set(requestKey, request)
  void request
    .finally(() => {
      if (pendingHealth.get(requestKey) === request) pendingHealth.delete(requestKey)
    })
    .catch(() => undefined)
  return request
}

export function localConnectorAuthStart(target: StartTarget) {
  return callLocalConnectorAuth('start', target)
}

export function localConnectorAuthPoll(
  target: LocalConnectorAuthTarget,
  sessionId?: string | null
) {
  return callLocalConnectorAuth('poll', target, sessionId)
}

export function localConnectorAuthCancel(target: LocalConnectorAuthTarget, sessionId: string) {
  return callLocalConnectorAuth('cancel', target, sessionId)
}

export function localConnectorAuthLogout(target: LocalConnectorAuthTarget) {
  healthCacheRevision += 1
  okHealthCache.delete(healthCacheKey(target))
  return observeOperation(
    'plugin.disconnect',
    async () => {
      const result = await callLocalConnectorAuth('logout', target)
      if (result?.status !== 'ok')
        throw new LocalConnectorAuthLogoutError(result ?? { status: 'error' })
      return result
    },
    result => result.status === 'ok'
  )
}

export function isLocalConnector(
  connector:
    | {
        authPolicy?: string
        localAuth?: PluginLocalAuthDefinition | null
      }
    | null
    | undefined
): boolean {
  return Boolean(connector?.localAuth?.kind || connector?.localAuth?.start?.length)
}

export function isLocalQrConnector(
  connector:
    | {
        localAuth?: PluginLocalAuthDefinition | null
      }
    | null
    | undefined
): boolean {
  return connector?.localAuth?.kind === 'local_qr'
}

export function isLocalBrowserConnector(
  connector:
    | {
        localAuth?: PluginLocalAuthDefinition | null
      }
    | null
    | undefined
): boolean {
  return connector?.localAuth?.kind === 'browser_oauth'
}

export type LocalConnectorAuthAction = 'logout' | 'login' | 'wait' | 'retry' | 'disabled'

/** Project one authoritative check without treating an unknown result as a missing login. */
export function localQrManageActionFromHealth(
  health: LocalConnectorAuthResult | null | undefined
): LocalConnectorAuthAction {
  if (!health || health.probeOutcome === 'retryable_failure') return 'retry'
  if (health.managedState === 'disabled') return 'disabled'
  if (health.managedState === 'unavailable') return 'retry'
  if (
    ['refresh_required', 'refreshing', 'recovering', 'waiting_source'].includes(
      health.managedState ?? health.status
    )
  )
    return 'wait'
  if (
    health.probeOutcome === 'reauth_required' ||
    health.managedState === 'needs_auth' ||
    health.status === 'need_login' ||
    health.status === 'need_scan'
  )
    return 'login'
  if (health.status === 'ok') return 'logout'
  if (
    ['preparing', 'waiting_browser', 'verifying', 'waiting_scan', 'scanned'].includes(health.status)
  )
    return 'wait'
  return 'retry'
}

export type PluginConnectorAuthState =
  | 'connected'
  | 'disconnected'
  | 'local_only'
  | 'refresh_required'
  | 'refreshing'
  | 'recovering'
  | 'waiting_source'
  | 'disabled'

export function localConnectorAuthDisplayState(
  health: LocalConnectorAuthResult
): PluginConnectorAuthState | null {
  const action = localQrManageActionFromHealth(health)
  if (action === 'logout') return 'connected'
  if (action === 'disabled')
    return health.reasonCode === 'plugin_auth_sync_disabled' && health.localAvailable === true
      ? 'local_only'
      : 'disabled'
  if (action === 'login') return health.localAvailable === true ? 'local_only' : 'disconnected'
  if (action === 'wait') {
    const managed = health.managedState ?? health.status
    if (managed === 'refresh_required' || managed === 'waiting_source' || managed === 'recovering')
      return managed
    return 'refreshing'
  }
  return null
}

export type PluginDetailAuthState = 'connected' | 'disconnected' | 'disabled' | 'pending'

/** Plugin details manage the device login. Remote sources still need the full cloud state. */
export function pluginDetailAuthState(
  health: LocalConnectorAuthResult,
  target: LocalConnectorAuthTarget,
  previous?: PluginDetailAuthState
): PluginDetailAuthState | null {
  if (health.reasonCode === 'plugin_auth_account_selection_required') return null
  if (target.purpose === 'managed_recovery') {
    if (health.localSyncPending && health.localAvailable === true) return 'connected'
    if (health.managedState === 'unavailable' && health.probeOutcome === 'retryable_failure') {
      if (health.localAvailable === false) return 'disconnected'
      return health.localAvailable === true && previous !== 'disabled' ? 'connected' : null
    }
    // A separate CLI profile can outlive a revoked cloud grant. Explicit plugin logout
    // disables synchronization and must stay signed out even if that profile survives.
    if (target.localAuth?.managedRecovery && health.localAvailable === true) {
      if (health.reasonCode === 'plugin_auth_sync_disabled') return 'disabled'
      if (health.reasonCode === 'plugin_auth_disconnected') return 'connected'
    }
  }
  const state = localConnectorAuthDisplayState(health)
  if (state === null || state === 'disabled' || state === 'disconnected') return state
  if (state === 'connected' || state === 'local_only' || health.localAvailable === true)
    return 'connected'
  return 'pending'
}

export function pollIntervalMs(localAuth?: PluginLocalAuthDefinition | null): number {
  const seconds = localAuth?.pollIntervalSeconds ?? 2
  return Math.max(1, Math.min(seconds, 30)) * 1000
}
