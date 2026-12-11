import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { StandInRole } from '@/api/personalStandIn'
import type { ConnectionProviderDescriptor, StandInExecutorApi } from '@/api/standIn'
import { raceWithTimeout } from '@/lib/promise-timeout'
import { getStandInErrorMessage, reportStandInError } from '@/lib/stand-in-error-message'
import { dequal } from 'dequal'
import { EMAIL_PROVIDER } from './standInEmailConnectionsModel'
import { GIT_CONNECTION_PREFIX } from './standInGitConnectionsModel'
import { effectiveProjectSource } from './standInProjects'

type ConnectionConfiguration = Pick<StandInRole, 'connections' | 'collaboration' | 'calendar'>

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

export type PendingConnectionOperation = 'installing' | 'enabling'

const EMPTY_PENDING_OPERATIONS: ReadonlyMap<string, PendingConnectionOperation> = new Map()

export function providerPackageName(provider: ConnectionProviderDescriptor): string | undefined {
  if (provider.packageName?.trim()) return provider.packageName.trim()
  const slash = provider.id.lastIndexOf('/')
  return slash > 0 ? provider.id.slice(0, slash) : undefined
}

export interface ConnectionSettingsInput {
  api?: StandInExecutorApi
  deviceId: string
  locale: string
  timeTitle: string
  projectsTitle: string
  unavailableTitle: string
  onScheduleDirtyChange?(dirty: boolean): void
  onCalendarViewChange?(open: boolean): void
  onDetailViewChange?(open: boolean): void
  onDetailTitleChange?(title: string | null, view: string | null, scopeTitle: string | null): void
}

/** Own the selected connection editor and its scoped provider catalog. */
export function createConnectionSettingsModel(
  initial: ConnectionSettingsInput,
  initialCalendar: boolean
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
  let catalogMutationEpoch = 0
  const listeners = new Set<() => void>()
  const internalWaiters = new Set<() => void>()
  const catalogSources = ['device', 'account'] as const
  type CatalogSource = (typeof catalogSources)[number] | 'temporary'
  function createCatalog(
    owner: ConnectionSettingsInput,
    catalogSource: CatalogSource,
    providerId?: string,
    checkAccounts = false
  ) {
    let inFlight: {
      promise: Promise<ConnectionProviderDescriptor[]>
      controller: AbortController
      epoch: number
    } | null = null
    const abortInFlight = () => {
      const current = inFlight
      if (!current) return
      inFlight = null
      current.controller.abort()
    }
    const resource = createAsyncResource(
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
        const epoch = catalogMutationEpoch
        if (inFlight && (inFlight.epoch !== epoch || inFlight.controller.signal.aborted)) {
          abortInFlight()
        }
        const active =
          inFlight ??
          (() => {
            const controller = new AbortController()
            const promise = owner.api
              .connectionProviders(owner.deviceId, {
                providerId,
                catalogSource,
                checkAccounts,
                signal: controller.signal,
              })
              .then(result =>
                result.items.map(item => ({ ...item, ...item.locales?.[owner.locale] }))
              )
            const entry = { promise, controller, epoch }
            inFlight = entry
            const clearInFlight = () => {
              if (inFlight === entry) inFlight = null
            }
            void promise.then(clearInFlight, clearInFlight)
            return entry
          })()
        const onAbort = () => {
          if (!resource.hasSubscribers() || active.epoch !== catalogMutationEpoch) {
            if (inFlight === active) inFlight = null
            active.controller.abort()
          }
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
        try {
          return await raceWithTimeout(active.promise, 15_000, () => {
            if (inFlight === active) inFlight = null
            active.controller.abort()
            return Object.assign(new Error('App catalog timed out'), {
              code: 'app_catalog_timeout',
            })
          })
        } catch (cause) {
          reportStandInError('load_connection_catalog', cause, owner.deviceId)
          throw cause
        } finally {
          signal.removeEventListener('abort', onAbort)
        }
      },
      { refreshOnSubscribe: true }
    )
    return Object.assign(resource, { invalidate: abortInFlight })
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
        available: Map<string, { provider: ConnectionProviderDescriptor; source: CatalogSource }>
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
    const available = new Map<
      string,
      { provider: ConnectionProviderDescriptor; source: CatalogSource }
    >()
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
    const title =
      view === 'time'
        ? input.timeTitle
        : view === 'projects'
          ? input.projectsTitle
          : (provider?.displayName ?? (view ? input.unavailableTitle : null))
    const devicePendingOperations =
      pendingOperationsByDevice.get(input.deviceId) ?? EMPTY_PENDING_OPERATIONS
    const currentPending = view ? devicePendingOperations.get(view) : undefined
    return {
      view,
      scheduleDirty,
      emailDirty,
      providers,
      provider,
      title,
      api: input.api,
      deviceId: input.deviceId,
      locale: input.locale,
      detailResolved: Boolean(installedProvider),
      installed:
        installedProvider?.availability.status === 'unchecked' &&
        installedProvider.dependencies.length > 0,
      accountLoading: !!accountQuery && busy(accountQuery),
      installing: currentPending === 'installing',
      enabling: currentPending === 'enabling',
      pendingOperations: devicePendingOperations,
      loading:
        view !== 'time' &&
        (Boolean(currentPending) ||
          Boolean(
            input.api &&
            (detailQuery
              ? busy(detailQuery) || (!installedProvider && candidateQuery && busy(candidateQuery))
              : queries.some(busy))
          )),
      error:
        view === 'time'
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
    if (view || !input.api || !listeners.size) {
      stopDirectories.forEach(stop => stop())
      stopDirectories = []
    } else if (!stopDirectories.length) {
      stopDirectories = directories.map(({ query }) => query.subscribe(publish))
    }
  }
  function checkAccount(
    owner: ConnectionSettingsInput,
    source: CatalogSource,
    provider: ConnectionProviderDescriptor
  ) {
    if (
      account ||
      provider.id === EMAIL_PROVIDER ||
      provider.id.startsWith(GIT_CONNECTION_PREFIX) ||
      !['unchecked', 'ready', 'auth_required'].includes(provider.availability.status)
    ) {
      return
    }
    account = createCatalog(owner, source, provider.id, true)
    stopAccount = account.subscribe(publish)
  }
  function observeAccount() {
    stopDetail?.()
    stopDetail = undefined
    detail = undefined
    stopAccount?.()
    stopAccount = undefined
    account = undefined
    stopAccountCandidate?.()
    stopAccountCandidate = undefined
    accountCandidate = undefined
    if (view && view !== 'time' && view !== 'projects' && input.api && listeners.size) {
      const providerId = view
      const owner = input
      const source = detailSource
      const current = createCatalog(owner, source, providerId)
      detail = current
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
    else if (detail) {
      observeAccount()
      pending = waitForDetailSettlement(view)
    } else if (!view && input.api) {
      const failedQueries = directories.filter(
        ({ query }) => query.getSnapshot().status === 'error'
      )
      pending = Promise.all(failedQueries.map(({ query }) => query.reload())).then(() => undefined)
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
      if (sameOwner()) {
        catalogMutationEpoch += 1
        const deviceDirectory = directories.find(({ source }) => source === 'device')?.query
        deviceDirectory?.invalidate()
        if (view === item.id) {
          observeAccount()
        } else if (!view) {
          void deviceDirectory?.reload()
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
      detailSource =
        readDirectoryCatalog().available.get(next ?? '')?.source ??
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
