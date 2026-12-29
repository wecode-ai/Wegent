import {
  notifyConnectorAuthorizationChanged,
  hasPersonalCredentials,
  issueWegentConnectorToken,
  listWegentConnectorApps,
  listWegentInstalledConnectorApps,
} from '@/api/cloud/connectorApps'
import { requestLocalExecutor } from '@/desktop/localExecutor'
import { nextConnectorSyncRevision } from './connectorSyncRevision'

export interface ConnectorAppSyncResult {
  /** Whether the local executor's connector surface changed. */
  changed: boolean
  /** Slugs the local executor now exposes as callable connectors. */
  callableSlugs: string[]
}

export interface ConnectorTokenDeadline {
  expiresAtMs: number
  expiresInSeconds: number
}

/** Thrown when the attempt owning a synchronization is no longer current. */
export class ConnectorSyncAbortedError extends Error {
  constructor() {
    super('Connector synchronization was superseded')
    this.name = 'ConnectorSyncAbortedError'
  }
}

/**
 * Push the cloud connector catalog into the local executor.
 *
 * Resolving means the executor has finished applying the app list, so callers
 * can treat it as the barrier between "authorization stored in the cloud" and
 * "the local runtime can actually call the connector's tools".
 *
 * The caller allocates the revision before its first await and passes
 * `isCurrent`, which every stage re-checks. A synchronization that lost its
 * account, backend or connection while a request was in flight must neither
 * publish the old catalog nor allocate a revision newer than the `clear` that
 * already ran: the executor compares revisions, so a late attempt would
 * otherwise undo a logout.
 */
export async function synchronizeConnectorApps({
  apiBaseUrl,
  token,
  requestedAtMs = Date.now(),
  configured = false,
  slug,
  syncRevision = nextConnectorSyncRevision(),
  onConfigured,
  isCurrent,
}: {
  apiBaseUrl: string
  token: string
  slug?: string
  /** When the caller started the attempt; keeps the deadline off clock drift. */
  requestedAtMs?: number
  configured?: boolean
  /** Revision allocated when the attempt started; never regenerated later. */
  syncRevision?: number
  /** Called once the runtime accepted the connector token. */
  onConfigured?: (deadline: ConnectorTokenDeadline) => void
  /**
   * False once the attempt no longer owns the current account/connection.
   * Required so every caller (bridge, authorization card) is bound to the
   * lifecycle that started it.
   */
  isCurrent: () => boolean
}): Promise<ConnectorAppSyncResult> {
  const checkCurrent = () => {
    if (!isCurrent()) throw new ConnectorSyncAbortedError()
  }
  checkCurrent()
  if (!slug && !configured) {
    const deadline = await renewConnectorToken(
      apiBaseUrl,
      token,
      syncRevision,
      requestedAtMs,
      isCurrent
    )
    checkCurrent()
    onConfigured?.(deadline)
  }
  const [installed, catalog] = await Promise.all([
    listWegentInstalledConnectorApps(apiBaseUrl, token, { loading: 'compact', slug }),
    listWegentConnectorApps(apiBaseUrl, token, undefined, slug).catch(error => {
      if (slug) throw error
      return []
    }),
  ])
  checkCurrent()
  const callable = installed.apps
    .filter(app => app.enabled && app.callable)
    .map(app => ({
      slug: app.slug,
      name: app.runtime_name ?? app.slug,
      description: app.description ?? '',
      toolLoadingMode: app.tool_loading_mode ?? 'static',
      tools: app.tool_summaries ?? [],
      authorizationRequired: false,
    }))
  // Unauthorized apps still get a Skill so the agent knows the capability
  // exists and asks the user to authorize instead of denying it.
  const callableSlugs = new Set(callable.map(app => app.slug))
  const awaitingAuthorization = catalog
    .filter(
      app =>
        ((app.auth_type === 'oauth2' && app.connection.status !== 'connected') ||
          (hasPersonalCredentials(app) && app.connection.status === 'expired')) &&
        !callableSlugs.has(app.slug)
    )
    .map(app => ({
      slug: app.slug,
      name: app.name,
      description: app.description ?? '',
      toolLoadingMode: app.tool_loading_mode,
      tools: [],
      authorizationRequired: true,
    }))
  if (
    slug &&
    !callable.length &&
    !awaitingAuthorization.length &&
    // A scoped disconnect must publish an empty directory to retire the local tools.
    catalog.some(app => app.slug === slug && app.connection.status === 'connected')
  ) {
    throw new Error('The connected app has not published a callable tool directory')
  }
  const result = await requestLocalExecutor<{ changed: boolean }>('runtime.connectors.apps.sync', {
    syncRevision,
    appScope: slug,
    apps: [...callable, ...awaitingAuthorization],
  })
  checkCurrent()
  return {
    changed: Boolean(result.changed),
    callableSlugs: [...callableSlugs],
  }
}

export async function renewConnectorToken(
  apiBaseUrl: string,
  token: string,
  syncRevision: number,
  requestedAtMs: number,
  isCurrent: () => boolean
) {
  const connectorToken = await issueWegentConnectorToken(apiBaseUrl, token)
  if (!isCurrent()) throw new ConnectorSyncAbortedError()
  const expiresAtMs = requestedAtMs + connectorToken.expires_in * 1000
  const receipt = await requestLocalExecutor<{ stale?: boolean }>('runtime.connectors.configure', {
    apiBaseUrl,
    connectorToken: connectorToken.access_token,
    expiresAtMs,
    syncRevision,
  })
  if (receipt.stale || !isCurrent()) throw new ConnectorSyncAbortedError()
  return { expiresAtMs, expiresInSeconds: connectorToken.expires_in }
}

/** Wait for the same publication that the authorization event started. */
export async function waitForLocalConnectorSync({
  sync,
  slug,
  isCurrent,
  timeoutMs = 30_000,
  intervalMs = 1000,
}: {
  sync?: Promise<boolean>
  slug: string
  isCurrent: () => boolean
  timeoutMs?: number
  intervalMs?: number
}): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!isCurrent()) throw new ConnectorSyncAbortedError()
    if (await (sync ?? notifyConnectorAuthorizationChanged(slug))) return isCurrent()
    sync = undefined
    if (!isCurrent()) throw new ConnectorSyncAbortedError()
    if (Date.now() >= deadline) return false
    await new Promise(resolve => window.setTimeout(resolve, intervalMs))
  }
}
