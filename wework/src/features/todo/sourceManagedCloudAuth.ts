import {
  isPythonRuntimeUnavailableError,
  localConnectorAuthDisplayState,
  localConnectorAuthHealth,
  type LocalConnectorAuthResult,
  type LocalConnectorAuthTarget,
  type PluginConnectorAuthState,
} from '@/api/local/localConnectorAuth'
import type { ConnectionProviderDescriptor, StandInExecutorApi } from '@/api/standIn'
import { invalidateDeviceCatalog, providerPackageName } from './standInConnectionSettingsModel'

export type ManagedAuthHealthChecker = (
  target: LocalConnectorAuthTarget,
  options?: { bypassCache?: boolean; prepareRuntime?: boolean }
) => Promise<LocalConnectorAuthResult>

export type ManagedCloudAuthSnapshot =
  | {
      kind: 'managed'
      state: PluginConnectorAuthState
      actionScope: 'managed'
      accountId?: string | null
      connectionId?: string | null
    }
  | {
      kind: 'local'
      state: PluginConnectorAuthState
      actionScope: 'local'
    }
  | {
      kind: 'needs_local_prepare'
    }
  | {
      kind: 'needs_runtime_prepare'
    }
  | {
      kind: 'probe_failed'
      pythonUnavailable?: boolean
    }

export function isManagedCloudAuthInProgress(
  state: PluginConnectorAuthState | null | undefined
): state is 'refresh_required' | 'refreshing' | 'recovering' | 'waiting_source' {
  return (
    state === 'refresh_required' ||
    state === 'refreshing' ||
    state === 'recovering' ||
    state === 'waiting_source'
  )
}

function isMissingLocalPluginError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  return code === 'plugin_not_installed' || code === 'plugin_root_missing'
}

export function sameManagedAuthSnapshot(
  left: ManagedCloudAuthSnapshot | null,
  right: ManagedCloudAuthSnapshot | null
): boolean {
  if (left === right) return true
  if (!left || !right || left.kind !== right.kind) return false
  if (left.kind === 'needs_local_prepare' || left.kind === 'needs_runtime_prepare') return true
  if (left.kind === 'probe_failed' && right.kind === 'probe_failed') {
    return Boolean(left.pythonUnavailable) === Boolean(right.pythonUnavailable)
  }
  if (left.kind === 'local' && right.kind === 'local') {
    return left.state === right.state
  }
  if (left.kind === 'managed' && right.kind === 'managed') {
    return (
      left.state === right.state &&
      left.accountId === right.accountId &&
      left.connectionId === right.connectionId
    )
  }
  return false
}

const MAX_MANAGED_AUTH_CACHE_ENTRIES = 64
const managedAuthCacheByApi = new WeakMap<
  StandInExecutorApi,
  Map<string, ManagedCloudAuthSnapshot>
>()

function managedAuthCacheKey(
  deviceId: string,
  provider: Pick<ConnectionProviderDescriptor, 'id' | 'authTarget'>
): string | null {
  if (!provider.authTarget) return null
  return JSON.stringify([
    deviceId,
    provider.id,
    provider.authTarget.pluginKey,
    provider.authTarget.connectorSlug,
    provider.authTarget.marketplaceId ?? null,
  ])
}

export function readCachedManagedAuthState(
  api: StandInExecutorApi | undefined,
  deviceId: string,
  provider: Pick<ConnectionProviderDescriptor, 'id' | 'authTarget'>
): PluginConnectorAuthState | null {
  const cached = readCachedManagedAuth(api, deviceId, provider)
  return cached?.kind === 'managed' ? cached.state : null
}

export function readCachedManagedAuth(
  api: StandInExecutorApi | undefined,
  deviceId: string,
  provider: Pick<ConnectionProviderDescriptor, 'id' | 'authTarget'>
): ManagedCloudAuthSnapshot | null {
  if (!api) return null
  const key = managedAuthCacheKey(deviceId, provider)
  if (!key) return null
  return managedAuthCacheByApi.get(api)?.get(key) ?? null
}

export function writeCachedManagedAuth(
  api: StandInExecutorApi | undefined,
  deviceId: string,
  provider: Pick<ConnectionProviderDescriptor, 'id' | 'authTarget'>,
  snapshot: ManagedCloudAuthSnapshot | null
) {
  if (!api) return
  const key = managedAuthCacheKey(deviceId, provider)
  if (!key) return
  let cache = managedAuthCacheByApi.get(api)
  if (!snapshot || (snapshot.kind !== 'managed' && snapshot.kind !== 'local')) {
    cache?.delete(key)
    return
  }
  if (!cache) {
    cache = new Map()
    managedAuthCacheByApi.set(api, cache)
  }
  cache.delete(key)
  cache.set(key, snapshot)
  if (cache.size > MAX_MANAGED_AUTH_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

export function buildManagedAuthDialogTarget(
  target: NonNullable<ConnectionProviderDescriptor['authTarget']>,
  isRemote: boolean,
  managedAuth: ManagedCloudAuthSnapshot | null
): LocalConnectorAuthTarget {
  if (!isRemote) return target
  if (managedAuth?.kind === 'local') {
    return {
      ...target,
      purpose: 'local',
      actionScope: 'local',
    }
  }
  return {
    ...target,
    purpose: 'managed_recovery',
    actionScope: 'managed',
    ...(managedAuth?.kind === 'managed' && managedAuth.accountId
      ? { accountId: managedAuth.accountId }
      : {}),
    ...(managedAuth?.kind === 'managed' && managedAuth.connectionId
      ? { connectionId: managedAuth.connectionId }
      : {}),
  }
}

export function remoteAuthOpenDecision(
  snapshot: ManagedCloudAuthSnapshot | null,
  { requireResolved = false }: { requireResolved?: boolean } = {}
): 'open' | 'sync' | 'block' {
  if (!snapshot) return requireResolved ? 'block' : 'open'
  if (snapshot.kind === 'probe_failed') return 'block'
  if (snapshot.kind === 'needs_local_prepare' || snapshot.kind === 'needs_runtime_prepare') {
    return requireResolved ? 'block' : 'open'
  }
  if (snapshot.kind === 'managed') {
    if (snapshot.state === 'connected') return 'sync'
    return snapshot.state === 'local_only' || snapshot.state === 'disconnected' ? 'open' : 'block'
  }
  return snapshot.state === 'connected' || snapshot.state === 'disabled' ? 'block' : 'open'
}

function classifyManagedAuthHealth(health: LocalConnectorAuthResult): ManagedCloudAuthSnapshot {
  const displayState = localConnectorAuthDisplayState(health)
  if (displayState === null) return { kind: 'probe_failed' }
  if (health.actionScope === 'local') {
    return {
      kind: 'local',
      state: displayState,
      actionScope: 'local',
    }
  }
  return {
    kind: 'managed',
    state: displayState,
    actionScope: 'managed',
    accountId: health.accountId ?? null,
    connectionId: health.connectionId ?? null,
  }
}

export interface ManagedAuthProbeOptions {
  bypassCache?: boolean
  prepareRuntime?: boolean
  allowMissingLocalPlugin?: boolean
  allowDeferredRuntimePrepare?: boolean
  hasDependencies?: boolean
}

export async function probeSourceManagedAuth(
  authTarget: NonNullable<ConnectionProviderDescriptor['authTarget']>,
  checkManagedAuth: ManagedAuthHealthChecker = localConnectorAuthHealth,
  options: ManagedAuthProbeOptions = {}
): Promise<ManagedCloudAuthSnapshot> {
  const bypassCache = options.bypassCache ?? false
  const prepareRuntime = options.prepareRuntime ?? false
  const allowMissingLocalPlugin = options.allowMissingLocalPlugin ?? true
  const allowDeferredRuntimePrepare = options.allowDeferredRuntimePrepare ?? true
  const hasDependencies = options.hasDependencies ?? false
  const target: LocalConnectorAuthTarget = { ...authTarget, purpose: 'managed_recovery' }
  try {
    const health = await checkManagedAuth(target, { bypassCache, prepareRuntime })
    return classifyManagedAuthHealth(health)
  } catch (cause) {
    if (isPythonRuntimeUnavailableError(cause) && !prepareRuntime) {
      if (allowDeferredRuntimePrepare) {
        return { kind: 'needs_runtime_prepare' }
      }
      try {
        const prepared = await checkManagedAuth(target, { bypassCache: true, prepareRuntime: true })
        return classifyManagedAuthHealth(prepared)
      } catch (preparedCause) {
        return {
          kind: 'probe_failed',
          pythonUnavailable: isPythonRuntimeUnavailableError(preparedCause),
        }
      }
    }
    if (allowMissingLocalPlugin && hasDependencies && isMissingLocalPluginError(cause)) {
      return { kind: 'needs_local_prepare' }
    }
    return {
      kind: 'probe_failed',
      pythonUnavailable: isPythonRuntimeUnavailableError(cause),
    }
  }
}

export function shouldPrepareRuntimeForProbe(snapshot: ManagedCloudAuthSnapshot | null): boolean {
  return (
    snapshot?.kind === 'needs_runtime_prepare' ||
    (snapshot?.kind === 'probe_failed' && snapshot.pythonUnavailable === true)
  )
}

export function nextManagedAuthAfterSuccess(
  current: ManagedCloudAuthSnapshot | null,
  result?: LocalConnectorAuthResult
): ManagedCloudAuthSnapshot | null {
  const nextState = result ? localConnectorAuthDisplayState(result) : null
  if (nextState) {
    if (result?.actionScope === 'local' || current?.kind === 'local') {
      return {
        kind: 'local',
        state: nextState,
        actionScope: 'local',
      }
    }
    const currentManaged = current?.kind === 'managed' ? current : null
    return {
      kind: 'managed',
      state: nextState,
      actionScope: 'managed',
      accountId: result?.accountId ?? currentManaged?.accountId ?? null,
      connectionId: result?.connectionId ?? currentManaged?.connectionId ?? null,
    }
  }
  return current?.kind === 'managed' && current.state === 'local_only' ? null : current
}

async function fetchLocalProvider(
  api: StandInExecutorApi,
  localDeviceId: string,
  providerId: string
) {
  const localCatalog = await api.connectionProviders(localDeviceId, {
    providerId,
    catalogSource: 'device',
    checkAccounts: false,
  })
  const localProvider = localCatalog.items.find(item => item.id === providerId)
  if (!localProvider) {
    throw Object.assign(new Error('connection_unavailable'), { code: 'connection_unavailable' })
  }
  return localProvider
}

export async function prepareLocalRemoteDependencies(
  api: StandInExecutorApi,
  localDeviceId: string,
  providerId: string,
  isCurrent: () => boolean
): Promise<boolean> {
  let localProvider = await fetchLocalProvider(api, localDeviceId, providerId)
  if (!isCurrent()) return false
  if (
    localProvider.availability.status === 'plugin_disabled' ||
    localProvider.availability.status === 'plugin_unavailable'
  ) {
    const packageName = providerPackageName(localProvider)
    if (!packageName || !api.enableConnectionPlugin) {
      throw Object.assign(new Error('connection_unavailable'), {
        code: 'connection_unavailable',
      })
    }
    await api.enableConnectionPlugin(localDeviceId, providerId, packageName)
    invalidateDeviceCatalog(api, localDeviceId)
    if (!isCurrent()) return false
    localProvider = await fetchLocalProvider(api, localDeviceId, providerId)
    if (!isCurrent()) return false
  }
  const missing = localProvider.dependencies
    .filter(dependency => dependency.status === 'missing')
    .map(dependency => dependency.alias)
  if (missing.length) {
    await api.installConnectionDependencies(localDeviceId, providerId, missing)
    invalidateDeviceCatalog(api, localDeviceId)
    if (!isCurrent()) return false
    localProvider = await fetchLocalProvider(api, localDeviceId, providerId)
    if (!isCurrent()) return false
  }
  const disabledDependencies = localProvider.dependencies
    .filter(dependency => dependency.status === 'disabled')
    .map(dependency => dependency.alias)
  if (disabledDependencies.length) {
    if (!api.enableConnectionDependencies) {
      throw Object.assign(new Error('dependency_conflict'), { code: 'dependency_conflict' })
    }
    await api.enableConnectionDependencies(localDeviceId, providerId, disabledDependencies)
    invalidateDeviceCatalog(api, localDeviceId)
    if (!isCurrent()) return false
    localProvider = await fetchLocalProvider(api, localDeviceId, providerId)
    if (!isCurrent()) return false
  }
  const unreadyDependency = localProvider.dependencies.find(
    dependency => dependency.status !== 'ready'
  )
  if (
    unreadyDependency ||
    !['unchecked', 'ready', 'auth_required'].includes(localProvider.availability.status)
  ) {
    const code =
      localProvider.availability.code ??
      (unreadyDependency?.status === 'disabled'
        ? 'dependency_conflict'
        : unreadyDependency?.status === 'missing'
          ? 'dependency_not_ready'
          : 'connection_unavailable')
    throw Object.assign(new Error(code), { code })
  }
  return true
}
