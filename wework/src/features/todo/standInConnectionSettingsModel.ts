import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { StandInRole } from '@/api/personalStandIn'
import type { ConnectionProviderDescriptor, StandInExecutorApi } from '@/api/standIn'
import { raceWithTimeout } from '@/lib/promise-timeout'
import { getStandInErrorMessage, reportStandInError } from '@/lib/stand-in-error-message'
import { dequal } from 'dequal'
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
  let installation: { providerId: string } | undefined
  let mutationError: string | null = null
  const listeners = new Set<() => void>()
  function createCatalog(owner: ConnectionSettingsInput, selectedView: string | null) {
    const query =
      selectedView && selectedView !== 'projects' && selectedView !== 'time'
        ? { providerId: selectedView }
        : { metadataOnly: true }
    return createAsyncResource(
      JSON.stringify(['connection-providers', owner.deviceId, owner.locale, query]),
      async () => {
        if (!owner.api) return []
        try {
          const result = await raceWithTimeout(
            owner.api.connectionProviders(owner.deviceId, query),
            15_000,
            () => Object.assign(new Error('App catalog timed out'), { code: 'app_catalog_timeout' })
          )
          return result.items.map(item => ({ ...item, ...item.locales?.[owner.locale] }))
        } catch (cause) {
          reportStandInError('load_connection_catalog', cause, owner.deviceId)
          throw cause
        }
      },
      { refreshOnSubscribe: true }
    )
  }
  let catalog = createCatalog(input, view)
  let stopCatalog: (() => void) | undefined
  function readSnapshot() {
    const query = catalog.getSnapshot()
    const providers = query.data ?? []
    const provider = providers.find(item => item.id === view)
    const title =
      view === 'time'
        ? input.timeTitle
        : view === 'projects'
          ? input.projectsTitle
          : (provider?.displayName ?? (view ? input.unavailableTitle : null))
    return {
      view,
      scheduleDirty,
      emailDirty,
      providers,
      title,
      api: input.api,
      deviceId: input.deviceId,
      locale: input.locale,
      installing: Boolean(installation),
      loading:
        view !== 'time' &&
        (installation?.providerId === view ||
          Boolean(input.api && (query.status === 'idle' || query.status === 'loading'))),
      error:
        view === 'time'
          ? null
          : (mutationError ??
            (query.status === 'error' ? getStandInErrorMessage(query.error) : null)),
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
  function publish() {
    snapshot = readSnapshot()
    listeners.forEach(listener => listener())
    notifyOwner()
  }
  function observeCatalog() {
    if (view === 'time' || !input.api || !listeners.size) {
      stopCatalog?.()
      stopCatalog = undefined
    } else if (!stopCatalog) stopCatalog = catalog.subscribe(publish)
  }
  function resetCatalog(owner: ConnectionSettingsInput) {
    stopCatalog?.()
    stopCatalog = undefined
    catalog = createCatalog(owner, view)
    mutationError = null
  }
  const reload = () => {
    mutationError = null
    if (view !== 'time' && input.api) void catalog.reload()
    else publish()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void, next: ConnectionSettingsInput) {
      const changed =
        input.api !== next.api || input.deviceId !== next.deviceId || input.locale !== next.locale
      if (changed) {
        if (input.api !== next.api || input.deviceId !== next.deviceId) installation = undefined
        resetCatalog(next)
      }
      input = next
      listeners.add(listener)
      snapshot = readSnapshot()
      observeCatalog()
      notifyOwner(true)
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (listeners.size) return
          next.onDetailViewChange?.(false)
          next.onCalendarViewChange?.(false)
          next.onDetailTitleChange?.(null, null, null)
          stopCatalog?.()
          stopCatalog = undefined
        })
      }
    },
    setView(next: string | null) {
      if (next === view) return
      view = next
      scopeTitle = null
      resetCatalog(input)
      observeCatalog()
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
    async install(item: ConnectionProviderDescriptor) {
      const owner = input
      if (!owner.api || installation) return
      const job = { providerId: item.id }
      installation = job
      mutationError = null
      publish()
      try {
        await owner.api.installConnectionDependencies(
          owner.deviceId,
          item.id,
          item.dependencies
            .filter(dependency => dependency.status === 'missing')
            .map(dependency => dependency.alias)
        )
        if (installation === job && listeners.size && view !== 'time') void catalog.reload()
      } catch (cause) {
        if (installation === job && view === job.providerId)
          mutationError = getStandInErrorMessage(cause)
      } finally {
        if (installation === job) {
          installation = undefined
          publish()
        }
      }
    },
  }
}
