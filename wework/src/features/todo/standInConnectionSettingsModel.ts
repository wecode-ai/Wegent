import { createAsyncResource } from '@wegent/chat-core/async-resource'
import {
  connectionChangeEnablesIdentity,
  type StandInRole,
  type StandInSourceConnection,
} from '@/api/personalStandIn'
import type { TFunction } from 'i18next'
import type { ConnectionProviderDescriptor, StandInExecutorApi } from '@/api/standIn'
import { getStandInErrorMessage, reportStandInError } from '@/lib/stand-in-error-message'
import { dequal } from 'dequal'
import { EMAIL_PROVIDER } from './standInEmailConnectionsModel'
import { GIT_CONNECTION_PREFIX } from './standInGitConnectionsModel'
import { effectiveProjectSource } from './standInProjects'

type ConnectionConfiguration = Pick<StandInRole, 'connections' | 'collaboration' | 'calendar'>

export const ASSISTANT_MARKET_VIEW = 'connector-marketplace'

export function connectorToolLabel(t: TFunction<'common'>, name: string, title?: string) {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[-_.]+/g, ' ')
    .trim()
  return t(`standIn.market.tools.${name}`, {
    defaultValue: title || words.charAt(0).toUpperCase() + words.slice(1) || name,
  })
}

// Share a single index across installed apps for each immutable settings draft.
const byDraft = new WeakMap<StandInSourceConnection[], Map<string, StandInSourceConnection[]>>()
export function connectorWatchIndex(connections: StandInRole['connections']) {
  if (!connections) return
  let index = byDraft.get(connections)
  if (!index) {
    index = new Map()
    for (const source of connections) {
      if (source.providerId !== ASSISTANT_MARKET_VIEW) continue
      const group = index.get(source.profile)
      if (group) group.push(source)
      else index.set(source.profile, [source])
    }
    byDraft.set(connections, index)
  }
  return index
}

export function hasConnectionDraft(
  draft: ConnectionConfiguration,
  saved: ConnectionConfiguration | undefined,
  view?: string | null
): boolean {
  if (!saved) return false
  if (view === 'projects')
    return !dequal(
      effectiveProjectSource(draft.collaboration),
      effectiveProjectSource(saved.collaboration)
    )
  if (view === 'time') return !dequal(draft.calendar, saved.calendar)
  if (view) {
    const scope = (configuration: ConnectionConfiguration) =>
      (configuration.connections ?? []).filter(row => row.providerId === view)
    return !dequal(scope(draft), scope(saved))
  }
  return (
    hasConnectionDraft(draft, saved, 'projects') ||
    hasConnectionDraft(draft, saved, 'time') ||
    !dequal(draft.connections ?? [], saved.connections ?? [])
  )
}

export function connectionConfigurationChanges(
  original: Partial<ConnectionConfiguration> | undefined,
  updated: Partial<ConnectionConfiguration>,
  view: string
): Partial<ConnectionConfiguration> {
  if (view === 'projects') return { collaboration: updated.collaboration }
  if (view === 'time') return { calendar: updated.calendar }
  return {
    connections: [
      ...(original?.connections ?? []).filter(scope => scope.providerId !== view),
      ...(updated.connections ?? []).filter(scope => scope.providerId === view),
    ],
  }
}

/** Choose one commit boundary for the submitted fields and the device operation. */
export function planRoleSave(
  saved: StandInRole | undefined,
  draft: StandInRole,
  view: string | null,
  changingDevice: boolean
) {
  // Market watches are assistant-owned. Native providers can read accounts
  // on the draft device, so their settings must travel with a pending move.
  const scopeOnSavedDevice = view === ASSISTANT_MARKET_VIEW || !changingDevice
  if (view && saved && scopeOnSavedDevice) {
    const role = { ...saved, ...connectionConfigurationChanges(saved, draft, view) }
    role.enabled = saved.enabled || connectionChangeEnablesIdentity(saved, role)
    return { kind: 'scope', role } as const
  }
  return { kind: changingDevice ? 'move' : 'settings', role: draft } as const
}

/** Rebase unsaved edits on the receipt without reviving old values for untouched sources. */
export function rebaseConnectionDraft<T extends ConnectionConfiguration>(
  draft: T,
  before: T,
  accepted: T,
  savedView: string
): T {
  const groupProviders = (configuration: ConnectionConfiguration) => {
    const providers = new Map<string, NonNullable<ConnectionConfiguration['connections']>>()
    for (const row of configuration.connections ?? []) {
      const rows = providers.get(row.providerId)
      if (rows) rows.push(row)
      else providers.set(row.providerId, [row])
    }
    return providers
  }
  const beforeProviders = groupProviders(before)
  const draftProviders = groupProviders(draft)
  const editedProviders = new Set([...beforeProviders.keys(), ...draftProviders.keys()])
  for (const provider of editedProviders) {
    if (
      provider === savedView ||
      dequal(draftProviders.get(provider), beforeProviders.get(provider))
    )
      editedProviders.delete(provider)
  }
  const keepDraft = (view: string) => view !== savedView && hasConnectionDraft(draft, before, view)
  const calendar = keepDraft('time') ? draft : accepted
  const remaining: T = {
    ...accepted,
    collaboration: keepDraft('projects') ? draft.collaboration : accepted.collaboration,
    calendar: calendar.calendar,
    connections: editedProviders.size
      ? [
          ...(accepted.connections ?? []).filter(row => !editedProviders.has(row.providerId)),
          ...(draft.connections ?? []).filter(row => editedProviders.has(row.providerId)),
        ]
      : accepted.connections,
  }
  const fields = new Set([...Object.keys(before), ...Object.keys(draft)] as (keyof T)[])
  fields.delete('collaboration')
  fields.delete('calendar')
  fields.delete('connections')
  for (const key of fields) {
    if (Object.hasOwn(draft, key)) {
      if (!Object.hasOwn(before, key) || !dequal(draft[key], before[key])) {
        remaining[key] = draft[key]
      }
    } else if (Object.hasOwn(before, key)) {
      delete remaining[key]
    }
  }
  if (!Object.hasOwn(calendar, 'calendar')) delete remaining.calendar
  if (!editedProviders.size && !Object.hasOwn(accepted, 'connections')) {
    delete remaining.connections
  }
  return remaining
}

/** Authorization can be managed independently of any assistant's subscription rules. */
export type ConnectionScopeBinding =
  | { role: StandInRole; onChange(role: StandInRole): void }
  | { role?: undefined; onChange?: undefined }

export type PendingConnectionOperation = 'installing' | 'enabling'

const EMPTY_PENDING_OPERATIONS: ReadonlyMap<string, PendingConnectionOperation> = new Map()
const CATALOG_TIMEOUT_MS = 15_000
type CatalogSource = 'device' | 'account' | 'temporary'

interface DirectoryEntry {
  provider: ConnectionProviderDescriptor
  source: CatalogSource
  checkedStatus?: string
}

interface InFlightCatalogQuery {
  promise: Promise<{ items: ConnectionProviderDescriptor[] }>
  epoch: number
  directoryEntry?: DirectoryEntry
}

interface SharedCatalogState {
  inFlightByDevice: Map<string, Map<string, InFlightCatalogQuery>>
  mutationEpochs: Map<string, number>
}

const sharedCatalogStates = new WeakMap<StandInExecutorApi, SharedCatalogState>()

function getSharedCatalogState(api: StandInExecutorApi): SharedCatalogState {
  let state = sharedCatalogStates.get(api)
  if (!state) {
    state = { inFlightByDevice: new Map(), mutationEpochs: new Map() }
    sharedCatalogStates.set(api, state)
  }
  return state
}

export function invalidateDeviceCatalog(api: StandInExecutorApi, deviceId: string) {
  const state = getSharedCatalogState(api)
  state.mutationEpochs.set(deviceId, (state.mutationEpochs.get(deviceId) ?? 0) + 1)
  state.inFlightByDevice.delete(deviceId)
}

function getOrStartCatalogQuery(
  api: StandInExecutorApi,
  deviceId: string,
  options: {
    providerId?: string
    catalogSource: CatalogSource
    checkAccounts: boolean
  },
  directoryEntry?: DirectoryEntry
): Promise<{ items: ConnectionProviderDescriptor[] }> {
  const state = getSharedCatalogState(api)
  const epoch = state.mutationEpochs.get(deviceId) ?? 0
  const key = JSON.stringify([options.catalogSource, options.providerId, options.checkAccounts])
  let deviceQueries = state.inFlightByDevice.get(deviceId)
  const existing = deviceQueries?.get(key)
  // An inline check belongs to one directory revision, even if the provider ID stays the same.
  if (existing && existing.epoch === epoch && existing.directoryEntry === directoryEntry)
    return existing.promise
  if (!deviceQueries) {
    deviceQueries = new Map()
    state.inFlightByDevice.set(deviceId, deviceQueries)
  }
  const promise = api.connectionProviders(deviceId, options)
  const entry: InFlightCatalogQuery = { promise, epoch, directoryEntry }
  const owningDeviceQueries = deviceQueries
  owningDeviceQueries.set(key, entry)
  const clear = () => {
    if (owningDeviceQueries.get(key) !== entry) return
    owningDeviceQueries.delete(key)
    if (
      owningDeviceQueries.size === 0 &&
      state.inFlightByDevice.get(deviceId) === owningDeviceQueries
    ) {
      state.inFlightByDevice.delete(deviceId)
    }
  }
  void promise.then(clear, clear)
  return promise
}

function awaitWithSignalAndTimeout<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeoutMs: number
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error('App catalog aborted'), { name: 'AbortError' })
    )
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error('App catalog aborted'), { name: 'AbortError' })
      )
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(Object.assign(new Error('App catalog timed out'), { code: 'app_catalog_timeout' }))
    }, timeoutMs)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      error => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
    )
  })
}

export function providerPackageName(provider: ConnectionProviderDescriptor): string | undefined {
  if (provider.packageName?.trim()) return provider.packageName.trim()
  const slash = provider.id.lastIndexOf('/')
  return slash > 0 ? provider.id.slice(0, slash) : undefined
}

export function isConnectionProviderBlocked(provider: ConnectionProviderDescriptor) {
  return !['unchecked', 'ready', 'auth_required'].includes(provider.availability.status)
}

export interface ConnectionSettingsInput {
  api?: StandInExecutorApi
  deviceId: string
  locale: string
  timeTitle?: string
  marketTitle?: string
  projectsTitle?: string
  unavailableTitle: string
  onScheduleDirtyChange?(dirty: boolean): void
  onCalendarViewChange?(open: boolean): void
  onDetailViewChange?(open: boolean): void
  onDetailTitleChange?(title: string | null, view: string | null, scopeTitle: string | null): void
}

/** Own the selected connection editor and its scoped provider catalog. */
export function createConnectionSettingsModel(
  initial: ConnectionSettingsInput,
  initialCalendar: boolean,
  {
    catalogSources = ['device', 'account'],
    inline = false,
  }: {
    catalogSources?: readonly ('device' | 'account')[]
    inline?: boolean
  } = {}
) {
  let input = initial
  let view: string | null = initialCalendar ? 'time' : null
  let scopeTitle: string | null = null
  let scheduleDirty = false
  let emailDirty = false
  const pendingOperationsByDevice = new Map<string, Map<string, PendingConnectionOperation>>()
  const hasPendingOperation = (deviceId: string, providerId: string) =>
    pendingOperationsByDevice.get(deviceId)?.has(providerId) ?? false
  const setPendingOperation = (
    deviceId: string,
    providerId: string,
    kind: PendingConnectionOperation
  ) => {
    let deviceMap = pendingOperationsByDevice.get(deviceId)
    if (!deviceMap) {
      deviceMap = new Map()
      pendingOperationsByDevice.set(deviceId, deviceMap)
    }
    deviceMap.set(providerId, kind)
  }
  const deletePendingOperation = (deviceId: string, providerId: string) => {
    const deviceMap = pendingOperationsByDevice.get(deviceId)
    if (!deviceMap) return
    deviceMap.delete(providerId)
    if (deviceMap.size === 0) pendingOperationsByDevice.delete(deviceId)
  }
  let mutationError: string | null = null
  const listeners = new Set<() => void>()
  const internalWaiters = new Set<() => void>()
  function createCatalog(
    owner: ConnectionSettingsInput,
    catalogSource: CatalogSource,
    providerId?: string,
    checkAccounts = false,
    directoryEntry?: DirectoryEntry
  ) {
    return createAsyncResource(
      JSON.stringify([
        'connection-providers',
        owner.deviceId,
        owner.locale,
        catalogSource,
        providerId,
        checkAccounts,
      ]),
      async signal => {
        if (!owner.api) return []
        try {
          const result = await awaitWithSignalAndTimeout(
            getOrStartCatalogQuery(
              owner.api,
              owner.deviceId,
              { providerId, catalogSource, checkAccounts },
              directoryEntry
            ),
            signal,
            CATALOG_TIMEOUT_MS
          )
          return result.items.map(item => ({ ...item, ...item.locales?.[owner.locale] }))
        } catch (cause) {
          if (!signal.aborted) {
            reportStandInError('load_connection_catalog', cause, owner.deviceId)
          }
          throw cause
        }
      },
      { refreshOnSubscribe: true }
    )
  }
  const createDirectories = (owner: ConnectionSettingsInput) =>
    catalogSources.map(source => ({ source, query: createCatalog(owner, source) }))
  let directories = createDirectories(input)
  let stopDirectories: (() => void)[] = []
  let detail: ReturnType<typeof createCatalog> | undefined
  let stopDetail: (() => void) | undefined
  let account: ReturnType<typeof createCatalog> | undefined
  let stopAccount: (() => void) | undefined
  let accountCandidate: ReturnType<typeof createCatalog> | undefined
  let stopAccountCandidate: (() => void) | undefined
  let detailSource: CatalogSource = 'device'
  const inactiveDeviceProvider = (provider: ConnectionProviderDescriptor) =>
    ['plugin_disabled', 'plugin_unavailable'].includes(provider.availability.status)
  let directoryCache:
    | {
        dataRefs: readonly (ConnectionProviderDescriptor[] | undefined)[]
        available: Map<string, DirectoryEntry>
        providers: ConnectionProviderDescriptor[]
      }
    | undefined
  function readDirectoryCatalog() {
    const dataRefs = directories.map(({ query }) => query.getSnapshot().data)
    if (
      directoryCache &&
      directoryCache.dataRefs.length === dataRefs.length &&
      directoryCache.dataRefs.every((ref, index) => ref === dataRefs[index])
    ) {
      return directoryCache
    }
    const available = new Map<string, DirectoryEntry>()
    directories.forEach(({ source }, index) => {
      for (const provider of dataRefs[index] ?? []) {
        const previous = available.get(provider.id)
        if (
          !previous ||
          (source === 'account' &&
            previous.source === 'device' &&
            inactiveDeviceProvider(previous.provider))
        ) {
          available.set(provider.id, { provider, source })
        }
      }
    })
    directoryCache = {
      dataRefs,
      available,
      providers: [...available.values()].map(({ provider }) => provider),
    }
    return directoryCache
  }
  function readSnapshot() {
    const queries = directories.map(({ query }) => query.getSnapshot())
    const detailQuery = detail?.getSnapshot()
    const accountQuery = account?.getSnapshot()
    const candidateQuery = accountCandidate?.getSnapshot()
    const { available, providers } = readDirectoryCatalog()
    const installedProvider = detailQuery?.data?.find(item => item.id === view)
    const provider =
      accountQuery?.data?.find(item => item.id === view) ??
      installedProvider ??
      available.get(view ?? '')?.provider
    const busy = (query: (typeof queries)[number]) =>
      query.status === 'idle' || query.status === 'loading'
    const failed = (detailQuery ? [detailQuery, accountQuery, candidateQuery] : queries).find(
      query => query?.status === 'error'
    )
    const independent = view === 'time' || view === ASSISTANT_MARKET_VIEW
    const title =
      view === ASSISTANT_MARKET_VIEW
        ? (input.marketTitle ?? null)
        : view === 'time'
          ? (input.timeTitle ?? null)
          : view === 'projects'
            ? (input.projectsTitle ?? null)
            : (provider?.displayName ?? (view ? input.unavailableTitle : null))
    const devicePendingOperations =
      pendingOperationsByDevice.get(input.deviceId) ?? EMPTY_PENDING_OPERATIONS
    const currentPending = view ? devicePendingOperations.get(view) : undefined
    return {
      view,
      scheduleDirty,
      emailDirty,
      providers,
      directoryLoaded: queries.some(query => query.data !== undefined),
      provider,
      title,
      api: input.api,
      deviceId: input.deviceId,
      locale: input.locale,
      detailResolved: Boolean(
        installedProvider || (inline && provider && isConnectionProviderBlocked(provider))
      ),
      installed:
        installedProvider?.availability.status === 'unchecked' &&
        installedProvider.dependencies.length > 0,
      accountLoading: !!accountQuery && busy(accountQuery),
      installing: currentPending === 'installing',
      enabling: currentPending === 'enabling',
      pendingOperations: devicePendingOperations,
      loading:
        !independent &&
        (Boolean(currentPending) ||
          Boolean(
            input.api &&
            (detailQuery
              ? busy(detailQuery) || (!installedProvider && candidateQuery && busy(candidateQuery))
              : queries.some(busy))
          )),
      error: independent
        ? null
        : (mutationError ?? (failed ? getStandInErrorMessage(failed.error) : null)),
    }
  }
  let snapshot = readSnapshot()
  let notification:
    | {
        detail: boolean
        calendar: boolean
        dirty: boolean
        title: string | null
        scopeTitle: string | null
      }
    | undefined
  function notifyOwner(force = false) {
    if (!listeners.size) return
    const next = {
      detail: view !== null,
      calendar: view === 'time',
      dirty: scheduleDirty || emailDirty,
      title: snapshot.title,
      scopeTitle,
    }
    if (force || next.detail !== notification?.detail) input.onDetailViewChange?.(next.detail)
    if (force || next.calendar !== notification?.calendar)
      input.onCalendarViewChange?.(next.calendar)
    if (force || next.dirty !== notification?.dirty) input.onScheduleDirtyChange?.(next.dirty)
    if (force || next.title !== notification?.title || next.scopeTitle !== notification?.scopeTitle)
      input.onDetailTitleChange?.(next.title, view, next.scopeTitle)
    notification = next
  }
  function notifyInternalWaiters() {
    if (!internalWaiters.size) return
    for (const waiter of [...internalWaiters]) waiter()
  }
  function publish() {
    snapshot = readSnapshot()
    listeners.forEach(listener => listener())
    notifyInternalWaiters()
    notifyOwner()
  }
  function observeCatalog() {
    if ((view && !inline) || !input.api || !listeners.size) {
      stopDirectories.forEach(stop => stop())
      stopDirectories = []
    } else if (!stopDirectories.length) {
      stopDirectories = directories.map(({ query }) =>
        query.subscribe(() => {
          if (inline && view && query.getSnapshot().status === 'ready') {
            if (!readDirectoryCatalog().available.has(view)) view = null
            observeAccount()
          }
          publish()
        })
      )
    }
  }
  const needsAccountQuery = (id: string) =>
    id !== EMAIL_PROVIDER && !id.startsWith(GIT_CONNECTION_PREFIX)
  function checkAccount(
    owner: ConnectionSettingsInput,
    source: CatalogSource,
    provider: ConnectionProviderDescriptor
  ) {
    if (account || !needsAccountQuery(provider.id) || isConnectionProviderBlocked(provider)) {
      return
    }
    account = createCatalog(owner, source, provider.id, true)
    stopAccount = account.subscribe(publish)
  }
  function stopAccountQueries() {
    stopDetail?.()
    stopDetail = undefined
    detail = undefined
    stopAccount?.()
    stopAccount = undefined
    account = undefined
    stopAccountCandidate?.()
    stopAccountCandidate = undefined
    accountCandidate = undefined
  }
  function observeAccount() {
    stopAccountQueries()
    if (
      view &&
      !['time', 'projects', ASSISTANT_MARKET_VIEW].includes(view) &&
      input.api &&
      listeners.size
    ) {
      const providerId = view
      const owner = input
      const source = detailSource
      // A single catalog has no alternative source to resolve before checking an account.
      const direct = catalogSources.length === 1
      const directoryEntry = inline ? readDirectoryCatalog().available.get(view) : undefined
      if (directoryEntry && isConnectionProviderBlocked(directoryEntry.provider)) return
      const current = createCatalog(
        owner,
        source,
        providerId,
        direct && needsAccountQuery(providerId),
        directoryEntry
      )
      detail = current
      if (direct) {
        stopDetail = current.subscribe(publish)
        return
      }
      stopDetail = current.subscribe(() => {
        const local = current.getSnapshot()
        const provider = local.data?.find(item => item.id === providerId)
        if (
          source === 'device' &&
          local.status === 'ready' &&
          (!provider || inactiveDeviceProvider(provider)) &&
          !stopAccountCandidate
        ) {
          const candidate = createCatalog(owner, 'account', providerId)
          accountCandidate = candidate
          stopAccountCandidate = candidate.subscribe(() => {
            const matched = candidate.getSnapshot().data?.find(item => item.id === providerId)
            if (!matched) {
              publish()
              return
            }
            stopDetail?.()
            stopDetail = stopAccountCandidate
            stopAccountCandidate = undefined
            accountCandidate = undefined
            detail = candidate
            detailSource = 'account'
            checkAccount(owner, 'account', matched)
            publish()
          })
        }
        if (provider) checkAccount(owner, source, provider)
        publish()
      })
    }
  }
  const waitForDetailSettlement = (targetView: string | null) =>
    new Promise<void>(resolve => {
      const isSettled = () => {
        if (!listeners.size || view !== targetView) return true
        const busyStatus = (status: string | undefined) => status === 'idle' || status === 'loading'
        return (
          !busyStatus(detail?.getSnapshot().status) &&
          !busyStatus(accountCandidate?.getSnapshot().status) &&
          !busyStatus(account?.getSnapshot().status)
        )
      }
      if (isSettled()) {
        resolve()
        return
      }
      const onUpdate = () => {
        if (!isSettled()) return
        internalWaiters.delete(onUpdate)
        resolve()
      }
      internalWaiters.add(onUpdate)
    })
  const reload = (): Promise<void> => {
    mutationError = null
    let pending: Promise<void> = Promise.resolve()
    if (account) pending = account.reload()
    else if (detail && catalogSources.length === 1) pending = detail.reload()
    else if (detail) {
      observeAccount()
      pending = waitForDetailSettlement(view)
    } else if ((!view || inline) && input.api) {
      if (inline) invalidateDeviceCatalog(input.api, input.deviceId)
      const failedQueries = directories.filter(
        ({ query }) => query.getSnapshot().status === 'error'
      )
      const targets = inline && !failedQueries.length ? directories : failedQueries
      pending = Promise.all(targets.map(({ query }) => query.reload())).then(() => undefined)
    }
    publish()
    return pending
  }
  async function runOperation(
    item: ConnectionProviderDescriptor,
    kind: PendingConnectionOperation,
    action: (api: StandInExecutorApi, deviceId: string) => Promise<unknown>
  ) {
    const owner = input
    if (!owner.api || hasPendingOperation(owner.deviceId, item.id)) return
    const sameOwner = () =>
      listeners.size > 0 && input.api === owner.api && input.deviceId === owner.deviceId
    const isSelected = () => sameOwner() && view === item.id
    setPendingOperation(owner.deviceId, item.id, kind)
    mutationError = null
    publish()
    try {
      await action(owner.api, owner.deviceId)
      invalidateDeviceCatalog(owner.api, owner.deviceId)
      if (sameOwner()) {
        if (view === item.id) {
          if (inline) stopAccountQueries()
          else observeAccount()
        }
        if (inline || !view) {
          void directories.find(({ source }) => source === 'device')?.query.reload()
        }
      }
    } catch (cause) {
      if (isSelected()) mutationError = getStandInErrorMessage(cause)
    } finally {
      deletePendingOperation(owner.deviceId, item.id)
      publish()
    }
  }
  return {
    getSnapshot: () => snapshot,
    checkedStatus: (id: string) => directoryCache?.available.get(id)?.checkedStatus,
    subscribe(listener: () => void, next: ConnectionSettingsInput) {
      const changed =
        input.api !== next.api || input.deviceId !== next.deviceId || input.locale !== next.locale
      if (changed) {
        stopDirectories.forEach(stop => stop())
        stopDirectories = []
        directories = createDirectories(next)
        directoryCache = undefined
        if (input.api !== next.api || input.deviceId !== next.deviceId) {
          detailSource = view?.startsWith('temporary-connection:') ? 'temporary' : 'device'
        }
        mutationError = null
      }
      input = next
      listeners.add(listener)
      if (changed || listeners.size === 1) observeAccount()
      snapshot = readSnapshot()
      if (changed) notifyInternalWaiters()
      observeCatalog()
      notifyOwner(true)
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (listeners.size) return
          next.onDetailViewChange?.(false)
          next.onCalendarViewChange?.(false)
          next.onDetailTitleChange?.(null, null, null)
          observeCatalog()
          observeAccount()
          notifyInternalWaiters()
        })
      }
    },
    setView(next: string | null) {
      if (next === view) return
      const { available } = readDirectoryCatalog()
      const previous = inline && view ? available.get(view) : undefined
      if (previous) {
        previous.checkedStatus =
          snapshot.detailResolved && !snapshot.loading && !snapshot.error
            ? snapshot.provider?.availability.status
            : undefined
      }
      detailSource =
        available.get(next ?? '')?.source ??
        (next?.startsWith('temporary-connection:') ? 'temporary' : 'device')
      view = next
      scopeTitle = null
      observeCatalog()
      observeAccount()
      publish()
    },
    setScopeTitle(next: string | null) {
      if (next === scopeTitle) return
      scopeTitle = next
      notifyOwner()
    },
    setScheduleDirty(dirty: boolean) {
      if (scheduleDirty === dirty) return
      scheduleDirty = dirty
      publish()
    },
    setEmailDirty(dirty: boolean) {
      if (emailDirty === dirty) return
      emailDirty = dirty
      publish()
    },
    reload,
    install(item: ConnectionProviderDescriptor) {
      return runOperation(item, 'installing', (api, deviceId) =>
        api.installConnectionDependencies(
          deviceId,
          item.id,
          item.dependencies
            .filter(dependency => dependency.status === 'missing')
            .map(dependency => dependency.alias)
        )
      )
    },
    enableDependencies(item: ConnectionProviderDescriptor) {
      return runOperation(item, 'enabling', (api, deviceId) => {
        if (!api.enableConnectionDependencies) {
          throw Object.assign(new Error('dependency_conflict'), { code: 'dependency_conflict' })
        }
        return api.enableConnectionDependencies(
          deviceId,
          item.id,
          item.dependencies
            .filter(dependency => dependency.status === 'disabled')
            .map(dependency => dependency.alias)
        )
      })
    },
    enablePlugin(item: ConnectionProviderDescriptor) {
      return runOperation(item, 'enabling', (api, deviceId) => {
        const packageName = providerPackageName(item)
        if (!packageName || !api.enableConnectionPlugin) {
          throw Object.assign(new Error('connection_unavailable'), {
            code: 'connection_unavailable',
          })
        }
        return api.enableConnectionPlugin(deviceId, item.id, packageName)
      })
    },
  }
}
