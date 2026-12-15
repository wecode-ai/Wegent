import {
  isPythonRuntimeUnavailableError,
  localConnectorAuthDisplayState,
  localConnectorAuthHealth,
  type LocalConnectorAuthResult,
  type LocalConnectorAuthTarget,
  type PluginConnectorAuthState,
} from '@/api/local/localConnectorAuth'
import {
  STAND_IN_DINGTALK_PROVIDER,
  type StandInRole,
  type StandInSourceConnection,
} from '@/api/personalStandIn'
import type { StandInExecutorApi, ConnectionProviderDescriptor } from '@/api/standIn'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import type { ConnectionScopeRule } from './ConnectionScopeFields'
import { invalidateDeviceCatalog, providerPackageName } from './standInConnectionSettingsModel'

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

function sameManagedAuthSnapshot(
  left: ManagedCloudAuthSnapshot | null,
  right: ManagedCloudAuthSnapshot | null
): boolean {
  if (left === right) return true
  if (!left || !right || left.kind !== right.kind) return false
  if (left.kind === 'needs_local_prepare') return true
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

function readCachedManagedAuth(
  api: StandInExecutorApi | undefined,
  deviceId: string,
  provider: Pick<ConnectionProviderDescriptor, 'id' | 'authTarget'>
): ManagedCloudAuthSnapshot | null {
  if (!api) return null
  const key = managedAuthCacheKey(deviceId, provider)
  if (!key) return null
  return managedAuthCacheByApi.get(api)?.get(key) ?? null
}

function writeCachedManagedAuth(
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
export type SourceConnection = Pick<
  StandInSourceConnection,
  | 'id'
  | 'name'
  | 'kind'
  | 'profile'
  | 'accountId'
  | 'providerId'
  | 'scope'
  | 'collectionKey'
  | 'configurationSummary'
>

type Connection = SourceConnection
export interface SourceConnectionsInput {
  role: StandInRole
  provider: ConnectionProviderDescriptor
  api: StandInExecutorApi
  deviceId: string
  localDeviceId: string
  disabled: boolean
  onChange(role: StandInRole): void
  onReady?(): void | Promise<unknown>
  allResourcesLabel: string
  allMessagesLabel: string
  cliUnavailableLabel?: string
  checkManagedAuth?: (
    target: LocalConnectorAuthTarget,
    options?: { bypassCache?: boolean; prepareRuntime?: boolean }
  ) => Promise<LocalConnectorAuthResult>
  remoteSyncIntervalMs?: number
  remoteSyncMaxAttempts?: number
  remoteSyncTimeoutMs?: number
}

export function hasAllDingTalkMessages(rows: StandInSourceConnection[]) {
  const complete = rows.filter(row => row.scope === 'all' && !row.excludedResources?.length)
  return (
    complete.some(row => row.kind === 'group' && row.collectionKey === 'all-messages') &&
    complete.some(row => row.kind === 'direct')
  )
}

interface State {
  kind: string
  query: string
  results: Connection[]
  nextCursor: string | undefined
  busy: boolean
  error: { message: string; code?: unknown; source?: 'search' | 'prepare' } | null
  searched: boolean
  authOpen: boolean
  syncing: boolean
  preparingLocalAuth: boolean
  checkingManagedAuth: boolean
  managedAuth: ManagedCloudAuthSnapshot | null
}
const DEFAULT_REMOTE_SYNC_INTERVAL_MS = 2_000
const DEFAULT_REMOTE_SYNC_MAX_ATTEMPTS = 15
const DEFAULT_REMOTE_SYNC_TIMEOUT_MS = 30_000
const monotonicNow = () =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
/** Discovery and explicit selection share one provider/device/role authority. */
export function createSourceConnectionsModel(initial: SourceConnectionsInput) {
  const initialRemote = Boolean(initial.localDeviceId) && initial.deviceId !== initial.localDeviceId
  const initialManagedAuth =
    initialRemote && initial.provider.availability.status === 'auth_required'
      ? readCachedManagedAuth(initial.api, initial.deviceId, initial.provider)
      : null
  let input = initial
  let state: State = {
    kind: initial.provider.resourceKinds[0] ?? '',
    query: '',
    results: [],
    nextCursor: undefined,
    busy: false,
    error: null,
    searched: false,
    authOpen: false,
    syncing: false,
    preparingLocalAuth: false,
    checkingManagedAuth:
      initialRemote &&
      initial.provider.availability.status === 'auth_required' &&
      Boolean(initial.provider.authTarget) &&
      initialManagedAuth === null,
    managedAuth: initialManagedAuth,
  }
  let searchSequence = 0
  let syncGeneration = 0
  let managedAuthGeneration = 0
  let managedAuthInitialized = false
  let syncTimer: ReturnType<typeof setTimeout> | null = null
  let syncSleepResolve: (() => void) | null = null
  let syncDeadlineTimer: ReturnType<typeof setTimeout> | null = null
  let syncDeadlineResolve: (() => void) | null = null
  let syncInFlight = false
  let authorizationRequired = initial.provider.availability.status === 'auth_required'
  const listeners = new Set<() => void>()
  const publish = () => listeners.forEach(listener => listener())
  const set = <K extends keyof State>(
    key: K,
    value: State[K] | ((current: State[K]) => State[K])
  ) => {
    const next =
      typeof value === 'function' ? (value as (current: State[K]) => State[K])(state[key]) : value
    if (next === state[key]) return
    state = { ...state, [key]: next }
    publish()
  }
  const setResults = (
    value: State['results'] | ((current: State['results']) => State['results'])
  ) => set('results', value)
  const setNextCursor = (
    value: State['nextCursor'] | ((current: State['nextCursor']) => State['nextCursor'])
  ) => set('nextCursor', value)
  const setBusy = (value: State['busy'] | ((current: State['busy']) => State['busy'])) =>
    set('busy', value)
  const setError = (value: State['error'] | ((current: State['error']) => State['error'])) =>
    set('error', value)
  const setSearched = (
    value: State['searched'] | ((current: State['searched']) => State['searched'])
  ) => set('searched', value)
  const setAuthOpen = (
    value: State['authOpen'] | ((current: State['authOpen']) => State['authOpen'])
  ) => set('authOpen', value)
  const setSyncing = (
    value: State['syncing'] | ((current: State['syncing']) => State['syncing'])
  ) => set('syncing', value)
  const setPreparingLocalAuth = (
    value:
      | State['preparingLocalAuth']
      | ((current: State['preparingLocalAuth']) => State['preparingLocalAuth'])
  ) => set('preparingLocalAuth', value)
  const setCheckingManagedAuth = (
    value:
      | State['checkingManagedAuth']
      | ((current: State['checkingManagedAuth']) => State['checkingManagedAuth'])
  ) => set('checkingManagedAuth', value)
  const settleManagedAuth = (value: ManagedCloudAuthSnapshot | null, clearChecking = false) => {
    const nextChecking = clearChecking ? false : state.checkingManagedAuth
    if (
      sameManagedAuthSnapshot(state.managedAuth, value) &&
      nextChecking === state.checkingManagedAuth
    )
      return
    writeCachedManagedAuth(input.api, input.deviceId, input.provider, value)
    state = { ...state, managedAuth: value, checkingManagedAuth: nextChecking }
    publish()
  }
  const setManagedAuth = (value: ManagedCloudAuthSnapshot | null) => settleManagedAuth(value, false)
  const isRemoteDevice = () =>
    Boolean(input.localDeviceId) && input.deviceId !== input.localDeviceId
  const probeManagedAuth = async (
    bypassCache = false,
    options: { allowMissingLocalPlugin?: boolean } = {}
  ): Promise<ManagedCloudAuthSnapshot | null> => {
    const authTarget = input.provider.authTarget
    if (!listeners.size || !isRemoteDevice() || !authTarget) return null
    const allowMissingLocalPlugin = options.allowMissingLocalPlugin ?? true
    const ownerApi = input.api
    const ownerDeviceId = input.deviceId
    const ownerProvider = input.provider
    const generation = ++managedAuthGeneration
    const isCurrentProbe = () =>
      listeners.size > 0 &&
      generation === managedAuthGeneration &&
      input.api === ownerApi &&
      input.deviceId === ownerDeviceId &&
      input.provider.id === ownerProvider.id
    const healthCheck = input.checkManagedAuth ?? localConnectorAuthHealth
    if (state.managedAuth === null && !state.checkingManagedAuth) setCheckingManagedAuth(true)
    try {
      const health = await healthCheck(
        { ...authTarget, purpose: 'managed_recovery' },
        { bypassCache, prepareRuntime: false }
      )
      if (!isCurrentProbe()) return null
      const displayState = localConnectorAuthDisplayState(health)
      if (displayState === null) {
        const failed: ManagedCloudAuthSnapshot = { kind: 'probe_failed' }
        settleManagedAuth(failed, true)
        return failed
      }
      if (health.actionScope === 'local') {
        const localSnapshot: ManagedCloudAuthSnapshot = {
          kind: 'local',
          state: displayState,
          actionScope: 'local',
        }
        settleManagedAuth(localSnapshot, true)
        return localSnapshot
      }
      const next: ManagedCloudAuthSnapshot = {
        kind: 'managed',
        state: displayState,
        actionScope: 'managed',
        accountId: health.accountId ?? null,
        connectionId: health.connectionId ?? null,
      }
      settleManagedAuth(next, true)
      return next
    } catch (cause) {
      if (!isCurrentProbe()) return null
      if (
        allowMissingLocalPlugin &&
        ownerProvider.dependencies.length > 0 &&
        isMissingLocalPluginError(cause)
      ) {
        const pendingPrep: ManagedCloudAuthSnapshot = { kind: 'needs_local_prepare' }
        settleManagedAuth(pendingPrep, true)
        return pendingPrep
      }
      const failed: ManagedCloudAuthSnapshot = {
        kind: 'probe_failed',
        pythonUnavailable: isPythonRuntimeUnavailableError(cause),
      }
      settleManagedAuth(failed, true)
      return failed
    } finally {
      if (isCurrentProbe() && state.checkingManagedAuth) setCheckingManagedAuth(false)
    }
  }
  const clearSyncSleep = () => {
    if (syncTimer !== null) {
      clearTimeout(syncTimer)
      syncTimer = null
    }
    const resolve = syncSleepResolve
    syncSleepResolve = null
    resolve?.()
  }
  const clearSyncDeadline = () => {
    if (syncDeadlineTimer !== null) {
      clearTimeout(syncDeadlineTimer)
      syncDeadlineTimer = null
    }
    const resolve = syncDeadlineResolve
    syncDeadlineResolve = null
    resolve?.()
  }
  const stopRemoteSync = () => {
    syncGeneration += 1
    syncInFlight = false
    clearSyncSleep()
    clearSyncDeadline()
    setSyncing(false)
  }
  const waitSyncInterval = (ms: number, generation: number) =>
    new Promise<void>(resolve => {
      if (generation !== syncGeneration) {
        resolve()
        return
      }
      syncSleepResolve = resolve
      syncTimer = setTimeout(() => {
        syncTimer = null
        syncSleepResolve = null
        resolve()
      }, ms)
    })
  const isSyncActive = (generation: number) =>
    generation === syncGeneration &&
    listeners.size > 0 &&
    input.provider.availability.status !== 'ready'
  const startRemoteSync = () => {
    const generation = ++syncGeneration
    clearSyncSleep()
    clearSyncDeadline()
    setSyncing(true)
    const maxAttempts = Math.max(1, input.remoteSyncMaxAttempts ?? DEFAULT_REMOTE_SYNC_MAX_ATTEMPTS)
    const intervalMs = input.remoteSyncIntervalMs ?? DEFAULT_REMOTE_SYNC_INTERVAL_MS
    const totalTimeoutMs = Math.max(1, input.remoteSyncTimeoutMs ?? DEFAULT_REMOTE_SYNC_TIMEOUT_MS)
    const deadlineAt = monotonicNow() + totalTimeoutMs
    void (async () => {
      try {
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          if (!isSyncActive(generation)) return
          const remainingForCheck = deadlineAt - monotonicNow()
          if (remainingForCheck <= 0) return
          syncInFlight = true
          try {
            const check = Promise.resolve(input.onReady?.()).catch(() => undefined)
            let checkTimedOut = false
            await Promise.race([
              check,
              new Promise<void>(resolve => {
                if (generation !== syncGeneration) {
                  resolve()
                  return
                }
                syncDeadlineResolve = resolve
                syncDeadlineTimer = setTimeout(() => {
                  syncDeadlineTimer = null
                  syncDeadlineResolve = null
                  checkTimedOut = true
                  resolve()
                }, remainingForCheck)
              }),
            ])
            if (generation === syncGeneration) clearSyncDeadline()
            if (checkTimedOut) return
          } finally {
            if (generation === syncGeneration) syncInFlight = false
          }
          if (!isSyncActive(generation)) return
          const remainingForWait = deadlineAt - monotonicNow()
          if (attempt < maxAttempts && remainingForWait > 0) {
            await waitSyncInterval(Math.min(intervalMs, remainingForWait), generation)
          }
        }
      } finally {
        if (generation === syncGeneration) {
          syncInFlight = false
          clearSyncSleep()
          clearSyncDeadline()
          setSyncing(false)
          if (listeners.size && input.provider.availability.status !== 'ready') {
            void probeManagedAuth(true)
          }
        }
      }
    })()
  }
  const fetchLocalProvider = async (
    api: StandInExecutorApi,
    localDeviceId: string,
    providerId: string
  ) => {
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
  const openAuth = async () => {
    if (!listeners.size || input.disabled || state.syncing || state.preparingLocalAuth) return
    setError(null)
    const ownerApi = input.api
    const ownerLocalDeviceId = input.localDeviceId
    const ownerProviderId = input.provider.id
    const isRemote = isRemoteDevice()
    if (!isRemote) {
      setAuthOpen(true)
      return
    }
    const currentManaged = state.managedAuth
    if (currentManaged?.kind === 'probe_failed') return
    if (
      currentManaged?.kind === 'managed' &&
      (currentManaged.state === 'disabled' || isManagedCloudAuthInProgress(currentManaged.state))
    )
      return
    if (currentManaged?.kind === 'managed' && currentManaged.state === 'connected') {
      if (input.onReady) startRemoteSync()
      return
    }
    if (
      currentManaged?.kind === 'local' &&
      (currentManaged.state === 'connected' || currentManaged.state === 'disabled')
    )
      return
    const needsLocalPrep =
      input.provider.dependencies.length > 0 && typeof ownerApi.connectionProviders === 'function'
    if (!needsLocalPrep && !input.provider.authTarget) {
      setAuthOpen(true)
      return
    }
    setPreparingLocalAuth(true)
    try {
      if (needsLocalPrep) {
        let localProvider = await fetchLocalProvider(ownerApi, ownerLocalDeviceId, ownerProviderId)
        if (!listeners.size) return
        if (
          localProvider.availability.status === 'plugin_disabled' ||
          localProvider.availability.status === 'plugin_unavailable'
        ) {
          const packageName = providerPackageName(localProvider)
          if (!packageName || !ownerApi.enableConnectionPlugin) {
            throw Object.assign(new Error('connection_unavailable'), {
              code: 'connection_unavailable',
            })
          }
          await ownerApi.enableConnectionPlugin(ownerLocalDeviceId, ownerProviderId, packageName)
          invalidateDeviceCatalog(ownerApi, ownerLocalDeviceId)
          if (!listeners.size) return
          localProvider = await fetchLocalProvider(ownerApi, ownerLocalDeviceId, ownerProviderId)
          if (!listeners.size) return
        }
        const missing = localProvider.dependencies
          .filter(dependency => dependency.status === 'missing')
          .map(dependency => dependency.alias)
        if (missing.length) {
          await ownerApi.installConnectionDependencies(ownerLocalDeviceId, ownerProviderId, missing)
          invalidateDeviceCatalog(ownerApi, ownerLocalDeviceId)
          if (!listeners.size) return
          localProvider = await fetchLocalProvider(ownerApi, ownerLocalDeviceId, ownerProviderId)
          if (!listeners.size) return
        }
        const disabledDependencies = localProvider.dependencies
          .filter(dependency => dependency.status === 'disabled')
          .map(dependency => dependency.alias)
        if (disabledDependencies.length) {
          if (!ownerApi.enableConnectionDependencies) {
            throw Object.assign(new Error('dependency_conflict'), { code: 'dependency_conflict' })
          }
          await ownerApi.enableConnectionDependencies(
            ownerLocalDeviceId,
            ownerProviderId,
            disabledDependencies
          )
          invalidateDeviceCatalog(ownerApi, ownerLocalDeviceId)
          if (!listeners.size) return
          localProvider = await fetchLocalProvider(ownerApi, ownerLocalDeviceId, ownerProviderId)
          if (!listeners.size) return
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
      }
      if (input.provider.authTarget) {
        const refreshed = await probeManagedAuth(true, { allowMissingLocalPlugin: false })
        if (!listeners.size) return
        if (!refreshed || refreshed.kind === 'probe_failed') return
        if (refreshed.kind === 'managed') {
          if (refreshed.state === 'connected') {
            if (input.onReady) startRemoteSync()
            return
          }
          if (refreshed.state !== 'local_only' && refreshed.state !== 'disconnected') return
        }
        if (
          refreshed.kind === 'local' &&
          (refreshed.state === 'connected' || refreshed.state === 'disabled')
        ) {
          return
        }
      }
      if (listeners.size) setAuthOpen(true)
    } catch (cause) {
      if (!listeners.size) return
      const code =
        cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : undefined
      setError({ message: getStandInErrorMessage(cause), code, source: 'prepare' })
    } finally {
      if (listeners.size) setPreparingLocalAuth(false)
    }
  }
  const isCurrent = (sequence: number) => listeners.size > 0 && sequence === searchSequence
  const invalidateSearch = () => {
    searchSequence += 1
    setBusy(false)
  }
  const resetSearch = () => {
    invalidateSearch()
    set('query', '')
    setResults([])
    setNextCursor(undefined)
    setSearched(false)
    setError(null)
  }
  const failSearch = (sequence: number, cause: unknown) => {
    if (!isCurrent(sequence)) return
    const code =
      cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : undefined
    setError({
      message:
        code === 'connection_cli_request_unavailable' && input.cliUnavailableLabel
          ? input.cliUnavailableLabel
          : getStandInErrorMessage(cause),
      code,
    })
  }
  const search = async (cursor?: string) => {
    if (!listeners.size || state.busy || !state.query.trim()) return
    const sequence = ++searchSequence
    setBusy(true)
    setError(null)
    setSearched(false)
    try {
      const request = [
        input.deviceId,
        input.provider.id,
        state.kind,
        state.query.trim(),
        cursor,
      ] as const
      const result = await input.api.searchConnectionResources(...request)
      if (!isCurrent(sequence)) return
      const items = result.items
      setResults(previous => {
        const merged = new Map<string, Connection>()
        for (const row of cursor ? [...previous, ...items] : items) {
          const key = identity(row)
          if (!merged.has(key)) merged.set(key, row)
        }
        return [...merged.values()]
      })
      setNextCursor(result.hasMore ? result.nextCursor : undefined)
      setSearched(true)
    } catch (cause) {
      failSearch(sequence, cause)
    } finally {
      if (isCurrent(sequence)) setBusy(false)
    }
  }
  const identity = (row: Connection) => JSON.stringify([row.profile, row.kind, row.id])
  const update = (connections: StandInSourceConnection[]) => {
    let ordered = connections
    if (input.provider.id === STAND_IN_DINGTALK_PROVIDER && initial.role.connections?.length) {
      const key = (row: StandInSourceConnection) =>
        JSON.stringify([row.providerId, row.profile, row.kind, row.id])
      const pending = new Map(connections.map(row => [key(row), row]))
      ordered = initial.role.connections.flatMap(saved => {
        const id = key(saved)
        const row = pending.get(id)
        pending.delete(id)
        return row ? [row] : []
      })
      ordered.push(...pending.values())
    }
    const previous = input.role.connections ?? []
    if (
      ordered.length === previous.length &&
      ordered.every((row, index) => row === previous[index])
    )
      return
    const role = { ...input.role, connections: ordered }
    input = { ...input, role }
    input.onChange(role)
  }
  const matches = (row: StandInSourceConnection, item: Connection) =>
    row.providerId === input.provider.id && identity(row) === identity(item)
  const initialPolicy = () => ({
    automatic: true,
    askBeforeAct: true,
    immediate: input.provider.id === STAND_IN_DINGTALK_PROVIDER || input.role.id !== '@primary',
  })
  const covers = (row: StandInSourceConnection, item: Connection) =>
    row.providerId === input.provider.id &&
    row.scope === 'all' &&
    row.profile === item.profile &&
    row.kind === item.kind
  const select = (item: Connection, checked: boolean) => {
    if (!listeners.size || state.busy || input.disabled) return
    const connections = input.role.connections ?? []
    const exact = connections.find(row => matches(row, item))
    const all = connections.find(row => covers(row, item))
    if (all && item.scope !== 'all') {
      if (input.provider.id !== STAND_IN_DINGTALK_PROVIDER) return
      const excluded = all.excludedResources ?? []
      update(
        connections
          .filter(row => checked || row !== exact)
          .map(row =>
            row === all
              ? {
                  ...row,
                  excludedResources: checked
                    ? excluded.filter(value => value.id !== item.id)
                    : [
                        ...excluded.filter(value => value.id !== item.id),
                        { id: item.id, name: item.name },
                      ],
                }
              : row
          )
      )
      return
    }
    if (Boolean(exact) === checked) return
    update(
      checked
        ? [
            ...connections,
            {
              ...item,
              providerId: input.provider.id,
              policy: initialPolicy(),
            },
          ]
        : connections.filter(row => !matches(row, item))
    )
  }
  const selectAll = async (resourceKind: string, checked: boolean) => {
    if (!listeners.size || state.busy || input.disabled) return
    if (!checked) {
      update(
        (input.role.connections ?? []).filter(
          row =>
            row.providerId !== input.provider.id ||
            row.kind !== resourceKind ||
            row.scope !== 'all' ||
            (input.provider.availability.profile &&
              row.profile !== input.provider.availability.profile)
        )
      )
      return
    }
    const addAllScope = (item: Connection) => {
      const connections = input.role.connections ?? []
      if (connections.some(row => matches(row, item) && row.collectionKey === item.collectionKey))
        return
      update([
        ...connections.filter(
          row =>
            row.providerId !== input.provider.id ||
            row.profile !== item.profile ||
            row.kind !== resourceKind
        ),
        {
          ...item,
          name: input.provider.allResourceLabels?.[resourceKind] ?? input.allResourcesLabel,
          policy: initialPolicy(),
        },
      ])
    }
    const sequence = ++searchSequence
    setBusy(true)
    setError(null)
    try {
      const result = await input.api.searchConnectionResources(
        input.deviceId,
        input.provider.id,
        resourceKind,
        '',
        undefined,
        'all'
      )
      if (!isCurrent(sequence)) return
      const item = result.items[0]
      if (
        result.items.length !== 1 ||
        item?.scope !== 'all' ||
        item.id !== '*' ||
        item.kind !== resourceKind ||
        !item.profile ||
        item.providerId !== input.provider.id ||
        (input.provider.availability.profile &&
          item.profile !== input.provider.availability.profile)
      ) {
        throw Object.assign(new Error('Invalid all-resource selection'), {
          code: 'connection_response_invalid',
        })
      }
      addAllScope(item)
    } catch (cause) {
      failSearch(sequence, cause)
    } finally {
      if (isCurrent(sequence)) setBusy(false)
    }
  }

  const dingTalkAccount = () => {
    const { profile, status } = input.provider.availability
    return listeners.size &&
      !input.disabled &&
      profile &&
      status === 'ready' &&
      input.provider.id === STAND_IN_DINGTALK_PROVIDER
      ? profile
      : undefined
  }
  const dingTalkWildcard = (profile: string, kind: string): StandInSourceConnection => ({
    providerId: input.provider.id,
    profile,
    kind,
    id: '*',
    scope: 'all',
    name: input.provider.allResourceLabels?.[kind] ?? input.allResourcesLabel,
    policy: initialPolicy(),
  })
  const changeDingTalkRule = (kind: string, rule: ConnectionScopeRule) => {
    const profile = dingTalkAccount()
    if (!profile) return
    resetSearch()
    const current = input.role.connections ?? []
    const matchesKind = (row: StandInSourceConnection) =>
      row.providerId === input.provider.id && row.profile === profile && row.kind === kind
    const old = current.find(row => matchesKind(row) && row.scope === 'all')
    const outsideKind = current.filter(row => !matchesKind(row))
    if (rule === 'off') update(outsideKind)
    if (rule === 'include') update(current.filter(row => !matchesKind(row) || row.scope !== 'all'))
    if (rule === 'all' || rule === 'exclude') {
      const wildcard = { ...(old ?? dingTalkWildcard(profile, kind)) }
      if (rule === 'all') delete wildcard.excludedResources
      update([...outsideKind, wildcard])
    }
  }
  const setAllDingTalkMessages = () => {
    const profile = dingTalkAccount()
    if (!profile) return
    resetSearch()
    const current = input.role.connections ?? []
    const isAccount = (row: StandInSourceConnection) =>
      row.providerId === input.provider.id && row.profile === profile
    const account = current.filter(isAccount)
    const replaceAccount = (next: StandInSourceConnection[]) => {
      update([...current.filter(row => !isAccount(row)), ...next])
    }
    if (hasAllDingTalkMessages(account)) return
    const all = ['group', 'direct'].map(kind => {
      const previous = account.find(row => row.kind === kind && row.scope === 'all')
      const item: StandInSourceConnection = {
        ...(previous ?? dingTalkWildcard(profile, kind)),
        name:
          kind === 'group'
            ? input.allMessagesLabel
            : (input.provider.allResourceLabels?.direct ?? input.allResourcesLabel),
      }
      delete item.excludedResources
      delete item.delegated
      if (kind === 'group') {
        item.collectionKey = 'all-messages'
        delete item.configurationSummary
      }
      return item
    })
    replaceAccount(all)
  }

  return {
    getSnapshot: () => state,
    set,
    search,
    select,
    selectAll,
    setAllDingTalkMessages,
    changeDingTalkRule,
    resetSearch,
    replaceProviderRows(next: StandInSourceConnection[]) {
      if (!listeners.size || input.disabled) return
      update([
        ...(input.role.connections ?? []).filter(row => row.providerId !== input.provider.id),
        ...next,
      ])
    },
    identity,
    invalidateSearch,
    openAuth,
    closeAuth() {
      if (!listeners.size) return
      setAuthOpen(false)
      if (isRemoteDevice() && input.provider.authTarget) {
        void probeManagedAuth(true)
      }
    },
    authDialogTarget(): LocalConnectorAuthTarget | null {
      if (!input.provider.authTarget) return null
      return buildManagedAuthDialogTarget(
        input.provider.authTarget,
        isRemoteDevice(),
        state.managedAuth
      )
    },
    authorized(result?: LocalConnectorAuthResult) {
      if (!listeners.size) return
      invalidateSearch()
      setAuthOpen(false)
      setError(null)
      if (isRemoteDevice()) {
        const nextState = result ? localConnectorAuthDisplayState(result) : null
        if (nextState) {
          if (result?.actionScope === 'local' || state.managedAuth?.kind === 'local') {
            setManagedAuth({
              kind: 'local',
              state: nextState,
              actionScope: 'local',
            })
          } else {
            const currentManaged = state.managedAuth?.kind === 'managed' ? state.managedAuth : null
            setManagedAuth({
              kind: 'managed',
              state: nextState,
              actionScope: 'managed',
              accountId: result?.accountId ?? currentManaged?.accountId ?? null,
              connectionId: result?.connectionId ?? currentManaged?.connectionId ?? null,
            })
          }
        } else if (
          state.managedAuth?.kind === 'managed' &&
          state.managedAuth.state === 'local_only'
        ) {
          setManagedAuth(null)
        }
        if (input.onReady) {
          startRemoteSync()
        }
      } else {
        stopRemoteSync()
        input.onReady?.()
      }
    },
    refreshAuthorization() {
      if (!listeners.size) return
      invalidateSearch()
      setError(null)
      if (isRemoteDevice() && input.provider.authTarget) {
        void probeManagedAuth(true)
      }
      if (state.syncing) {
        if (!syncInFlight) clearSyncSleep()
        return
      }
      void input.onReady?.()
    },
    subscribe(listener: () => void, next: SourceConnectionsInput) {
      input = next
      listeners.add(listener)
      const nextAuthorizationRequired = next.provider.availability.status === 'auth_required'
      const lostAuthorization = nextAuthorizationRequired && !authorizationRequired
      authorizationRequired = nextAuthorizationRequired
      if (next.provider.availability.status === 'ready') {
        syncGeneration += 1
        managedAuthGeneration += 1
        syncInFlight = false
        clearSyncSleep()
        clearSyncDeadline()
        writeCachedManagedAuth(next.api, next.deviceId, next.provider, null)
        if (state.syncing || state.managedAuth !== null || state.checkingManagedAuth) {
          state = { ...state, syncing: false, checkingManagedAuth: false, managedAuth: null }
        }
      } else if (
        nextAuthorizationRequired &&
        isRemoteDevice() &&
        next.provider.authTarget &&
        (!managedAuthInitialized || lostAuthorization)
      ) {
        managedAuthInitialized = true
        void probeManagedAuth(false)
      }
      if (lostAuthorization) invalidateSearch()
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (!listeners.size) {
            managedAuthGeneration += 1
            managedAuthInitialized = false
            stopRemoteSync()
            invalidateSearch()
          }
        })
      }
    },
  }
}
