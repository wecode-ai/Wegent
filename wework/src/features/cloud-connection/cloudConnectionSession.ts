import type { TFunction } from 'i18next'
import { ApiError } from '@/api/http'
import {
  commitDesktopCloudAuthorization,
  clearDesktopCloudCredentials,
  discardDesktopCloudAuthorization,
  DesktopCloudCredentialError,
  prepareDesktopCloudAuthorization,
} from '@/desktop/cloudCredentials'
import {
  getAppPreferences,
  getReadableAppPreferences,
  updateAppPreferences,
} from '@/desktop/appPreferences'
import { subscribeSystemResume } from '@/desktop/systemResume'
import { getDesktopE2ERuntimeConfig } from '@/e2e/runtime-config'
import { isElectronRuntime } from '@/lib/runtime-environment'
import type { User } from '@/types/api'
import type { AppPreferencesState } from '@/features/app-preferences/appPreferencesContext'
import {
  DISCONNECTED_STATE,
  type CloudConnectionContextValue,
  type OpenCloudAuthorizationUrl,
} from './CloudConnectionContext'
import { track } from '@/telemetry/client'
import {
  checkCloudHealth,
  createWeworkAuthSession,
  fetchCloudConfig,
  fetchCloudUser,
  pollWeworkAuthSession,
} from './cloudConnectionRequests'
import {
  clearCloudConnectionPreferenceInvalidated,
  clearStoredCloudConnection,
  getJwtExpiry,
  isCloudConnectionPreferenceInvalidated,
  normalizeStoredCloudConnection,
  persistCloudConnectionPreferenceInvalidated,
  readCommittedCloudConnectionPreferenceInvalidated,
  readStoredCloudConnection,
  saveStoredCloudConnection,
  suspendStoredDesktopCloudConnection,
  type CloudConnectionSnapshot,
  type StoredCloudConnection,
} from './cloudConnectionStorage'
import {
  DEFAULT_AUTH_POLL_INTERVAL_MS,
  CLOUD_STARTUP_REQUEST_TIMEOUT_MS,
  ACCESS_TOKEN_REFRESH_LEAD_MS,
  ACCESS_TOKEN_REFRESH_RETRY_MS,
  MAX_TIMER_DELAY_MS,
  resolveAccessToken,
  resolveCloudRuntimeConfig,
  delay,
  authWindowClosedPromise,
  snapshotFromConnection,
  snapshotFromStored,
  connectionSnapshot,
  buildStoredCloudConnection,
  getCloudErrorMessage,
} from './cloudConnectionSessionHelpers'

interface CloudAuthorizationState {
  generation: number
}

type DesktopPreferenceWriteResult =
  | { status: 'persisted' | 'superseded' }
  | { status: 'failed'; error: unknown }

type DesktopRestoreStatus = 'idle' | 'pending' | 'complete' | 'failed'
const RESTORING_STATE: CloudConnectionSnapshot = { ...DISCONNECTED_STATE, status: 'restoring' }

function waitForDurableRevocation(
  invalidation: Promise<boolean>,
  preference: Promise<DesktopPreferenceWriteResult>,
  onBothSettled?: () => void
): Promise<boolean> {
  // A cleared profile or committed marker independently prevents an old
  // legacy account from being restored. Only two failures mean revocation
  // remains unconfirmed; release any retry guard before reporting them.
  const bothSettled = Promise.allSettled([invalidation, preference]).then(([marker, profile]) => {
    onBothSettled?.()
    return (
      (marker.status === 'fulfilled' && marker.value) ||
      (profile.status === 'fulfilled' && profile.value.status === 'persisted')
    )
  })
  return Promise.race([
    invalidation.then(
      persisted => (persisted ? true : bothSettled),
      () => bothSettled
    ),
    preference.then(
      profile => (profile.status === 'persisted' ? true : bothSettled),
      () => bothSettled
    ),
  ])
}

/** Staged authorization, committed ownership and token maintenance share one connection session. */
export function createCloudConnectionSession(initialTranslate: TFunction) {
  let t = initialTranslate
  const desktop = isElectronRuntime()
  if (desktop) suspendStoredDesktopCloudConnection()
  let snapshot = desktop ? RESTORING_STATE : snapshotFromStored(false)
  let authorization: CloudAuthorizationState | null = null
  let desktopRestoreStatus: DesktopRestoreStatus = 'idle'
  let desktopRestoreRetryRequested = false
  let preferencesLoadStatus: AppPreferencesState['loadStatus']
  let e2eSessionRevision = 0
  let initialRefreshStarted = false
  let inFlightRefresh: Promise<User | null> | null = null
  let refreshAttemptSequence = 0
  let ownerGeneration = 0
  let candidateGeneration = 0
  let disconnectEpoch = 0
  let desktopPreferenceEpoch = 0
  let desktopPreferenceInFlight: Promise<void> | null = null
  let nativeCredentialInFlight: Promise<void> = Promise.resolve()
  const credentialCommits = new Set<symbol>()
  let commitSequence = 0
  let committedRevision = 0
  let nativeCredentialOwnerRevision = 0
  let publishedCommit = 0
  let disconnectRequested = false
  let disconnectInFlight: { invalidation: Promise<boolean>; result: Promise<boolean> } | null = null
  let latestInvalidatedAt = 0
  let terminalCredentialExpiry = false
  const listeners = new Set<() => void>()
  let value: CloudConnectionContextValue
  let batching = false
  let dirty = false
  let lifetime = 0
  let observing = false
  let rendererRestored = false
  let stopResume: (() => void) | undefined
  let stopExpiry: (() => void) | undefined
  let stopRetry: (() => void) | undefined
  let configDependencies: unknown[] | undefined
  let expiryDependencies: unknown[] | undefined
  let retryDependencies: unknown[] | undefined
  const same = (previous: unknown[] | undefined, next: unknown[]) =>
    previous?.length === next.length && previous.every((item, index) => item === next[index])
  const publish = () => {
    if (batching) {
      dirty = true
      return
    }
    if (updateValue()) listeners.forEach(listener => listener())
    reconcile()
  }
  const batch = <T>(action: () => T): T => {
    batching = true
    try {
      return action()
    } finally {
      batching = false
      if (dirty) {
        dirty = false
        publish()
      }
    }
  }
  const setSnapshot = (
    update:
      | CloudConnectionSnapshot
      | ((current: CloudConnectionSnapshot) => CloudConnectionSnapshot)
  ) => {
    const next = typeof update === 'function' ? update(snapshot) : update
    if (next === snapshot) return
    snapshot = next
    publish()
  }
  const setAuthorization = (
    update:
      | CloudAuthorizationState
      | null
      | ((current: CloudAuthorizationState | null) => CloudAuthorizationState | null)
  ) => {
    const next = typeof update === 'function' ? update(authorization) : update
    if (next === authorization) return
    authorization = next
    publish()
  }
  const desktopRestoreSettled = () =>
    desktopRestoreStatus === 'complete' || desktopRestoreStatus === 'failed'
  const setDesktopRestoreStatus = (status: DesktopRestoreStatus) => {
    if (desktopRestoreStatus === status) return
    desktopRestoreStatus = status
    publish()
  }
  const supersedeDesktopRestore = () => {
    if (!desktop) return
    desktopRestoreRetryRequested = false
    setDesktopRestoreStatus('complete')
  }
  const enqueueNativeCredentialOperation = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = nativeCredentialInFlight.then(operation, operation)
    nativeCredentialInFlight = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
  const enqueueDesktopPreferenceWrite = (
    stored: StoredCloudConnection | null
  ): Promise<DesktopPreferenceWriteResult> => {
    const writeEpoch = ++desktopPreferenceEpoch
    const payload = stored ? { ...stored } : null
    const run = (): Promise<DesktopPreferenceWriteResult> => {
      if (writeEpoch !== desktopPreferenceEpoch) {
        return Promise.resolve({ status: 'superseded' })
      }
      let request: Promise<unknown>
      try {
        request = updateAppPreferences({ cloudConnection: payload })
      } catch (error) {
        console.error(
          payload
            ? '[CloudConnection] Failed to persist desktop cloud connection'
            : '[CloudConnection] Failed to clear desktop cloud connection',
          error
        )
        return Promise.resolve({ status: 'failed', error })
      }
      return Promise.resolve(request)
        .then((): DesktopPreferenceWriteResult => {
          if (writeEpoch === desktopPreferenceEpoch) {
            clearCloudConnectionPreferenceInvalidated()
          }
          return { status: 'persisted' }
        })
        .catch((error): DesktopPreferenceWriteResult => {
          console.error(
            payload
              ? '[CloudConnection] Failed to persist desktop cloud connection'
              : '[CloudConnection] Failed to clear desktop cloud connection',
            error
          )
          return { status: 'failed', error }
        })
    }
    const previous = desktopPreferenceInFlight
    const result = previous ? previous.then(run, run) : run()
    const settled = result
      .then(() => undefined)
      .finally(() => {
        if (desktopPreferenceInFlight === settled) {
          desktopPreferenceInFlight = null
        }
      })
    desktopPreferenceInFlight = settled
    return result
  }
  const persistSessionSnapshot = (nextSnapshot: CloudConnectionSnapshot): void => {
    const stored = buildStoredCloudConnection(nextSnapshot)
    if (!stored) return
    saveStoredCloudConnection(stored)
    void enqueueDesktopPreferenceWrite(stored)
  }
  const invalidatePreferences = (referenceConnectedAt?: string | null) => {
    const { invalidatedAt, persisted } = persistCloudConnectionPreferenceInvalidated(
      referenceConnectedAt,
      () => latestInvalidatedAt
    )
    // Reserve the floor before waiting for disk. A second revocation may
    // already be queued while this one is pending or its browser copy is gone.
    latestInvalidatedAt = Math.max(latestInvalidatedAt, invalidatedAt)
    return persisted
  }
  const applyConnectedSnapshot = (
    nextSnapshot: CloudConnectionSnapshot,
    commitRevision: number,
    disconnectRevision: number,
    options?: { skipDesktopPreferences?: boolean }
  ) => {
    setSnapshot(current => {
      if (disconnectEpoch !== disconnectRevision || publishedCommit !== commitRevision) {
        return current
      }
      if (options?.skipDesktopPreferences) {
        const stored = buildStoredCloudConnection(nextSnapshot)
        if (stored) saveStoredCloudConnection(stored)
      } else {
        persistSessionSnapshot(nextSnapshot)
      }
      return nextSnapshot
    })
  }
  const connectWithAuthorization = async (
    backendUrl: string,
    openAuthorizationUrl?: OpenCloudAuthorizationUrl,
    socketBaseUrlOverride?: string
  ): Promise<User> => {
    let config = resolveCloudRuntimeConfig(backendUrl, socketBaseUrlOverride)
    const previousDisconnect = disconnectInFlight
    disconnectRequested = false
    terminalCredentialExpiry = false
    const authorizationGeneration = candidateGeneration + 1
    candidateGeneration = authorizationGeneration
    supersedeDesktopRestore()
    const disconnectRevision = disconnectEpoch
    let authorizationId: string | null = null
    let persistenceFailed = false
    let rollbackRevoked = false
    let rollbackConnectedAt: string | null = null
    let activeCommitRevision = 0
    // Keep candidate endpoints request-local until their authenticated user is
    // ready, so consumers never observe a new backend with the previous owner.
    setAuthorization({
      generation: authorizationGeneration,
    })

    try {
      const prepared = await prepareDesktopCloudAuthorization(config.apiBaseUrl)
      authorizationId = prepared.authorizationId
      if (candidateGeneration !== authorizationGeneration) {
        throw new Error('Cloud connection was cancelled')
      }
      await checkCloudHealth(config)
      const metadata = await fetchCloudConfig(config)
      if (candidateGeneration !== authorizationGeneration) {
        throw new Error('Cloud connection was cancelled')
      }
      config = resolveCloudRuntimeConfig(backendUrl, socketBaseUrlOverride, metadata.socketUrl)
      const session = await createWeworkAuthSession(config, prepared.publicKey)
      if (candidateGeneration !== authorizationGeneration) {
        throw new Error('Cloud connection was cancelled')
      }
      const authorizationHandle = await openAuthorizationUrl?.(session.authorize_url)
      const windowClosed = authWindowClosedPromise(authorizationHandle)

      const pollIntervalMs =
        Number.isFinite(session.poll_interval_seconds) && session.poll_interval_seconds > 0
          ? session.poll_interval_seconds * 1000
          : DEFAULT_AUTH_POLL_INTERVAL_MS
      const expiresAtMs = session.expires_at * 1000

      while (Date.now() < expiresAtMs) {
        if (candidateGeneration !== authorizationGeneration) {
          throw new Error('Cloud connection was cancelled')
        }
        if (windowClosed) {
          await Promise.race([delay(pollIntervalMs), windowClosed])
        } else {
          await delay(pollIntervalMs)
        }
        const pollResult = windowClosed
          ? await Promise.race([
              pollWeworkAuthSession(config, session, authorizationId),
              windowClosed,
            ])
          : await pollWeworkAuthSession(config, session, authorizationId)
        if (candidateGeneration !== authorizationGeneration) {
          throw new Error('Cloud connection was cancelled')
        }
        if (pollResult.status === 'pending') continue
        if (pollResult.status === 'declined') {
          throw new Error('云端授权已取消')
        }
        if (pollResult.status === 'failed') {
          throw new Error(pollResult.error || '云端授权失败')
        }
        if (!pollResult.accessToken) {
          throw new Error('云端授权未返回登录凭证')
        }
        await Promise.resolve(authorizationHandle?.close?.()).catch(error => {
          console.warn('[CloudConnection] Failed to close authorization window', error)
        })
        const user = await fetchCloudUser(config, pollResult.accessToken)
        // The new profile timestamp must follow the older disconnect marker,
        // even if that marker takes longer than account authorization.
        if (previousDisconnect) await previousDisconnect.invalidation
        if (candidateGeneration !== authorizationGeneration) {
          throw new Error('Cloud connection was cancelled')
        }
        const commit = Symbol('cloud-credential-commit')
        const commitRevision = ++commitSequence
        const previousConnectedAt = snapshot.connectedAt ?? readStoredCloudConnection()?.connectedAt
        credentialCommits.add(commit)
        const committedAuthorizationId = authorizationId!
        ownerGeneration += 1
        refreshAttemptSequence += 1
        inFlightRefresh = null
        try {
          await enqueueNativeCredentialOperation(async () => {
            if (disconnectEpoch !== disconnectRevision) {
              throw new Error('Cloud connection was cancelled')
            }
            await commitDesktopCloudAuthorization(committedAuthorizationId, user.id)
            activeCommitRevision = commitRevision
            if (commitRevision > committedRevision) {
              committedRevision = commitRevision
            }
            nativeCredentialOwnerRevision = commitRevision
          })
          if (disconnectEpoch !== disconnectRevision) {
            await enqueueNativeCredentialOperation(async () => {
              if (nativeCredentialOwnerRevision === commitRevision) {
                try {
                  await clearDesktopCloudCredentials(committedAuthorizationId)
                } catch (clearError) {
                  console.error(
                    '[CloudConnection] Failed to roll back cancelled desktop cloud credentials',
                    clearError
                  )
                } finally {
                  if (nativeCredentialOwnerRevision === commitRevision) {
                    nativeCredentialOwnerRevision = 0
                  }
                }
              }
            })
            throw new Error('Cloud connection was cancelled')
          }
          // Native commit has linearized. A newer pending candidate cannot
          // revoke this active owner; a later successful commit replaces it.
          if (commitRevision >= committedRevision && commitRevision > publishedCommit) {
            const connectedSnapshot = connectionSnapshot(
              config,
              session.web_url,
              pollResult.accessToken,
              user,
              pollResult.credentialMode ?? 'desktop_refresh',
              socketBaseUrlOverride,
              latestInvalidatedAt
            )
            const stored = buildStoredCloudConnection(connectedSnapshot)
            // Wait for app-preferences.json persistence before publishing the
            // connected UI state so an immediate app restart or forced exit
            // after sign-in still restores the cloud session on launch.
            // Writes are serialized with a monotonic epoch so a later
            // disconnect or newer sign-in supersedes this write without a
            // stale flow clobbering newer preferences.
            const writePromise: Promise<DesktopPreferenceWriteResult> = stored
              ? enqueueDesktopPreferenceWrite(stored)
              : Promise.resolve({ status: 'persisted' })
            const writeEpoch = desktopPreferenceEpoch
            const writeResult = await writePromise
            if (disconnectEpoch !== disconnectRevision) {
              throw new Error('Cloud connection was cancelled')
            }
            if (writeResult.status === 'failed') {
              const rollback = await new Promise<{ revoked: Promise<boolean> } | null>(
                (resolve, reject) => {
                  void enqueueNativeCredentialOperation(async () => {
                    if (
                      nativeCredentialOwnerRevision !== commitRevision ||
                      commitRevision < committedRevision ||
                      disconnectEpoch !== disconnectRevision
                    ) {
                      resolve(null)
                      return
                    }
                    persistenceFailed = true
                    // The failed request may already have persisted its profile;
                    // invalidate either that timestamp or the previous owner.
                    rollbackConnectedAt =
                      previousConnectedAt &&
                      Date.parse(previousConnectedAt) > Date.parse(connectedSnapshot.connectedAt!)
                        ? previousConnectedAt
                        : connectedSnapshot.connectedAt
                    clearStoredCloudConnection()
                    const invalidation = invalidatePreferences(rollbackConnectedAt)
                    const preference = enqueueDesktopPreferenceWrite(null)
                    const revoked = waitForDurableRevocation(invalidation, preference)
                    try {
                      await clearDesktopCloudCredentials(committedAuthorizationId)
                    } catch (clearError) {
                      console.error(
                        '[CloudConnection] Failed to roll back desktop cloud credentials',
                        clearError
                      )
                    } finally {
                      if (nativeCredentialOwnerRevision === commitRevision) {
                        nativeCredentialOwnerRevision = 0
                      }
                    }
                    // Return the durable result as soon as native cleanup is
                    // done, but hold the existing queue until the pending
                    // marker has established the floor for the next commit.
                    resolve({ revoked })
                    await invalidation
                  }).catch(reject)
                }
              )
              if (rollback) {
                rollbackRevoked = await rollback.revoked
                throw writeResult.error instanceof Error
                  ? writeResult.error
                  : new Error('Failed to persist desktop cloud connection')
              }
              throw new Error('Cloud connection was cancelled')
            } else if (commitRevision >= committedRevision && commitRevision > publishedCommit) {
              publishedCommit = commitRevision
              ownerGeneration += 1
              initialRefreshStarted = true
              applyConnectedSnapshot(connectedSnapshot, commitRevision, disconnectRevision, {
                skipDesktopPreferences:
                  writeResult.status === 'persisted' && desktopPreferenceEpoch === writeEpoch,
              })
            }
          }
        } finally {
          credentialCommits.delete(commit)
        }
        setAuthorization(current =>
          current?.generation === authorizationGeneration ? null : current
        )
        track('cloud_connection_changed', { connected: true })
        return user
      }

      throw new Error('云端授权已超时，请重新连接')
    } catch (error) {
      track('operation_failed', { operation: 'cloud_connect' })
      setAuthorization(current =>
        current?.generation === authorizationGeneration ? null : current
      )
      setSnapshot(current => {
        if (disconnectRequested || disconnectEpoch !== disconnectRevision) {
          return current
        }
        if (persistenceFailed) {
          if (activeCommitRevision < committedRevision) {
            return current
          }
          return {
            ...DISCONNECTED_STATE,
            status: rollbackRevoked ? 'error' : 'disconnect_failed',
            connectedAt: rollbackRevoked ? null : rollbackConnectedAt,
            error: rollbackRevoked
              ? getCloudErrorMessage(error, t)
              : t('workbench.cloud_connection_disconnect_failed_desc'),
          }
        }
        if (
          candidateGeneration !== authorizationGeneration ||
          (current.status === 'connected' && current.token) ||
          current.status === 'disconnect_failed'
        ) {
          return current
        }
        return { ...current, status: 'error', token: null, error: getCloudErrorMessage(error, t) }
      })
      throw error
    } finally {
      if (authorizationId) {
        await discardDesktopCloudAuthorization(authorizationId).catch(error => {
          console.warn('[CloudConnection] Failed to discard cloud authorization', error)
        })
      }
    }
  }
  const refreshUser = (): Promise<User | null> => {
    const requestSnapshot = snapshot
    if (disconnectRequested) return Promise.resolve(null)
    if (credentialCommits.size > 0) return Promise.resolve(null)
    if (inFlightRefresh) return inFlightRefresh
    if (!requestSnapshot.apiBaseUrl || !requestSnapshot.user) return Promise.resolve(null)
    const refreshGeneration = ownerGeneration
    const refreshAttemptId = refreshAttemptSequence + 1
    refreshAttemptSequence = refreshAttemptId
    const credentialMode = requestSnapshot.credentialMode ?? 'desktop_refresh'
    const config = {
      backendUrl: requestSnapshot.backendUrl ?? '',
      apiBaseUrl: requestSnapshot.apiBaseUrl,
      socketBaseUrl: requestSnapshot.socketBaseUrl ?? requestSnapshot.backendUrl ?? '',
      socketPath: requestSnapshot.socketPath ?? '/socket.io',
    }
    const refresh = (async () => {
      try {
        // Awaiting a resolved-token helper keeps the first suspension inside the
        // try block, so the guard below is always assigned before it is cleared.
        const accessToken = await resolveAccessToken(
          config.apiBaseUrl,
          credentialMode,
          requestSnapshot.token,
          requestSnapshot.user!.id
        )
        if (!accessToken) {
          throw new DesktopCloudCredentialError(
            'credentials_unavailable',
            'Cloud access token is unavailable',
            null
          )
        }
        if (ownerGeneration !== refreshGeneration) return null
        const user = await fetchCloudUser(config, accessToken, CLOUD_STARTUP_REQUEST_TIMEOUT_MS)
        if (ownerGeneration !== refreshGeneration) return null
        terminalCredentialExpiry = false
        setSnapshot(current => {
          if (disconnectRequested || ownerGeneration !== refreshGeneration) {
            return current
          }
          const nextSnapshot = {
            ...current,
            status: 'connected' as const,
            credentialMode,
            token: accessToken,
            tokenExpiresAt: getJwtExpiry(accessToken),
            user,
            error: null,
          }
          persistSessionSnapshot(nextSnapshot)
          return nextSnapshot
        })
        return user
      } catch (error) {
        if (ownerGeneration !== refreshGeneration) return null
        const authExpired =
          (error instanceof ApiError && error.status === 401) ||
          (error instanceof DesktopCloudCredentialError && error.code === 'cloud_auth_expired')
        if (authExpired && credentialMode === 'desktop_refresh') {
          terminalCredentialExpiry = true
        }
        setSnapshot(current =>
          authExpired
            ? {
                ...current,
                status: 'expired',
                token: null,
                tokenExpiresAt:
                  credentialMode === 'legacy_access_token' ? current.tokenExpiresAt : null,
                error: 'Cloud login has expired',
              }
            : {
                ...current,
                status: current.status === 'connected' && current.token ? 'connected' : 'error',
                error: getCloudErrorMessage(error, t),
              }
        )
        return null
      } finally {
        // Release the in-flight guard whenever this attempt settles, whatever
        // happened to it (timeout, failure, superseded generation). Keeping the
        // guard would silently disable every later automatic refresh, and a
        // newer attempt already owns it when it exists.
        if (refreshAttemptSequence === refreshAttemptId) {
          inFlightRefresh = null
        }
      }
    })()
    inFlightRefresh = refresh
    return refresh
  }
  const refreshAutomatically = () => {
    if (terminalCredentialExpiry) return
    void refreshUser()
  }
  const disconnect = (): Promise<boolean> => {
    if (disconnectRequested && disconnectInFlight) return disconnectInFlight.result
    const currentDisconnectEpoch = disconnectEpoch + 1
    const writes = batch(() => {
      const previousConnectedAt = snapshot.connectedAt ?? readStoredCloudConnection()?.connectedAt
      disconnectRequested = true
      terminalCredentialExpiry = false
      ownerGeneration += 1
      candidateGeneration += 1
      disconnectEpoch = currentDisconnectEpoch
      supersedeDesktopRestore()
      inFlightRefresh = null
      // The native service invalidates its current candidate when clear is
      // invoked, then serializes disk removal. Send the request now so a
      // subsequently prepared authorization cannot be cancelled by a late clear.
      const clear = clearDesktopCloudCredentials().catch(error => {
        console.error('[CloudConnection] Failed to clear desktop cloud credentials', error)
      })
      void enqueueNativeCredentialOperation(async () => {
        await clear
        if (disconnectEpoch === currentDisconnectEpoch) nativeCredentialOwnerRevision = 0
      })
      clearStoredCloudConnection()
      const invalidation = invalidatePreferences(previousConnectedAt)
      setAuthorization(null)
      // Revoke the active session immediately, but retain the timestamp for a
      // retry if both durable records fail to write.
      setSnapshot({
        ...DISCONNECTED_STATE,
        status: 'disconnecting',
        connectedAt: previousConnectedAt ?? null,
      })
      const preference = enqueueDesktopPreferenceWrite(null)
      return { invalidation, preference }
    })
    // Keep the pending marker available to a newer login until both writes
    // settle, even after the first success confirms disconnect.
    const result = waitForDurableRevocation(writes.invalidation, writes.preference, () => {
      if (disconnectInFlight?.result === result) disconnectInFlight = null
    }).then(persisted => {
      if (disconnectEpoch !== currentDisconnectEpoch || !disconnectRequested) return false
      if (persisted) {
        setSnapshot(DISCONNECTED_STATE)
        track('cloud_connection_changed', { connected: false })
        return true
      }
      setSnapshot(current => ({
        ...current,
        status: 'disconnect_failed',
        error: t('workbench.cloud_connection_disconnect_failed_desc'),
      }))
      return false
    })
    disconnectInFlight = { invalidation: writes.invalidation, result }
    return result
  }
  const restoreDesktop = () => {
    if (desktopRestoreStatus !== 'idle' && desktopRestoreStatus !== 'failed') return
    desktopRestoreStatus = 'pending'
    const restoreLifetime = lifetime
    const restoreGeneration = ownerGeneration
    const restoreAuthorizationGeneration = candidateGeneration
    const isCurrent = () =>
      desktopRestoreStatus === 'pending' &&
      restoreLifetime === lifetime &&
      !disconnectRequested &&
      ownerGeneration === restoreGeneration &&
      candidateGeneration === restoreAuthorizationGeneration
    if (desktop) setSnapshot(RESTORING_STATE)
    let failed = false
    const reportFailure = (error: unknown) => {
      console.error('[CloudConnection] Failed to restore desktop cloud connection', error)
      if (desktop && isCurrent() && !failed) {
        failed = true
        setSnapshot({
          ...DISCONNECTED_STATE,
          status: 'error',
          error: getCloudErrorMessage(error, t),
        })
        clearStoredCloudConnection()
      }
    }
    const read = async <T>(load: () => Promise<T>) => {
      try {
        return await load()
      } catch (error) {
        reportFailure(error)
        throw error
      }
    }
    void Promise.resolve()
      .then(() =>
        // Keep the restore guard until both sibling reads settle, even if one fails first.
        Promise.allSettled([
          read(desktop ? getReadableAppPreferences : getAppPreferences),
          read(readCommittedCloudConnectionPreferenceInvalidated),
        ])
      )
      .then(([preferences, committedInvalidatedAt]) => {
        if (
          !isCurrent() ||
          preferences.status !== 'fulfilled' ||
          committedInvalidatedAt.status !== 'fulfilled'
        )
          return
        const marker = Number(committedInvalidatedAt.value)
        if (Number.isFinite(marker)) latestInvalidatedAt = Math.max(latestInvalidatedAt, marker)
        const stored = normalizeStoredCloudConnection(preferences.value.cloudConnection)
        if (!stored) {
          if (desktop) {
            clearStoredCloudConnection()
            setSnapshot(DISCONNECTED_STATE)
          }
          clearCloudConnectionPreferenceInvalidated()
          return
        }
        if (isCloudConnectionPreferenceInvalidated(stored, committedInvalidatedAt.value)) {
          clearStoredCloudConnection()
          setSnapshot(DISCONNECTED_STATE)
          void enqueueDesktopPreferenceWrite(null)
          return
        }
        setSnapshot(current => {
          if (
            disconnectRequested ||
            ownerGeneration !== restoreGeneration ||
            candidateGeneration !== restoreAuthorizationGeneration
          ) {
            return current
          }
          saveStoredCloudConnection(stored)
          return snapshotFromConnection(stored)
        })
      })
      .catch(reportFailure)
      .finally(() => {
        if (restoreLifetime !== lifetime || desktopRestoreStatus !== 'pending') return
        const retry = failed && isCurrent() && desktopRestoreRetryRequested
        desktopRestoreRetryRequested = false
        // A queued retry continues restoration without exposing an intermediate settled owner.
        batch(() => {
          setDesktopRestoreStatus(failed && isCurrent() ? 'failed' : 'complete')
          if (retry) restoreDesktop()
        })
      })
  }
  const retryDesktopRestore = () => {
    if (!desktop || !listeners.size || disconnectRequested || authorization) return
    if (desktopRestoreStatus === 'pending') desktopRestoreRetryRequested = true
    else if (desktopRestoreStatus === 'failed') restoreDesktop()
  }
  const resolveConfiguration = () => {
    const requestSnapshot = snapshot

    if (
      !desktopRestoreSettled() ||
      credentialCommits.size > 0 ||
      requestSnapshot.status !== 'connected' ||
      !requestSnapshot.backendUrl
    )
      return
    const configGeneration = ownerGeneration
    const backendUrl = requestSnapshot.backendUrl
    const config = resolveCloudRuntimeConfig(backendUrl, requestSnapshot.socketBaseUrlOverride)
    void fetchCloudConfig(config, CLOUD_STARTUP_REQUEST_TIMEOUT_MS)
      .then(metadata => {
        const resolvedConfig = resolveCloudRuntimeConfig(
          backendUrl,
          requestSnapshot.socketBaseUrlOverride,
          metadata.socketUrl
        )
        setSnapshot(current => {
          if (
            disconnectRequested ||
            credentialCommits.size > 0 ||
            ownerGeneration !== configGeneration
          ) {
            return current
          }
          const nextSnapshot = {
            ...current,
            ...resolvedConfig,
            webUrl: metadata.webUrl,
          }
          persistSessionSnapshot(nextSnapshot)
          return nextSnapshot
        })
      })
      .catch(error => {
        console.error('[CloudConnection] Failed to resolve cloud configuration', error)
      })
  }
  const initialRefresh = () => {
    if (
      !desktopRestoreSettled() ||
      initialRefreshStarted ||
      !snapshot.apiBaseUrl ||
      (snapshot.status !== 'restoring' &&
        !(snapshot.status === 'connected' && snapshot.credentialMode === 'legacy_access_token'))
    ) {
      return
    }
    initialRefreshStarted = true
    void refreshUser()
  }
  const scheduleExpiry = () => {
    const scheduled = snapshot

    if (scheduled.status !== 'connected' || !scheduled.tokenExpiresAt) return
    if (scheduled.credentialMode === 'legacy_access_token') {
      let timer: number | undefined
      const expireWhenDue = () => {
        const remainingMs = scheduled.tokenExpiresAt! - Date.now()
        if (remainingMs > 0) {
          timer = window.setTimeout(expireWhenDue, Math.min(MAX_TIMER_DELAY_MS, remainingMs))
          return
        }
        setSnapshot(current =>
          current.status === 'connected' &&
          current.credentialMode === 'legacy_access_token' &&
          current.tokenExpiresAt === scheduled.tokenExpiresAt
            ? {
                ...current,
                status: 'expired',
                token: null,
                error: 'Cloud login has expired',
              }
            : current
        )
      }
      expireWhenDue()
      return () => {
        if (timer !== undefined) window.clearTimeout(timer)
      }
    }
    const delayMs = Math.min(
      MAX_TIMER_DELAY_MS,
      Math.max(
        ACCESS_TOKEN_REFRESH_RETRY_MS,
        scheduled.tokenExpiresAt - Date.now() - ACCESS_TOKEN_REFRESH_LEAD_MS
      )
    )
    const timer = window.setTimeout(() => {
      refreshAutomatically()
    }, delayMs)
    return () => window.clearTimeout(timer)
  }
  const scheduleRetry = () => {
    if (
      !desktopRestoreSettled() ||
      snapshot.credentialMode !== 'desktop_refresh' ||
      !snapshot.apiBaseUrl ||
      (snapshot.status !== 'restoring' &&
        snapshot.status !== 'error' &&
        !(snapshot.status === 'connected' && snapshot.error))
    ) {
      return
    }
    const timer = window.setInterval(() => {
      refreshAutomatically()
    }, ACCESS_TOKEN_REFRESH_RETRY_MS)
    return () => window.clearInterval(timer)
  }
  const resume = () => {
    if (desktop && (desktopRestoreStatus === 'failed' || desktopRestoreStatus === 'pending')) {
      retryDesktopRestore()
      return
    }
    if (
      snapshot.apiBaseUrl &&
      (snapshot.status === 'connected' ||
        (snapshot.credentialMode === 'desktop_refresh' &&
          (snapshot.status === 'restoring' || snapshot.status === 'error')))
    )
      refreshAutomatically()
  }
  const restoreSelectedSession = () =>
    batch(() => {
      const config = getDesktopE2ERuntimeConfig()
      if (!config.controlUrl || config.disabled || !config.cloudToken) return
      // The controller has already verified /users/me and persisted the native
      // profile. Reuse normal connection consumers without remounting the app.
      ownerGeneration += 1
      candidateGeneration += 1
      disconnectEpoch += 1
      desktopPreferenceEpoch += 1
      refreshAttemptSequence += 1
      inFlightRefresh = null
      disconnectRequested = false
      supersedeDesktopRestore()
      terminalCredentialExpiry = false
      initialRefreshStarted = true
      clearCloudConnectionPreferenceInvalidated()
      setAuthorization(null)
      setSnapshot(snapshotFromStored())
      e2eSessionRevision += 1
      dirty = true
    })
  function buildValue(): CloudConnectionContextValue {
    const activeSnapshot =
      snapshot.status === 'connected' && !readStoredCloudConnection()
        ? DISCONNECTED_STATE
        : snapshot
    const effectiveSnapshot =
      authorization && activeSnapshot.status !== 'connected'
        ? {
            ...activeSnapshot,
            status: 'connecting' as const,
            error: null,
          }
        : activeSnapshot
    const isConnected = effectiveSnapshot.status === 'connected' && Boolean(effectiveSnapshot.token)
    return {
      ...effectiveSnapshot,
      isConnected,
      desktopRestorePending: desktop && !desktopRestoreSettled(),
      serviceKey: isConnected
        ? `${effectiveSnapshot.apiBaseUrl ?? ''}:${effectiveSnapshot.tokenExpiresAt ?? ''}:${effectiveSnapshot.user?.id ?? ''}`
        : effectiveSnapshot.status,
      getTokenForAccount,
      connectWithAuthorization,
      refreshUser,
      disconnect,
    }
  }
  function getTokenForAccount(apiBaseUrl: string | undefined, userId: number | undefined) {
    return value.isConnected && value.apiBaseUrl === apiBaseUrl && value.user?.id === userId
      ? value.token
      : null
  }
  function updateValue() {
    const next = buildValue()
    const keys = Object.keys(next) as (keyof CloudConnectionContextValue)[]
    if (
      value &&
      Object.keys(value).length === keys.length &&
      keys.every(key => value[key] === next[key])
    )
      return false
    value = next
    return true
  }
  let reconciling = false
  let reconcileAgain = false
  function reconcile() {
    if (!listeners.size) return
    if (reconciling) {
      reconcileAgain = true
      return
    }
    reconciling = true
    try {
      do {
        reconcileAgain = false
        const nextConfig = [
          desktopRestoreSettled(),
          e2eSessionRevision,
          snapshot.backendUrl,
          snapshot.socketBaseUrlOverride,
          snapshot.status,
        ]
        if (!same(configDependencies, nextConfig)) {
          configDependencies = nextConfig
          resolveConfiguration()
        }
        initialRefresh()
        const refreshInputs = [
          snapshot.apiBaseUrl,
          snapshot.backendUrl,
          snapshot.credentialMode,
          snapshot.socketBaseUrl,
          snapshot.socketPath,
          snapshot.token,
          snapshot.user,
          t,
        ]
        const nextExpiry = [...refreshInputs, snapshot.status, snapshot.tokenExpiresAt]
        if (!same(expiryDependencies, nextExpiry)) {
          expiryDependencies = nextExpiry
          stopExpiry?.()
          stopExpiry = scheduleExpiry()
        }
        const nextRetry = [
          ...refreshInputs,
          desktopRestoreSettled(),
          snapshot.error,
          snapshot.status,
        ]
        if (!same(retryDependencies, nextRetry)) {
          retryDependencies = nextRetry
          stopRetry?.()
          stopRetry = scheduleRetry()
        }
      } while (reconcileAgain)
    } finally {
      reconciling = false
    }
  }
  value = buildValue()
  return {
    getSnapshot: () => value,
    resume,
    restoreSelectedSession,
    subscribe(
      listener: () => void,
      translate: TFunction,
      loadStatus?: AppPreferencesState['loadStatus']
    ) {
      listeners.add(listener)
      t = translate
      if (listeners.size === 1 && !observing) {
        observing = true
        try {
          stopResume = subscribeSystemResume(resume)
        } catch (error) {
          console.error('[CloudConnection] Failed to observe system resume', error)
        }
        if (!desktop && !rendererRestored) {
          rendererRestored = true
          try {
            setSnapshot(snapshotFromStored())
          } catch (error) {
            setSnapshot(current => ({
              ...current,
              status: 'error',
              token: null,
              error: getCloudErrorMessage(error, t),
            }))
          }
        }
        restoreDesktop()
      }
      if (loadStatus !== preferencesLoadStatus) {
        preferencesLoadStatus = loadStatus
        if (loadStatus === 'ready') retryDesktopRestore()
      }
      updateValue()
      reconcile()
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (listeners.size) return
          lifetime += 1
          observing = false
          if (snapshot.status === 'restoring') initialRefreshStarted = false
          ownerGeneration += 1
          candidateGeneration += 1
          refreshAttemptSequence += 1
          inFlightRefresh = null
          if (desktopRestoreStatus === 'pending') desktopRestoreStatus = 'idle'
          desktopRestoreRetryRequested = false
          preferencesLoadStatus = undefined
          stopResume?.()
          stopResume = undefined
          stopExpiry?.()
          stopExpiry = undefined
          stopRetry?.()
          stopRetry = undefined
          configDependencies = undefined
          expiryDependencies = undefined
          retryDependencies = undefined
        })
      }
    },
  }
}
