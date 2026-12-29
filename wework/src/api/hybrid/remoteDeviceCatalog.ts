import { conversationRunnerModels, type RunnerModel } from '@wegent/collaboration'
import type { DeviceModelCatalogError, UnifiedModel, UnifiedModelListResponse } from '@/types/api'
import { ApiError } from '../http'
import { raceWithTimeout } from '@/lib/promise-timeout'

export interface RemoteRunnerCatalogPayload {
  models?: RunnerModel[]
  errors?: string[]
  provider_instances?: UnifiedModelListResponse['providerInstances']
}

export interface RemoteDeviceCatalogState {
  models: UnifiedModel[]
  providerInstances: UnifiedModelListResponse['providerInstances']
  loading: boolean
  settled: boolean
  error: DeviceModelCatalogError | null
  authBlocked: boolean
}

const REMOTE_CATALOG_TIMEOUT_MS = 15_000
const MAX_CACHED_REMOTE_DEVICES = 64
const AUTH_ERROR_CODES = new Set([
  'remote_control_disabled',
  'permission_denied',
  'authentication_required',
  'http_401',
  'http_403',
])

function normalizeRemoteCatalogError(error: unknown): {
  detail: DeviceModelCatalogError
  isAuthError: boolean
} {
  if (error instanceof ApiError) {
    const code = error.status === 401 || error.status === 403 ? `http_${error.status}` : undefined
    return {
      detail: { code, message: error.message },
      isAuthError: error.status === 401 || error.status === 403,
    }
  }
  const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : null
  const rawCode = typeof record?.code === 'string' ? record.code.trim() : ''
  const message = error instanceof Error ? error.message : String(error ?? 'Catalog unavailable')
  let code = rawCode
  if (!code) {
    if (message.includes('remote_control_disabled')) code = 'remote_control_disabled'
    else if (message.startsWith('executor-offline:')) code = 'device_disconnected'
    else if (message.startsWith('executor-not-found:')) code = 'runtime_route_missing'
  }
  return {
    detail: { ...(code ? { code } : {}), message },
    isAuthError: AUTH_ERROR_CODES.has(code) || record?.status === 401 || record?.status === 403,
  }
}

export function createRemoteDeviceCatalogEntry(
  deviceId: string,
  readCatalog: (deviceId: string) => Promise<RemoteRunnerCatalogPayload>
) {
  let state: RemoteDeviceCatalogState = {
    models: [],
    providerInstances: undefined,
    loading: false,
    settled: false,
    error: null,
    authBlocked: false,
  }
  let requestRevision = 0
  let requestPromise: Promise<void> | null = null
  let reconnected = false
  let observing = false
  const listeners = new Set<() => void>()

  const notify = () => {
    listeners.forEach(listener => listener())
  }

  function loadCatalog(forceRefresh: boolean): Promise<void> {
    if (requestPromise) return requestPromise
    reconnected = false
    const revision = ++requestRevision
    const nextError = forceRefresh ? null : state.error
    const changed = !state.loading || state.error !== nextError
    state = {
      ...state,
      loading: true,
      error: nextError,
    }
    const run = Promise.resolve()
      .then(() =>
        raceWithTimeout(readCatalog(deviceId), REMOTE_CATALOG_TIMEOUT_MS, () =>
          Object.assign(new Error('Reading the model catalog timed out'), {
            code: 'runtime_rpc_timeout',
          })
        )
      )
      .then(response => {
        if (revision !== requestRevision) return
        const models = conversationRunnerModels(response.models ?? [])
        const firstError = response.errors?.find(code => typeof code === 'string' && code.trim())
        state = {
          models,
          providerInstances: response.provider_instances,
          loading: false,
          settled: true,
          error:
            !models.length && firstError
              ? { code: firstError.trim(), message: firstError.trim() }
              : null,
          authBlocked: false,
        }
        notify()
      })
      .catch(error => {
        if (revision !== requestRevision) return
        const { detail, isAuthError } = normalizeRemoteCatalogError(error)
        state = {
          models: isAuthError ? [] : state.models,
          providerInstances: isAuthError ? undefined : state.providerInstances,
          loading: false,
          settled: true,
          error: detail,
          authBlocked: isAuthError || state.authBlocked,
        }
        console.warn('[Wework] Failed to read remote device model catalog', {
          deviceId,
          code: detail.code ?? null,
          error,
        })
        notify()
      })
      .finally(() => {
        if (revision !== requestRevision) return
        requestPromise = null
        if (reconnected && listeners.size && failedColdRead()) return loadCatalog(true)
      })
    requestPromise = run
    if (forceRefresh && changed) notify()
    return run
  }

  const failedColdRead = () =>
    !requestPromise && state.error && !state.authBlocked && !state.models.length

  return {
    getState: () => state,
    hasListeners: () => listeners.size > 0,
    reconnect() {
      if (!listeners.size) return
      if (requestPromise) {
        // The previous connection's response can arrive after the device returns.
        reconnected = true
        return
      }
      if (failedColdRead()) void loadCatalog(true)
    },
    refresh(options?: { invalidate?: boolean }) {
      if (options?.invalidate) {
        requestRevision += 1
        requestPromise = null
        state = {
          models: [],
          providerInstances: undefined,
          loading: false,
          settled: false,
          error: null,
          authBlocked: state.authBlocked,
        }
      }
      return loadCatalog(true)
    },
    loadIfNeeded() {
      return state.settled ? Promise.resolve() : loadCatalog(false)
    },
    subscribe(listener: () => void): () => void {
      if (!observing && failedColdRead()) state = { ...state, settled: false }
      observing = true
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          // A synchronous React resubscription is still the same consumer session.
          queueMicrotask(() => {
            if (!listeners.size) observing = false
          })
        }
      }
    },
  }
}

export type RemoteDeviceCatalogEntry = ReturnType<typeof createRemoteDeviceCatalogEntry>

/** Bounded cache of remote/cloud device runner catalogs keyed by canonical device ID. */
export function createRemoteDeviceCatalogRegistry(
  readCatalog: (deviceId: string) => Promise<RemoteRunnerCatalogPayload>
) {
  const entries = new Map<string, RemoteDeviceCatalogEntry>()

  const evictOverflow = (protectedDeviceId?: string) => {
    if (entries.size <= MAX_CACHED_REMOTE_DEVICES) return
    for (const [key, entry] of entries) {
      if (key !== protectedDeviceId && !entry.hasListeners()) {
        entries.delete(key)
        if (entries.size <= MAX_CACHED_REMOTE_DEVICES) return
      }
    }
    for (const key of entries.keys()) {
      if (key !== protectedDeviceId) {
        entries.delete(key)
        if (entries.size <= MAX_CACHED_REMOTE_DEVICES) return
      }
    }
  }

  const getOrCreate = (deviceId: string): RemoteDeviceCatalogEntry => {
    const existing = entries.get(deviceId)
    if (existing) {
      // Refresh LRU position.
      entries.delete(deviceId)
      entries.set(deviceId, existing)
      return existing
    }
    const created = createRemoteDeviceCatalogEntry(deviceId, readCatalog)
    entries.set(deviceId, created)
    evictOverflow(deviceId)
    return created
  }

  return {
    getOrCreate,
    deviceIds: () => Array.from(entries.keys()),
    get: (deviceId: string) => entries.get(deviceId),
    size: () => entries.size,
    refresh(deviceId?: string | null, invalidate = false) {
      if (deviceId) {
        entries.get(deviceId)?.refresh({ invalidate })
        return
      }
      entries.forEach(entry => {
        if (entry.hasListeners()) void entry.refresh({ invalidate })
      })
    },
  }
}
