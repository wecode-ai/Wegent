import {
  requirePrimaryRuntimeLifecycleService,
  requiresRuntimeExecutorWarmup,
} from '@/providers/runtimeLifecycle'
import type { DeviceInfo } from '@/types/api'
import type { RuntimeEvent as LocalExecutorEvent } from '@wegent/chat-core'
import { readRuntimeTranscript } from '@wegent/chat-core'
import {
  DshExecutorTransportError,
  describeDshExecutor,
  requestDshExecutor,
  subscribeDshExecutorEvents,
  type DshExecutorRequestOptions,
} from '@/api/dsh/executorTransport'
import { resolveLocalCodexProxyUrl } from './systemProxy'
import { createModelLoadingTrace, traceModelLoading } from '@/lib/model-loading-diagnostics'
import { gateRuntimeResponse } from '@/e2e/runtime-transport-gates'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { flushDesktopLocalStoragePersistence } from './localStoragePersistence'
import {
  hasNativeModelReference,
  isNativeModelRuntimeMethod,
} from '../../electron/src/host/model-interface-runtime'

export type UnlistenFn = () => void

export const LOCAL_EXECUTOR_COMMANDS = {
  codexHomeMigrationStatus: 'local_executor_codex_home_migration_status',
  copyDebugInfo: 'local_executor_copy_debug_info',
  ensure: 'local_executor_ensure_started',
  initializeBundledPluginMarketplace: 'local_executor_initialize_bundled_plugin_marketplace',
  status: 'local_executor_status',
  readLog: 'local_executor_read_log',
  request: 'local_executor_request',
  connectBackend: 'local_executor_connect_backend',
  disconnectBackend: 'local_executor_disconnect_backend',
} as const

export const LOCAL_EXECUTOR_EVENT = 'local-executor:event'

export interface LocalExecutorStatus {
  running: boolean
  ready?: boolean
  deviceId?: string
  deviceName?: string
  deviceRouteId?: string
  runtimeInstanceId?: string
  codexInitializeElapsedMs?: number
  version?: string
  runtimeFeatures?: DeviceInfo['runtime_features']
  error?: string
}

export interface LocalExecutorLog {
  path: string
  content: string
  truncated: boolean
  lineCount: number
  transport: 'stdio' | 'dsh-http'
  transportConnected: boolean
  processPids: number[]
  processPaths: string[]
  sidecarSource: string
  sidecarPath: string
  currentDir: string
  executorHome: string
  backendUrl: string | null
  socketUrl: string | null
  hasBackendAuthToken: boolean
  pendingRequestCount: number
  status: LocalExecutorStatus
}

export type { RuntimeEvent as LocalExecutorEvent } from '@wegent/chat-core'

export interface LocalExecutorBackendConnection {
  backendUrl: string
  socketBaseUrl: string
  authToken: string
  runtimeAuthToken?: string | null
  authenticatedUserId?: number
  authenticatedUserName?: string
  deviceType: 'app' | 'remote'
}

interface LocalExecutorBackendStatus {
  configured: boolean
  connected: boolean
  backend_url: string | null
  socket_url: string | null
}

export interface BundledPluginMarketplace {
  id: string
  path: string
  pluginCount: number
  defaultPluginNames?: string[]
  contentHash: string
}

let ensureLocalExecutorAvailablePromise: Promise<LocalExecutorStatus> | null = null
let scheduledLocalExecutorAvailability: Promise<LocalExecutorStatus> | null = null
let ensureLocalExecutorConfiguredPromise: Promise<LocalExecutorStatus> | null = null
let ensureLocalExecutorStartedPromise: Promise<LocalExecutorStatus> | null = null
let backendConnectionWrite: Promise<unknown> = Promise.resolve()
let localExecutorIdentityEpoch = 0
let availableLocalExecutorStatus: LocalExecutorStatus | null = null
let initializedLocalExecutorStatus: LocalExecutorStatus | null = null
let initializedBundledPluginMarketplace: BundledPluginMarketplace | null = null
let initializeBundledPluginMarketplacePromise: Promise<BundledPluginMarketplace> | null = null
let reconciledBundledPluginMarketplaceKey = ''
let reconcilingBundledPluginMarketplaceKey = ''
let reconcileBundledPluginMarketplacePromise: Promise<void> | null = null
export interface BundledPluginUpdateState {
  status: 'updating' | 'ready' | 'deferred' | 'failed'
  error?: string
}
const bundledPluginUpdates = new Map<string, BundledPluginUpdateState>()
const bundledPluginUpdateTasks = new Map<string, Promise<void>>()
let bundledPluginUpdatesIdle: Promise<void> | null = null
let resolvePluginUpdatesIdle: (() => void) | null = null
const pausedBundledPluginUpdates = new Set<string>()
const bundledPluginUpdateListeners = new Set<() => void>()
const bundledPluginInitialRetryMs = 2_000
const bundledPluginMaxRetryMs = 30_000
let bundledPluginRetryMs = bundledPluginInitialRetryMs
let bundledPluginRetryTimer: ReturnType<typeof setTimeout> | null = null
let bundledPluginUpdateEpoch = 0
export const BUNDLED_PLUGIN_UPDATED_EVENT = 'wework:local-plugin-skills-changed'

export function getBundledPluginUpdateState(name: string): BundledPluginUpdateState | undefined {
  return bundledPluginUpdates.get(name)
}

export function subscribeBundledPluginUpdates(listener: () => void): UnlistenFn {
  bundledPluginUpdateListeners.add(listener)
  return () => bundledPluginUpdateListeners.delete(listener)
}

function setBundledPluginUpdateState(name: string, state: BundledPluginUpdateState): void {
  bundledPluginUpdates.set(name, state)
  for (const listener of bundledPluginUpdateListeners) listener()
}

export async function withBundledPluginUpdatesPaused<T>(
  name: string,
  mutation: () => Promise<T>
): Promise<T> {
  const wasPaused = pausedBundledPluginUpdates.has(name)
  const previousState = bundledPluginUpdates.get(name)
  pausedBundledPluginUpdates.add(name)
  bundledPluginUpdates.delete(name)
  for (const listener of bundledPluginUpdateListeners) listener()
  // Let any admitted file mutation finish before deleting its cache/configuration.
  await bundledPluginUpdateTasks.get(name)?.catch(() => undefined)
  try {
    return await mutation()
  } catch (error) {
    if (!wasPaused) {
      pausedBundledPluginUpdates.delete(name)
      if (previousState) {
        setBundledPluginUpdateState(name, { status: 'deferred' })
        scheduleDeferredBundledPlugins()
      }
    }
    throw error
  }
}

export function resumeBundledPluginUpdates(name: string): void {
  if (!pausedBundledPluginUpdates.delete(name)) return
  bundledPluginUpdates.delete(name)
  for (const listener of bundledPluginUpdateListeners) listener()
}

async function synchronizeBundledPlugin(
  name: string,
  marketplace: BundledPluginMarketplace
): Promise<void> {
  if (pausedBundledPluginUpdates.has(name)) return
  const pending = bundledPluginUpdateTasks.get(name)
  if (pending) return pending
  const epoch = bundledPluginUpdateEpoch
  setBundledPluginUpdateState(name, { status: 'updating' })
  const lifecycle = requirePrimaryRuntimeLifecycleService()
  const task = lifecycle
    .syncBundledPlugin(requestLocalExecutor, {
      pluginName: name,
      marketplacePath: bundledMarketplaceManifestPath(marketplace.path),
    })
    .then(result => {
      if (epoch !== bundledPluginUpdateEpoch || pausedBundledPluginUpdates.has(name)) return
      setBundledPluginUpdateState(name, { status: result.status })
      if (result.status === 'deferred') scheduleDeferredBundledPlugins()
      if (result.updated) window.dispatchEvent(new Event(BUNDLED_PLUGIN_UPDATED_EVENT))
    })
    .catch((error: unknown) => {
      if (epoch === bundledPluginUpdateEpoch && !pausedBundledPluginUpdates.has(name)) {
        setBundledPluginUpdateState(name, {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        })
      }
      throw error
    })
    .finally(() => finishBundledPluginUpdates([name], task))
  bundledPluginUpdateTasks.set(name, task)
  return task
}

function finishBundledPluginUpdates(names: string[], task: Promise<void>): void {
  for (const name of names) {
    if (bundledPluginUpdateTasks.get(name) === task) bundledPluginUpdateTasks.delete(name)
  }
  if (bundledPluginUpdateTasks.size) return
  notifyBundledPluginUpdatesIdle()
  if (!hasDeferredBundledPlugins()) bundledPluginRetryMs = bundledPluginInitialRetryMs
}

function notifyBundledPluginUpdatesIdle(): void {
  resolvePluginUpdatesIdle?.()
  resolvePluginUpdatesIdle = null
  bundledPluginUpdatesIdle = null
}

function hasDeferredBundledPlugins(): boolean {
  return [...bundledPluginUpdates.values()].some(state => state.status === 'deferred')
}

async function synchronizeBundledPluginBatch(
  requestedNames: string[],
  marketplace: BundledPluginMarketplace
): Promise<void> {
  const names = requestedNames.filter(
    name => !pausedBundledPluginUpdates.has(name) && !bundledPluginUpdateTasks.has(name)
  )
  if (names.length === 0) return
  if (names.length === 1) return synchronizeBundledPlugin(names[0], marketplace)
  const epoch = bundledPluginUpdateEpoch
  const canPublish = (name: string) =>
    epoch === bundledPluginUpdateEpoch && !pausedBundledPluginUpdates.has(name)
  const task = Promise.resolve()
    .then(() => {
      if (epoch !== bundledPluginUpdateEpoch) return []
      return requirePrimaryRuntimeLifecycleService().syncBundledPluginBatch(requestLocalExecutor, {
        pluginNames: names,
        marketplacePath: bundledMarketplaceManifestPath(marketplace.path),
      })
    })
    .then(results => {
      const byName = new Map(results.map(result => [result.name, result]))
      let updated = false
      for (const name of names) {
        if (!canPublish(name)) continue
        const result = byName.get(name)
        setBundledPluginUpdateState(
          name,
          result
            ? { status: result.status, ...(result.error && { error: result.error }) }
            : { status: 'failed', error: 'Executor did not return a bundled plugin update result' }
        )
        updated ||= result?.updated === true
      }
      scheduleDeferredBundledPlugins()
      if (updated) window.dispatchEvent(new Event(BUNDLED_PLUGIN_UPDATED_EVENT))
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      for (const name of names) {
        if (canPublish(name))
          setBundledPluginUpdateState(name, { status: 'failed', error: message })
      }
      throw error
    })
    .finally(() => finishBundledPluginUpdates(names, task))
  for (const name of names) bundledPluginUpdateTasks.set(name, task)
  for (const name of names) setBundledPluginUpdateState(name, { status: 'updating' })
  return task
}

function scheduleDeferredBundledPlugins(): void {
  if (bundledPluginRetryTimer || !hasDeferredBundledPlugins()) return
  bundledPluginRetryTimer = setTimeout(() => {
    bundledPluginRetryTimer = null
    const marketplace = initializedBundledPluginMarketplace
    if (!marketplace) return
    bundledPluginRetryMs = Math.min(bundledPluginRetryMs * 2, bundledPluginMaxRetryMs)
    const pending = [...bundledPluginUpdates].flatMap(([name, state]) =>
      state.status === 'deferred' ? [name] : []
    )
    void synchronizeBundledPluginBatch(pending, marketplace).catch(error =>
      console.warn('[local-ipc] bundled plugin update failed', error)
    )
  }, bundledPluginRetryMs)
}
let nextLocalExecutorRequestFailure: {
  method: string
  message: string
  resolve: () => void
} | null = null

type LocalExecutorRequestHold = {
  matches?: (params: Record<string, unknown>) => boolean
  method: string
  phase: 'before-dispatch' | 'after-response'
  maxHeldCount: number
  heldCount: number
  completedCount: number
  enteredWaiters: Array<() => void>
  releaseWaiters: Array<() => void>
  released: boolean
}

let localExecutorRequestHold: LocalExecutorRequestHold | null = null

function isLocalExecutorE2EMode(): boolean {
  return import.meta.env.MODE === 'e2e' || import.meta.env.VITE_WEWORK_E2E === 'true'
}

export function failNextLocalExecutorRequestForE2E(method: string, message: string): Promise<void> {
  if (!isLocalExecutorE2EMode()) {
    throw new Error('Local executor request failure injection is only available in E2E mode')
  }
  return new Promise(resolve => {
    nextLocalExecutorRequestFailure = { method, message, resolve }
  })
}

/**
 * Holds E2E requests either before dispatch or after the real executor replied.
 * The caller observes the response only after the ordering gate opens.
 */
export function holdLocalExecutorRequestsForE2E(
  method: string,
  phase: LocalExecutorRequestHold['phase'] = 'after-response',
  maxHeldCount = Number.POSITIVE_INFINITY,
  matches?: LocalExecutorRequestHold['matches']
): void {
  if (!isLocalExecutorE2EMode()) {
    throw new Error('Local executor request holds are only available in E2E mode')
  }
  localExecutorRequestHold = {
    matches,
    method,
    phase,
    maxHeldCount,
    heldCount: 0,
    completedCount: 0,
    enteredWaiters: [],
    releaseWaiters: [],
    released: false,
  }
}

export function awaitLocalExecutorRequestHoldForE2E(): Promise<number> {
  const hold = localExecutorRequestHold
  if (!hold) return Promise.resolve(0)
  if (hold.heldCount > 0 || hold.released) return Promise.resolve(hold.heldCount)
  return new Promise(resolve => {
    hold.enteredWaiters.push(() => resolve(hold.heldCount))
  })
}

export function releaseLocalExecutorRequestHoldForE2E(): boolean {
  const hold = localExecutorRequestHold
  if (!hold || hold.released) return false
  hold.released = true
  for (const release of hold.releaseWaiters.splice(0)) release()
  return true
}

export function getLocalExecutorRequestHoldSnapshotForE2E(): {
  method: string
  phase: LocalExecutorRequestHold['phase']
  heldCount: number
  completedCount: number
  released: boolean
} | null {
  const hold = localExecutorRequestHold
  if (!hold) return null
  return {
    method: hold.method,
    phase: hold.phase,
    heldCount: hold.heldCount,
    completedCount: hold.completedCount,
    released: hold.released,
  }
}

function isExecutorHealthy(status: LocalExecutorStatus): boolean {
  return status.running && status.ready !== false && !status.error
}

function ensureLocalExecutorIdentityUnchanged(epoch: number): void {
  if (epoch !== localExecutorIdentityEpoch) {
    throw new DshExecutorTransportError(
      'protocol_mismatch',
      'Executor identity was revoked while checking executor readiness'
    )
  }
}

function markLocalExecutorUnavailable(cause: unknown): void {
  if (cause instanceof DshExecutorTransportError && cause.code === 'protocol_mismatch') {
    localExecutorIdentityEpoch += 1
    availableLocalExecutorStatus = null
  } else if (availableLocalExecutorStatus) {
    availableLocalExecutorStatus = {
      ...availableLocalExecutorStatus,
      running: false,
      ready: false,
      error: cause instanceof Error ? cause.message : String(cause),
    }
  }
  ensureLocalExecutorConfiguredPromise = null
  initializedLocalExecutorStatus = null
}

function normalizedMarketplacePath(path: string | null | undefined): string {
  return (path ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
}

function bundledMarketplaceManifestPath(path: string): string {
  return `${normalizedMarketplacePath(path)}/.agents/plugins/marketplace.json`
}

async function reconcileBundledPluginMarketplace(
  marketplace: BundledPluginMarketplace,
  runtimeInstanceId: string | undefined
): Promise<void> {
  const reconciliationKey = [
    runtimeInstanceId || 'current-runtime',
    normalizedMarketplacePath(marketplace.path),
    marketplace.contentHash,
  ].join(':')
  if (reconciledBundledPluginMarketplaceKey === reconciliationKey) return
  const epoch = bundledPluginUpdateEpoch
  const reconciled = await requirePrimaryRuntimeLifecycleService().reconcileBundledMarketplace(
    requestLocalExecutor,
    {
      marketplaceId: marketplace.id,
      source: marketplace.path,
    }
  )
  if (epoch !== bundledPluginUpdateEpoch) return
  if (reconciled.marketplaceName !== marketplace.id) {
    throw new Error(
      `Bundled plugin marketplace resolved to ${reconciled.marketplaceName || 'an unknown name'}`
    )
  }
  // Use one background lane so workbench reads can proceed during startup.
  void synchronizeBundledPluginBatch(marketplace.defaultPluginNames ?? [], marketplace).catch(
    error => {
      console.warn('[local-ipc] bundled plugin updates failed', error)
    }
  )
  reconciledBundledPluginMarketplaceKey = reconciliationKey
}

// Only conflicting edits need to wait for registration and active plugin writes.
export async function waitForBundledPluginConfiguration(): Promise<void> {
  await Promise.allSettled([reconcileBundledPluginMarketplacePromise])
  if (!bundledPluginUpdateTasks.size) return
  bundledPluginUpdatesIdle ??= new Promise<void>(resolve => {
    resolvePluginUpdatesIdle = resolve
  })
  return bundledPluginUpdatesIdle
}

export async function maintainBundledPluginMarketplace(): Promise<void> {
  const marketplace = await initializeBundledPluginMarketplace()
  const executor = await ensureLocalExecutorConfigured()
  await registerBundledPluginMarketplace(marketplace, executor)
}

export async function ensureBundledPluginMarketplaceRegistered(): Promise<void> {
  const marketplace = initializedBundledPluginMarketplace
  const status = initializedLocalExecutorStatus
  if (marketplace && status) await registerBundledPluginMarketplace(marketplace, status)
}

async function registerBundledPluginMarketplace(
  marketplace: BundledPluginMarketplace,
  status: LocalExecutorStatus
): Promise<void> {
  const lifecycle = requirePrimaryRuntimeLifecycleService()
  if (!isExecutorHealthy(status) || !lifecycle.isRuntimeFeatureAvailable(status.runtimeFeatures))
    return
  const reconciliationKey = [
    status.runtimeInstanceId || 'current-runtime',
    normalizedMarketplacePath(marketplace.path),
    marketplace.contentHash,
  ].join(':')
  if (
    reconciledBundledPluginMarketplaceKey === reconciliationKey ||
    (reconcilingBundledPluginMarketplaceKey === reconciliationKey &&
      reconcileBundledPluginMarketplacePromise)
  ) {
    return reconcileBundledPluginMarketplacePromise ?? Promise.resolve()
  }

  reconcilingBundledPluginMarketplaceKey = reconciliationKey
  const reconciliation = reconcileBundledPluginMarketplace(
    marketplace,
    status.runtimeInstanceId
  ).finally(() => {
    if (reconcileBundledPluginMarketplacePromise === reconciliation) {
      reconcileBundledPluginMarketplacePromise = null
      reconcilingBundledPluginMarketplaceKey = ''
    }
  })
  reconcileBundledPluginMarketplacePromise = reconciliation
  return reconciliation
}

export async function ensureBundledPluginInstalled(pluginName: string): Promise<void> {
  const normalizedPluginName = pluginName.trim()
  if (!normalizedPluginName) throw new Error('Bundled plugin name is required')
  await ensureLocalExecutorStarted()
  const marketplace =
    initializedBundledPluginMarketplace ?? (await initializeBundledPluginMarketplace())
  if (!marketplace?.defaultPluginNames?.includes(normalizedPluginName)) {
    throw new Error(`Bundled plugin ${normalizedPluginName} is not installed by default`)
  }
  await ensureBundledPluginMarketplaceRegistered()
  if (pausedBundledPluginUpdates.has(normalizedPluginName)) {
    throw new DshExecutorTransportError(
      'bundled_plugin_uninstalled',
      'Codex plugin is not installed'
    )
  }
  const current = bundledPluginUpdates.get(normalizedPluginName)?.status
  if (current !== 'ready') {
    await synchronizeBundledPlugin(normalizedPluginName, marketplace)
  }
  if (pausedBundledPluginUpdates.has(normalizedPluginName)) {
    throw new DshExecutorTransportError(
      'bundled_plugin_uninstalled',
      'Codex plugin is not installed'
    )
  }
  const result = bundledPluginUpdates.get(normalizedPluginName)
  if (result?.status === 'failed') {
    throw new DshExecutorTransportError(
      'bundled_plugin_update_failed',
      result.error ?? 'Bundled plugin update failed'
    )
  }
  if (result?.status !== 'ready') {
    throw new DshExecutorTransportError(
      'bundled_plugin_update_deferred',
      'Bundled plugin update is waiting for active work to finish'
    )
  }
}

export function getInitializedBundledPluginMarketplace(): BundledPluginMarketplace | null {
  return initializedBundledPluginMarketplace
}

/** Stable Executor-home identity used by local state and caches. */
export function getKnownLocalExecutorDeviceId(): string | null {
  return (
    initializedLocalExecutorStatus?.deviceId?.trim() ||
    availableLocalExecutorStatus?.deviceId?.trim() ||
    null
  )
}

export function getKnownLocalExecutorRuntimeInstanceId(): string | null {
  return (
    initializedLocalExecutorStatus?.runtimeInstanceId ||
    availableLocalExecutorStatus?.runtimeInstanceId ||
    null
  )
}

export function ensureLocalExecutorAvailable(
  options: { refresh?: boolean } = {}
): Promise<LocalExecutorStatus> {
  if (
    !options.refresh &&
    availableLocalExecutorStatus &&
    isExecutorHealthy(availableLocalExecutorStatus)
  ) {
    return Promise.resolve(availableLocalExecutorStatus)
  }
  // A fresh read may join only before dispatch, so post-operation identity
  // checks never reuse a description requested before the operation completed.
  if (options.refresh && scheduledLocalExecutorAvailability) {
    return scheduledLocalExecutorAvailability
  }
  if (options.refresh || !ensureLocalExecutorAvailablePromise) {
    const epoch = localExecutorIdentityEpoch
    const availability = Promise.resolve()
      .then(() => {
        if (scheduledLocalExecutorAvailability === availability)
          scheduledLocalExecutorAvailability = null
        ensureLocalExecutorIdentityUnchanged(epoch)
        return describeDshExecutor()
      })
      .then(description => {
        ensureLocalExecutorIdentityUnchanged(epoch)
        if (
          availableLocalExecutorStatus &&
          (availableLocalExecutorStatus.runtimeInstanceId !== description.runtime_instance_id ||
            availableLocalExecutorStatus.deviceId !== description.device_id)
        ) {
          localExecutorIdentityEpoch += 1
          ensureLocalExecutorConfiguredPromise = null
          initializedLocalExecutorStatus = null
          ensureLocalExecutorStartedPromise = null
        }
        const status: LocalExecutorStatus = {
          running: true,
          ready: true,
          deviceId: description.device_id,
          deviceName:
            typeof description.device_name === 'string'
              ? description.device_name.trim() || undefined
              : undefined,
          deviceRouteId: description.device_route_id?.trim() || undefined,
          runtimeInstanceId: description.runtime_instance_id,
          version: description.version,
          runtimeFeatures: description.runtime_features,
        }
        availableLocalExecutorStatus = status
        return status
      })
      .catch((cause: unknown) => {
        if (epoch === localExecutorIdentityEpoch) markLocalExecutorUnavailable(cause)
        throw cause
      })
      .finally(() => {
        if (ensureLocalExecutorAvailablePromise === availability)
          ensureLocalExecutorAvailablePromise = null
      })
    ensureLocalExecutorAvailablePromise = availability
    scheduledLocalExecutorAvailability = availability
  }
  return ensureLocalExecutorAvailablePromise
}

export function initializeBundledPluginMarketplace(): Promise<BundledPluginMarketplace> {
  if (initializedBundledPluginMarketplace) {
    return Promise.resolve(initializedBundledPluginMarketplace)
  }
  if (!initializeBundledPluginMarketplacePromise) {
    const epoch = bundledPluginUpdateEpoch
    const initialization = ensureLocalExecutorAvailable()
      .then(() =>
        requestDshExecutor<BundledPluginMarketplace>(
          'executor.plugins.initialize_bundled_marketplace'
        )
      )
      .then(marketplace => {
        if (epoch !== bundledPluginUpdateEpoch) {
          throw new DshExecutorTransportError(
            'bundled_plugin_runtime_changed',
            'Executor changed while preparing bundled plugins'
          )
        }
        initializedBundledPluginMarketplace = marketplace
        return marketplace
      })
      .finally(() => {
        if (initializeBundledPluginMarketplacePromise === initialization)
          initializeBundledPluginMarketplacePromise = null
      })
    initializeBundledPluginMarketplacePromise = initialization
  }
  return initializeBundledPluginMarketplacePromise
}

export function ensureLocalExecutorConfigured(traceId?: string): Promise<LocalExecutorStatus> {
  if (!ensureLocalExecutorConfiguredPromise) {
    const epoch = localExecutorIdentityEpoch
    const configurationTraceId = traceId ?? createModelLoadingTrace()
    const configuration = (async () => {
      const available = await traceModelLoading(
        configurationTraceId,
        'executor.available',
        ensureLocalExecutorAvailable
      )
      const lifecycle = requirePrimaryRuntimeLifecycleService()
      if (!lifecycle.isRuntimeFeatureAvailable(available.runtimeFeatures)) return available
      const proxyUrl = await traceModelLoading(
        configurationTraceId,
        'executor.proxy',
        resolveLocalCodexProxyUrl
      )
      await traceModelLoading(configurationTraceId, 'executor.runtime_config', () =>
        lifecycle.updateRuntimeConfig(requestDshExecutor, { proxyUrl })
      )
      ensureLocalExecutorIdentityUnchanged(epoch)
      return available
    })().then(
      available => {
        const lifecycle = requirePrimaryRuntimeLifecycleService()
        if (
          !lifecycle.isRuntimeFeatureAvailable(available.runtimeFeatures) &&
          ensureLocalExecutorConfiguredPromise === configuration
        ) {
          ensureLocalExecutorConfiguredPromise = null
        }
        return available
      },
      (cause: unknown) => {
        if (ensureLocalExecutorConfiguredPromise === configuration)
          ensureLocalExecutorConfiguredPromise = null
        throw cause
      }
    )
    ensureLocalExecutorConfiguredPromise = configuration
  }
  return ensureLocalExecutorConfiguredPromise
}

/** Re-push runtime configuration after the Executor restarts in place with the same identity. */
export function reconfigureLocalExecutor(): Promise<LocalExecutorStatus> {
  ensureLocalExecutorConfiguredPromise = null
  initializedLocalExecutorStatus = null
  ensureLocalExecutorStartedPromise = null
  return ensureLocalExecutorConfigured()
}

export function ensureLocalExecutorStarted(): Promise<LocalExecutorStatus> {
  if (initializedLocalExecutorStatus && isExecutorHealthy(initializedLocalExecutorStatus)) {
    return Promise.resolve(initializedLocalExecutorStatus)
  }
  if (!ensureLocalExecutorStartedPromise) {
    const epoch = localExecutorIdentityEpoch
    const traceId = createModelLoadingTrace()
    const startup = (async () => {
      const available = await ensureLocalExecutorConfigured(traceId)
      const lifecycle = requirePrimaryRuntimeLifecycleService()
      if (!lifecycle.isRuntimeFeatureAvailable(available.runtimeFeatures)) {
        throw new DshExecutorTransportError(
          lifecycle.unavailableErrorCode,
          lifecycle.unavailableErrorMessage
        )
      }
      const codexStartup = await traceModelLoading(traceId, 'executor.codex_start', () =>
        lifecycle.ensureRuntimeStarted(requestDshExecutor)
      )
      ensureLocalExecutorIdentityUnchanged(epoch)
      const status: LocalExecutorStatus = {
        ...available,
        ready: codexStartup.ready,
        codexInitializeElapsedMs: codexStartup.initializeElapsedMs,
      }
      initializedLocalExecutorStatus = status
      availableLocalExecutorStatus = status
      // Bundled default plugins must reach the Codex plugins cache even when no
      // renderer ever opens the app/plugin catalog (e.g. isolated plugin
      // development instances). Reconcile is local-only: it reads the bundled
      // marketplace from disk and never contacts GitHub.
      void initializeBundledPluginMarketplace()
        .then(() => ensureBundledPluginMarketplaceRegistered())
        .catch(error => {
          console.warn('[local-ipc] bundled plugin marketplace reconcile failed', error)
        })
      return status
    })().finally(() => {
      if (ensureLocalExecutorStartedPromise === startup) ensureLocalExecutorStartedPromise = null
    })
    ensureLocalExecutorStartedPromise = startup
  }

  return ensureLocalExecutorStartedPromise
}

export function resetLocalExecutorStateForTests(): void {
  backendConnectionWrite = Promise.resolve()
  localExecutorIdentityEpoch += 1
  bundledPluginUpdateEpoch += 1
  bundledPluginRetryMs = bundledPluginInitialRetryMs
  if (bundledPluginRetryTimer) clearTimeout(bundledPluginRetryTimer)
  bundledPluginRetryTimer = null
  bundledPluginUpdates.clear()
  bundledPluginUpdateTasks.clear()
  notifyBundledPluginUpdatesIdle()
  pausedBundledPluginUpdates.clear()
  ensureLocalExecutorAvailablePromise = null
  scheduledLocalExecutorAvailability = null
  ensureLocalExecutorConfiguredPromise = null
  ensureLocalExecutorStartedPromise = null
  availableLocalExecutorStatus = null
  initializedLocalExecutorStatus = null
  initializedBundledPluginMarketplace = null
  initializeBundledPluginMarketplacePromise = null
  reconciledBundledPluginMarketplaceKey = ''
  reconcilingBundledPluginMarketplaceKey = ''
  reconcileBundledPluginMarketplacePromise = null
  localExecutorRequestHold = null
  nextLocalExecutorRequestFailure = null
}

export function getLocalExecutorStatus(): Promise<LocalExecutorStatus> {
  return ensureLocalExecutorAvailable().catch((cause: unknown) => {
    if (availableLocalExecutorStatus) return availableLocalExecutorStatus
    throw cause
  })
}

export async function readLocalExecutorLog(): Promise<LocalExecutorLog> {
  const [status, backendStatus] = await Promise.all([
    ensureLocalExecutorAvailable(),
    requestDshExecutor<LocalExecutorBackendStatus>('executor.backend.status', {}),
  ])
  return {
    path: 'Electron managed executor log',
    content: 'Executor diagnostics are managed by the Electron runtime.',
    truncated: false,
    lineCount: 1,
    transport: 'dsh-http',
    transportConnected: true,
    processPids: [],
    processPaths: [],
    sidecarSource: 'electron-managed',
    sidecarPath: '',
    currentDir: '',
    executorHome: '',
    backendUrl: backendStatus.backend_url,
    socketUrl: backendStatus.socket_url,
    hasBackendAuthToken: backendStatus.configured,
    pendingRequestCount: 0,
    status,
  }
}

export function copyLocalExecutorDebugInfo(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text)
  }
  return Promise.reject(new Error('Clipboard API is unavailable'))
}

export function connectLocalExecutorToBackend(
  connection: LocalExecutorBackendConnection
): Promise<LocalExecutorStatus> {
  return configureLocalExecutorBackend({
    backend_url: connection.backendUrl,
    socket_url: connection.socketBaseUrl,
    auth_token: connection.authToken,
    runtime_auth_token: connection.runtimeAuthToken ?? null,
    ...(connection.authenticatedUserId === undefined
      ? {}
      : { authenticated_user_id: connection.authenticatedUserId }),
    ...(connection.authenticatedUserName
      ? { authenticated_user_name: connection.authenticatedUserName }
      : {}),
    device_type: connection.deviceType,
  })
}

export function disconnectLocalExecutorFromBackend(offlinePluginScope?: {
  backendUrl: string
  userId: number
}): Promise<LocalExecutorStatus> {
  return configureLocalExecutorBackend(
    offlinePluginScope ? { offline_plugin_scope: offlinePluginScope } : {}
  )
}

function configureLocalExecutorBackend(
  params: Record<string, unknown>
): Promise<LocalExecutorStatus> {
  // Backend configuration is one mutable host resource; admit writes in caller order.
  const write = () => requestDshExecutor('executor.backend.configure', params)
  const pending = backendConnectionWrite.then(write, write)
  backendConnectionWrite = pending
  return pending.then(() => ensureLocalExecutorAvailable())
}

export function requestLocalExecutor<T = unknown>(
  method: string,
  params: Record<string, unknown> = {},
  _deviceId?: string,
  requestOptions?: DshExecutorRequestOptions
): Promise<T> {
  const dispatch = async (): Promise<T> => {
    const address = params.address as { runtime?: unknown } | null | undefined
    const runtime =
      typeof (params.runtime ?? address?.runtime) === 'string'
        ? String(params.runtime ?? address?.runtime)
        : undefined
    const needsExecutorWarmup = requiresRuntimeExecutorWarmup(runtime)
    if (
      needsExecutorWarmup &&
      (method === 'runtime.tasks.transcript' ||
        method === 'runtime.tasks.transcript.search' ||
        method.startsWith('runtime.tasks.goal.'))
    ) {
      await ensureLocalExecutorConfigured()
    }
    if (nextLocalExecutorRequestFailure?.method === method) {
      const failure = nextLocalExecutorRequestFailure
      nextLocalExecutorRequestFailure = null
      failure.resolve()
      return Promise.reject(new Error(failure.message))
    }
    const send = async (query: Record<string, unknown>, signal = requestOptions?.signal) => {
      if (isNativeModelRuntimeMethod(method) && hasNativeModelReference(query)) {
        await flushDesktopLocalStoragePersistence()
        signal?.throwIfAborted()
        return invokeDesktopHost<T>('modelConfiguration.requestRuntime', { method, params: query })
      }
      return requestOptions || signal
        ? requestDshExecutor<T>(method, query, { ...requestOptions, signal })
        : requestDshExecutor<T>(method, query)
    }
    const request =
      method === 'runtime.tasks.transcript' && params.transcriptProtocolVersion === undefined
        ? readRuntimeTranscript<T>(params, send, { signal: requestOptions?.signal })
        : send(params)
    const delivery = isLocalExecutorE2EMode()
      ? request.then(result => gateRuntimeResponse(method, params, result))
      : request
    return delivery.catch((cause: unknown) => {
      const signal = requestOptions?.signal
      const cancelledTranscriptRead =
        method === 'runtime.tasks.transcript' &&
        signal?.aborted &&
        (cause === signal.reason ||
          (typeof cause === 'object' &&
            cause !== null &&
            'name' in cause &&
            cause.name === 'AbortError'))
      if (!cancelledTranscriptRead && isExecutorTransportFailure(cause)) {
        bundledPluginUpdateEpoch += 1
        bundledPluginUpdateTasks.clear()
        notifyBundledPluginUpdatesIdle()
        bundledPluginUpdates.clear()
        markLocalExecutorUnavailable(cause)
        initializedBundledPluginMarketplace = null
        initializeBundledPluginMarketplacePromise = null
        reconciledBundledPluginMarketplaceKey = ''
      }
      console.error(
        '[local-ipc] request failed',
        JSON.stringify({
          method,
          paramsKeys: Object.keys(params ?? {}),
          error: String(cause),
          message: (cause as { message?: unknown } | null)?.message ?? null,
          stack: (cause as { stack?: unknown } | null)?.stack ?? null,
        })
      )
      throw cause
    })
  }
  const hold = localExecutorRequestHold
  if (
    !hold ||
    hold.method !== method ||
    hold.released ||
    hold.heldCount >= hold.maxHeldCount ||
    (hold.matches && !hold.matches(params))
  ) {
    return dispatch()
  }
  const enterHold = () => {
    hold.heldCount += 1
    for (const notify of hold.enteredWaiters.splice(0)) notify()
    if (hold.released) return Promise.resolve()
    return new Promise<void>(resolve => hold.releaseWaiters.push(resolve))
  }
  if (hold.phase === 'before-dispatch') {
    return enterHold()
      .then(dispatch)
      .finally(() => {
        hold.completedCount += 1
      })
  }
  return dispatch().then(async value => {
    if (hold.heldCount >= hold.maxHeldCount) return value
    await enterHold()
    hold.completedCount += 1
    return value
  })
}

function isExecutorTransportFailure(cause: unknown): boolean {
  if (!(cause instanceof DshExecutorTransportError)) return true
  if (['request_timeout', 'request_cancelled', 'runtime_read_busy'].includes(cause.code))
    return false
  return cause.retryable || cause.code === 'protocol_mismatch' || /^http_\d+$/.test(cause.code)
}

export function subscribeLocalExecutorEvents(
  handler: (event: LocalExecutorEvent) => void
): Promise<UnlistenFn> {
  return Promise.resolve(
    subscribeDshExecutorEvents(event => {
      handler({ event: event.event, payload: event.payload, sequence: event.sequence })
    })
  )
}
