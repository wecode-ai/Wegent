import { DshExecutorTransportError } from '@/api/dsh/executorTransport'
import {
  CONNECTOR_AUTHORIZATION_CHANGED_EVENT,
  CONNECTOR_TOOLS_READY_EVENT,
  type ConnectorAuthorizationChange,
  type ConnectorToolsReady,
} from '@/api/cloud/connectorApps'
import {
  ConnectorSyncAbortedError,
  synchronizeConnectorApps,
  renewConnectorToken,
  type ConnectorTokenDeadline,
} from './connectorAppSync'
import { clearLocalConnectorAuthHealthCache } from '@/api/local/localConnectorAuth'
import { notifyLocalPluginSkillsChanged } from '@/features/plugins/pluginTrial'
import { configurePluginNativeAuthorization } from '@/features/plugins/pluginNativeAuthorization'
import {
  ensureLocalExecutorAvailable,
  reconfigureLocalExecutor,
  requestLocalExecutor,
} from '@/desktop/localExecutor'
import {
  applyLocalExecutorCloudConnection,
  type LocalExecutorCloudConnection,
} from './localExecutorCloudConnection'
import { isCloudConnectionUiAvailable } from './cloudConnectionAvailability'
import { nextConnectorSyncRevision } from './connectorSyncRevision'
import {
  refreshLocalExecutorCloudConnectionStatus,
  setLocalExecutorCloudConnectionStatus,
} from './localExecutorCloudConnectionStatus'

function connectorRefreshDelayMs(expiresAtMs: number, expiresInSeconds: number) {
  const leadSeconds = Math.min(60, Math.max(1, expiresInSeconds * 0.2))
  return Math.max(1_000, expiresAtMs - leadSeconds * 1_000 - Date.now())
}

function runtimeAuthRefreshDelayMs(expiresInSeconds: number) {
  const leadSeconds = Math.min(300, Math.max(1, expiresInSeconds * 0.2))
  return Math.max(1_000, (expiresInSeconds - leadSeconds) * 1_000)
}

const CONNECTION_STATUS_POLL_INTERVAL_MS = 30_000
const CONNECTION_STATUS_RETRY_INTERVAL_MS = 5_000
const PLUGIN_AUTHORIZATION_RETRY_INTERVAL_MS = 30_000

export type LocalExecutorCloudInput = LocalExecutorCloudConnection & { preferencesLoaded: boolean }
function startConnection(input: LocalExecutorCloudInput, refreshConnectors: () => void) {
  const {
    apiBaseUrl,
    backendUrl: configuredBackendUrl,
    socketBaseUrl,
    isConnected,
    token,
    user,
    preferencesLoaded,
  } = input
  if (!preferencesLoaded) {
    setLocalExecutorCloudConnectionStatus({ apiBaseUrl: apiBaseUrl || '', connected: false })
    return
  }
  const backendUrl = isConnected ? configuredBackendUrl : null
  const authToken = isConnected ? token : null
  const connected = Boolean(backendUrl && socketBaseUrl && authToken)
  const restoring = Boolean(!connected && input.restorePluginScope && configuredBackendUrl && user)
  let restoreRequested = false
  let cancelled = false
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let statusTimer: ReturnType<typeof setTimeout> | null = null
  let pluginAuthorizationTimer: ReturnType<typeof setTimeout> | null = null
  let applyingConnection = false
  let checkingStatus = false
  let recheckStatusRequested = false
  let retryScheduled = false
  let needsConnectorResync = false
  let needsRuntimeConfigResync = false
  let refreshingPluginAuthorization = false
  const isCurrentConnectionAttempt = () => !cancelled

  const scheduleRefresh = (expiresInSeconds: number) => {
    if (!isCurrentConnectionAttempt()) return
    if (refreshTimer) clearTimeout(refreshTimer)
    refreshTimer = setTimeout(
      () => void applyConnection(),
      runtimeAuthRefreshDelayMs(expiresInSeconds)
    )
  }

  const scheduleRetry = () => {
    if (!isCurrentConnectionAttempt() || (!connected && !restoring)) return
    if (refreshTimer) clearTimeout(refreshTimer)
    retryScheduled = true
    refreshTimer = setTimeout(() => {
      retryScheduled = false
      void applyConnection()
    }, 30_000)
  }

  const clearPluginAuthorizationTimer = () => {
    if (pluginAuthorizationTimer) {
      clearTimeout(pluginAuthorizationTimer)
      pluginAuthorizationTimer = null
    }
  }

  const schedulePluginAuthorization = (
    auth: Awaited<ReturnType<typeof configurePluginNativeAuthorization>>
  ) => {
    if (!isCurrentConnectionAttempt()) return
    clearPluginAuthorizationTimer()
    const delay = !auth.ready
      ? PLUGIN_AUTHORIZATION_RETRY_INTERVAL_MS
      : auth.expiresIn
        ? runtimeAuthRefreshDelayMs(auth.expiresIn)
        : null
    if (delay === null) return
    pluginAuthorizationTimer = setTimeout(() => {
      pluginAuthorizationTimer = null
      void refreshPluginAuthorization()
    }, delay)
  }

  async function refreshPluginAuthorization(): Promise<void> {
    if (!apiBaseUrl || !authToken || refreshingPluginAuthorization) return
    refreshingPluginAuthorization = true
    try {
      schedulePluginAuthorization(await configurePluginNativeAuthorization(apiBaseUrl, authToken))
    } finally {
      refreshingPluginAuthorization = false
    }
  }

  const resyncRuntimeConfig = async () => {
    if (!needsRuntimeConfigResync || !isCurrentConnectionAttempt()) return
    try {
      await reconfigureLocalExecutor()
      if (!isCurrentConnectionAttempt()) return
      needsRuntimeConfigResync = false
    } catch (error) {
      if (isCurrentConnectionAttempt()) {
        console.warn(
          '[CloudConnection] Failed to reconfigure restarted runtime configuration',
          error
        )
      }
    }
  }

  const refreshConnectionStatus = async (reapplyOnMissingConfiguration = true) => {
    if (!isCurrentConnectionAttempt() || !connected || !apiBaseUrl) return
    if (checkingStatus) {
      recheckStatusRequested = true
      return
    }
    checkingStatus = true
    if (statusTimer) {
      clearTimeout(statusTimer)
      statusTimer = null
    }
    let nextDelay = CONNECTION_STATUS_POLL_INTERVAL_MS
    let recheckAfterReapply = false
    try {
      const status = await refreshLocalExecutorCloudConnectionStatus(apiBaseUrl)
      if (!isCurrentConnectionAttempt()) return
      if (status === null) {
        nextDelay = CONNECTION_STATUS_RETRY_INTERVAL_MS
      } else if (status.configured === false && status.explicitly_disconnected !== true) {
        if (!reapplyOnMissingConfiguration) {
          nextDelay = CONNECTION_STATUS_RETRY_INTERVAL_MS
        } else {
          // A restarted Executor has no in-memory Backend or Codex runtime
          // configuration. Re-apply Backend auth first, then runtime config so
          // resumed cloud turns have credentials before deferred recovery runs.
          needsConnectorResync = true
          needsRuntimeConfigResync = true
          if (await applyConnection()) {
            recheckStatusRequested = true
            recheckAfterReapply = true
          } else if (!retryScheduled) {
            nextDelay = CONNECTION_STATUS_RETRY_INTERVAL_MS
          }
        }
      } else if (status.configured === true && needsRuntimeConfigResync) {
        await resyncRuntimeConfig()
        if (needsRuntimeConfigResync) nextDelay = CONNECTION_STATUS_RETRY_INTERVAL_MS
      }
    } finally {
      checkingStatus = false
      if (isCurrentConnectionAttempt()) {
        if (recheckStatusRequested) {
          recheckStatusRequested = false
          void refreshConnectionStatus(!recheckAfterReapply)
        } else {
          statusTimer = setTimeout(() => void refreshConnectionStatus(), nextDelay)
        }
      }
    }
  }

  const applyConnection = async (): Promise<boolean> => {
    if (applyingConnection || retryScheduled) return false
    applyingConnection = true
    try {
      const result = await applyLocalExecutorCloudConnection(
        {
          apiBaseUrl,
          backendUrl: configuredBackendUrl,
          socketBaseUrl,
          isConnected,
          restorePluginScope: input.restorePluginScope,
          token,
          user,
        },
        { isCurrent: isCurrentConnectionAttempt }
      )
      if (!isCurrentConnectionAttempt()) return false
      retryScheduled = false
      if (
        result.connected &&
        typeof result.runtimeAuthTokenExpiresIn === 'number' &&
        result.runtimeAuthTokenExpiresIn > 0
      ) {
        scheduleRefresh(result.runtimeAuthTokenExpiresIn)
      }
      // Provision in parallel: a slow plugin endpoint cannot delay unrelated
      // cloud setup. Its next refresh is scheduled from the credential deadline.
      if (result.connected && result.pluginAuthorization) {
        void result.pluginAuthorization.then(schedulePluginAuthorization)
      }
      if (!result.connected) {
        setLocalExecutorCloudConnectionStatus({ apiBaseUrl: apiBaseUrl || '', connected: false })
        return false
      }
      if (needsRuntimeConfigResync) {
        await resyncRuntimeConfig()
        if (!isCurrentConnectionAttempt()) return false
      }
      if (needsConnectorResync) {
        needsConnectorResync = false
        refreshConnectors()
      }
      return true
    } catch (error) {
      if (!isCurrentConnectionAttempt()) return false
      setLocalExecutorCloudConnectionStatus({
        apiBaseUrl: apiBaseUrl || '',
        connected: false,
      })
      if (connected) {
        console.error('[CloudConnection] Failed to connect runtime task service to cloud', error)
        scheduleRetry()
        return false
      }
      if (restoring) {
        console.warn('[CloudConnection] Failed to restore local plugin service', error)
        if (!restoreRequested) scheduleRetry()
        return false
      }
      console.error('[CloudConnection] Failed to disconnect runtime task service from cloud', error)
      return false
    } finally {
      applyingConnection = false
      if (restoreRequested && isCurrentConnectionAttempt()) {
        restoreRequested = false
        void applyConnection()
      }
      if (recheckStatusRequested && !checkingStatus && isCurrentConnectionAttempt()) {
        recheckStatusRequested = false
        void refreshConnectionStatus()
      }
    }
  }

  const handleExecutorRestarted = () => {
    if (!isCurrentConnectionAttempt()) return false
    if (!connected && !restoring) return false
    if (retryScheduled) {
      retryScheduled = false
      if (refreshTimer) {
        clearTimeout(refreshTimer)
        refreshTimer = null
      }
    }
    if (restoring) {
      if (applyingConnection) restoreRequested = true
      else void applyConnection()
      return false
    }
    if (!apiBaseUrl) return false
    needsRuntimeConfigResync = true
    if (applyingConnection) {
      recheckStatusRequested = true
      return true
    }
    void refreshConnectionStatus()
    return true
  }

  setLocalExecutorCloudConnectionStatus({
    apiBaseUrl: apiBaseUrl || '',
    connected: false,
  })
  void applyConnection().then(() => refreshConnectionStatus())
  return {
    stop: () => {
      cancelled = true
      if (refreshTimer) clearTimeout(refreshTimer)
      if (statusTimer) clearTimeout(statusTimer)
      clearPluginAuthorizationTimer()
      setLocalExecutorCloudConnectionStatus({ apiBaseUrl: apiBaseUrl || '', connected: false })
    },
    handleExecutorRestarted,
  }
}
function startConnectors(input: LocalExecutorCloudInput) {
  const { apiBaseUrl, isConnected, token } = input
  if (!isCloudConnectionUiAvailable()) return

  const authToken = isConnected ? token : null
  const connected = Boolean(apiBaseUrl && authToken)
  let cancelled = false
  let revision = 0
  let renewal: ReturnType<typeof setTimeout> | undefined
  let catalogTimer: ReturnType<typeof setTimeout> | undefined
  let renewing: Promise<void> | undefined
  const retries = new Map<string | undefined, ReturnType<typeof setTimeout>>()
  const current = () => !cancelled
  function scheduleRenewal({ expiresAtMs, expiresInSeconds }: ConnectorTokenDeadline) {
    clearTimeout(renewal)
    if (cancelled) return
    renewal = setTimeout(renew, connectorRefreshDelayMs(expiresAtMs, expiresInSeconds))
  }
  // A slow tool or a busy executor must not hold up a credential renewal.
  function renew() {
    if (cancelled || !apiBaseUrl || !authToken || renewing) return
    clearTimeout(renewal)
    const next = nextConnectorSyncRevision()
    renewing = renewConnectorToken(apiBaseUrl, authToken, next, Date.now(), current)
      .then(deadline => {
        revision = next
        scheduleRenewal(deadline)
      })
      .catch(error => {
        if (cancelled) return
        console.error('[CloudConnection] Failed to renew connector token', error)
        renewal = setTimeout(renew, 30_000)
      })
      .finally(() => {
        renewing = undefined
      })
  }

  async function publish(
    slug?: string,
    canRecover = true
  ): Promise<ReadonlySet<string> | undefined> {
    if (cancelled || !apiBaseUrl || !authToken) return undefined
    clearTimeout(retries.get(slug))
    retries.delete(slug)
    await renewing
    if (cancelled) return undefined
    const scope = revision ? slug : undefined
    const requestedRevision = revision || nextConnectorSyncRevision()
    try {
      const result = await synchronizeConnectorApps({
        apiBaseUrl,
        token: authToken,
        slug: scope,
        configured: Boolean(revision),
        syncRevision: requestedRevision,
        isCurrent: current,
        onConfigured: deadline => {
          revision = requestedRevision
          scheduleRenewal(deadline)
        },
      })
      if (cancelled) return undefined
      if (result.changed) notifyLocalPluginSkillsChanged()
      if (!scope) {
        clearTimeout(catalogTimer)
        catalogTimer = setTimeout(() => void enqueue(), 15 * 60_000)
      }
      const ready = new Set(result.callableSlugs)
      // A retry can confirm readiness without changing the installed tools.
      if (ready.size) {
        window.dispatchEvent(
          new CustomEvent<ConnectorToolsReady>(CONNECTOR_TOOLS_READY_EVENT, {
            detail: { scope, has: slug => ready.has(slug) },
          })
        )
      }
      return ready
    } catch (error) {
      if (cancelled) return undefined
      // Another writer can advance the executor without advancing this renderer.
      // Join a pending renewal or acquire a fresh revision before republishing once.
      if (
        canRecover &&
        revision === requestedRevision &&
        error instanceof DshExecutorTransportError &&
        error.code === 'connector_sync_superseded'
      )
        renew()
      await renewing
      if (cancelled) return undefined
      if (canRecover && revision > requestedRevision) return publish(slug, false)
      if (!(error instanceof ConnectorSyncAbortedError))
        console.error('[CloudConnection] Failed to synchronize connector authorization', error)
      const retry = retries.size < 32 ? slug : undefined
      if (retry === undefined) {
        retries.forEach(timer => clearTimeout(timer))
        retries.clear()
      }
      retries.set(
        retry,
        setTimeout(() => void enqueue(retry), 30_000)
      )
      return undefined
    }
  }

  // Overflow shares one full publication, but each receipt checks its own slug.
  type Publication = ReturnType<typeof publish>
  const pending = new Map<
    string | undefined,
    { publication: Publication; receipt: Promise<boolean> }
  >()
  let tail: Publication | undefined
  function enqueue(slug?: string): Promise<boolean> {
    const queued = pending.get(slug)
    if (queued) return queued.receipt
    if (slug && pending.size >= 32) {
      const full = pending.get(undefined) ?? queue()
      return full.publication.then(result => result?.has(slug) ?? false)
    }
    return queue(slug).receipt
  }
  function queue(slug?: string) {
    const next = (tail ?? Promise.resolve()).then(() => {
      pending.delete(slug)
      return publish(slug)
    })
    tail = next
    const receipt = next.then(result => Boolean(result && (!slug || result.has(slug))))
    const task = { publication: next, receipt }
    pending.set(slug, task)
    return task
  }
  function onChange(event: Event) {
    const detail = (event as CustomEvent<ConnectorAuthorizationChange>).detail
    const sync = enqueue(detail?.slug)
    if (detail) detail.sync = sync
  }

  const synchronizeConnectors = async () => {
    if (connected) {
      window.addEventListener(CONNECTOR_AUTHORIZATION_CHANGED_EVENT, onChange)
      await enqueue()
      return
    }
    await ensureLocalExecutorAvailable()
    if (cancelled) return
    const result = await requestLocalExecutor<{ changed: boolean }>('runtime.connectors.clear', {
      syncRevision: nextConnectorSyncRevision(),
    }).catch(() => undefined)
    if (cancelled) return
    if (result?.changed) notifyLocalPluginSkillsChanged()
  }

  void synchronizeConnectors().catch(error => {
    if (!cancelled) {
      console.error('[CloudConnection] Failed to synchronize connector state', error)
    }
  })

  return () => {
    cancelled = true
    window.removeEventListener(CONNECTOR_AUTHORIZATION_CHANGED_EVENT, onChange)
    clearTimeout(renewal)
    clearTimeout(catalogTimer)
    retries.forEach(timer => clearTimeout(timer))
  }
}
/** Runtime startup owns native account configuration and connector renewal. */
export function createLocalExecutorCloudService() {
  let input: LocalExecutorCloudInput | undefined
  let connectionKey: string | undefined
  let connectorKey: string | undefined
  let connectionHandle: ReturnType<typeof startConnection> | undefined
  let stopConnectors: (() => void) | undefined
  let authOwnerKey: string | undefined
  const refreshConnectors = () => {
    stopConnectors?.()
    stopConnectors = input ? startConnectors(input) : undefined
  }
  const dispose = () => {
    connectionHandle?.stop()
    connectionHandle = undefined
    stopConnectors?.()
    stopConnectors = undefined
    input = undefined
    connectionKey = undefined
    connectorKey = undefined
    authOwnerKey = undefined
    clearLocalConnectorAuthHealthCache()
  }
  return {
    observe(next: LocalExecutorCloudInput) {
      input = { ...next }
      const nextAuthOwnerKey = JSON.stringify([
        next.apiBaseUrl,
        next.backendUrl,
        next.user?.id,
        next.isConnected,
        next.restorePluginScope,
      ])
      if (authOwnerKey !== nextAuthOwnerKey) {
        authOwnerKey = nextAuthOwnerKey
        clearLocalConnectorAuthHealthCache()
      }
      const nextConnectionKey = JSON.stringify([
        next.apiBaseUrl,
        next.backendUrl,
        next.socketBaseUrl,
        next.isConnected,
        next.restorePluginScope,
        next.token,
        next.user?.id,
        next.preferencesLoaded,
      ])
      const nextConnectorKey = JSON.stringify([
        next.apiBaseUrl,
        next.isConnected,
        next.token,
        next.user?.id,
      ])
      if (connectionKey !== nextConnectionKey) {
        connectionHandle?.stop()
        connectionKey = nextConnectionKey
        connectionHandle = startConnection(input, refreshConnectors)
      }
      if (connectorKey !== nextConnectorKey) {
        connectorKey = nextConnectorKey
        refreshConnectors()
      }
    },
    handleExecutorRestarted() {
      clearLocalConnectorAuthHealthCache()
      return connectionHandle?.handleExecutorRestarted() ?? false
    },
    dispose,
  }
}
