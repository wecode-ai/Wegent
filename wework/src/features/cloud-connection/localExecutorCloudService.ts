import { ConnectorSyncAbortedError, synchronizeConnectorApps } from './connectorAppSync'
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

const CONNECTOR_AUTHORIZATION_CHANGED_EVENT = 'wegent:connector-authorization-changed'

function connectorRefreshDelayMs(expiresAtMs: number, expiresInSeconds: number) {
  const leadSeconds = Math.min(60, Math.max(1, expiresInSeconds * 0.2))
  return Math.max(1_000, expiresAtMs - leadSeconds * 1_000 - Date.now())
}

function runtimeAuthRefreshDelayMs(expiresInSeconds: number) {
  const leadSeconds = Math.min(300, Math.max(1, expiresInSeconds * 0.2))
  return Math.max(1_000, (expiresInSeconds - leadSeconds) * 1_000)
}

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
  let applyingConnection = false
  let checkingStatus = false
  let recheckStatusRequested = false
  let retryScheduled = false
  let needsConnectorResync = false
  let needsRuntimeConfigResync = false
  let pluginAuthorizationRefreshAt: number | null = null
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

  const schedulePluginAuthorization = (
    auth: Awaited<ReturnType<typeof configurePluginNativeAuthorization>>
  ) => {
    if (!isCurrentConnectionAttempt()) return
    pluginAuthorizationRefreshAt = !auth.ready
      ? Date.now() + 30_000
      : auth.expiresIn
        ? Date.now() + runtimeAuthRefreshDelayMs(auth.expiresIn)
        : null
  }

  const refreshPluginAuthorization = async () => {
    if (!apiBaseUrl || !authToken || refreshingPluginAuthorization) return
    refreshingPluginAuthorization = true
    pluginAuthorizationRefreshAt = null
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

  const refreshConnectionStatus = async () => {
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
    try {
      const status = await refreshLocalExecutorCloudConnectionStatus(apiBaseUrl)
      if (!isCurrentConnectionAttempt()) return
      if (status?.configured === false && status.explicitly_disconnected !== true) {
        // A restarted Executor has no in-memory Backend or Codex runtime
        // configuration. Re-apply Backend auth first, then runtime config so
        // resumed cloud turns have credentials before deferred recovery runs.
        needsConnectorResync = true
        needsRuntimeConfigResync = true
        await applyConnection()
      } else if (status?.configured === true && needsRuntimeConfigResync) {
        await resyncRuntimeConfig()
      }
      // Reuse the existing health tick without reconfiguring the device,
      // rotating unrelated Runtime tokens, or postponing their renewal.
      if (pluginAuthorizationRefreshAt !== null && pluginAuthorizationRefreshAt <= Date.now()) {
        void refreshPluginAuthorization()
      }
    } finally {
      checkingStatus = false
      if (isCurrentConnectionAttempt()) {
        if (recheckStatusRequested) {
          recheckStatusRequested = false
          void refreshConnectionStatus()
        } else {
          statusTimer = setTimeout(() => void refreshConnectionStatus(), 1_000)
        }
      }
    }
  }

  const applyConnection = async () => {
    if (applyingConnection || retryScheduled) return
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
      if (!isCurrentConnectionAttempt()) return
      retryScheduled = false
      if (
        result.connected &&
        typeof result.runtimeAuthTokenExpiresIn === 'number' &&
        result.runtimeAuthTokenExpiresIn > 0
      ) {
        scheduleRefresh(result.runtimeAuthTokenExpiresIn)
      }
      // Provision in parallel: a slow plugin endpoint cannot delay unrelated
      // cloud setup. Its lifetime is checked by the existing health tick.
      if (result.connected && result.pluginAuthorization) {
        void result.pluginAuthorization.then(schedulePluginAuthorization)
      }
      if (!result.connected) {
        setLocalExecutorCloudConnectionStatus({ apiBaseUrl: apiBaseUrl || '', connected: false })
      } else {
        if (needsRuntimeConfigResync) {
          await resyncRuntimeConfig()
          if (!isCurrentConnectionAttempt()) return
        }
        if (needsConnectorResync) {
          needsConnectorResync = false
          refreshConnectors()
        }
      }
    } catch (error) {
      if (!isCurrentConnectionAttempt()) return
      setLocalExecutorCloudConnectionStatus({
        apiBaseUrl: apiBaseUrl || '',
        connected: false,
      })
      if (connected) {
        console.error('[CloudConnection] Failed to connect runtime task service to cloud', error)
        scheduleRetry()
        return
      }
      if (restoring) {
        console.warn('[CloudConnection] Failed to restore local plugin service', error)
        if (!restoreRequested) scheduleRetry()
        return
      }
      console.error('[CloudConnection] Failed to disconnect runtime task service from cloud', error)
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
  let attemptGeneration = 0
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let refreshAtMs: number | null = null

  const scheduleConnectorSync = (delayMs: number) => {
    if (cancelled) return
    const nextRefreshAtMs = Date.now() + delayMs
    if (refreshAtMs !== null && refreshAtMs <= nextRefreshAtMs) return
    if (refreshTimer) clearTimeout(refreshTimer)
    refreshAtMs = nextRefreshAtMs
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      refreshAtMs = null
      void configureConnectors()
    }, delayMs)
  }

  const configureConnectors = async () => {
    if (!apiBaseUrl || !authToken) return
    const generation = ++attemptGeneration
    const isCurrentAttempt = () => !cancelled && generation === attemptGeneration
    const syncRevision = nextConnectorSyncRevision()
    const requestedAtMs = Date.now()
    try {
      const result = await synchronizeConnectorApps({
        apiBaseUrl,
        token: authToken,
        requestedAtMs,
        syncRevision,
        isCurrent: isCurrentAttempt,
        onConfigured: ({ expiresAtMs, expiresInSeconds }) => {
          if (isCurrentAttempt())
            scheduleConnectorSync(connectorRefreshDelayMs(expiresAtMs, expiresInSeconds))
        },
      })
      if (!cancelled && result.changed) notifyLocalPluginSkillsChanged()
    } catch (error) {
      if (error instanceof ConnectorSyncAbortedError) return
      if (isCurrentAttempt()) {
        console.error('[CloudConnection] Failed to synchronize connector authorization', error)
        scheduleConnectorSync(30_000)
      }
    }
  }

  const synchronizeConnectors = async () => {
    if (connected) {
      await configureConnectors()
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
    if (refreshTimer) clearTimeout(refreshTimer)
  }
}
/** Runtime startup owns native account configuration and connector renewal. */
export function createLocalExecutorCloudService() {
  let input: LocalExecutorCloudInput | undefined
  let connectionKey: string | undefined
  let connectorKey: string | undefined
  let connectionHandle: ReturnType<typeof startConnection> | undefined
  let stopConnectors: (() => void) | undefined
  let listening = false
  let authOwnerKey: string | undefined
  const refreshConnectors = () => {
    stopConnectors?.()
    stopConnectors = input ? startConnectors(input) : undefined
  }
  const dispose = () => {
    if (listening)
      window.removeEventListener(CONNECTOR_AUTHORIZATION_CHANGED_EVENT, refreshConnectors)
    listening = false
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
      if (!listening) {
        listening = true
        window.addEventListener(CONNECTOR_AUTHORIZATION_CHANGED_EVENT, refreshConnectors)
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
      const nextConnectorKey = JSON.stringify([next.apiBaseUrl, next.isConnected, next.token])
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
