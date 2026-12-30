import { useSyncExternalStore } from 'react'
import type { WorkbenchClient, WorkbenchState } from './client'

interface Page {
  cursor: string
  previous?: Page
}

export type ListName = 'installations' | 'catalog'
interface Snapshot {
  state?: WorkbenchState
  failed?: boolean
  pending?: boolean
  writing?: boolean
  pages: Record<ListName, Page>
}

const registries = new WeakMap<WorkbenchClient, Map<string, ReturnType<typeof createRegistry>>>()
let registryId = 0
const clients = new WeakMap<WorkbenchClient, number>()
const firstPage = { installations: { cursor: '' }, catalog: { cursor: '' } }

type Mode = 'panel' | 'summary' | 'switcher' | 'installed' | 'manage' | 'archived'
function createRegistry(client: WorkbenchClient, mode: Mode, installationId?: string) {
  const id = ++registryId
  const listeners = new Set<() => void>()
  let snapshot: Snapshot = { pages: firstPage }
  let request: AbortController | undefined
  const emit = (value: Snapshot) => {
    snapshot = value
    for (const listener of listeners) listener()
  }
  const refresh = async (pages = snapshot.pages) => {
    if (snapshot.writing) return
    request?.abort()
    request = new AbortController()
    const signal = request.signal
    const query: Record<string, string> = {}
    if (mode === 'summary') {
      query.summary = '1'
      if (installationId) query.installationId = installationId
    }
    if (mode === 'panel' && installationId) query.issueId = installationId
    if (mode === 'manage') {
      query.catalogOnly = '1'
      if (installationId) query.upgradeId = installationId
    }
    if (mode === 'installed') query.installedOnly = '1'
    if (mode === 'archived') query.archived = '1'
    if (mode === 'switcher') query.switcher = '1'
    if (pages.installations.cursor) query.cursor = pages.installations.cursor
    if (pages.catalog.cursor) query.catalogCursor = pages.catalog.cursor
    emit({ ...snapshot, failed: false, pending: true })
    try {
      const readSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(mode === 'summary' ? 5000 : 20000),
      ])
      const state = await client.read(query, readSignal)
      if (!signal.aborted) emit({ state, pages })
    } catch {
      if (!signal.aborted) emit({ ...snapshot, pending: false, failed: true })
    }
  }
  const page = (list: ListName, forward: boolean) => {
    const current = snapshot.pages[list]
    const cursor =
      list === 'catalog' ? snapshot.state?.nextCatalogCursor : snapshot.state?.nextCursor
    const next = forward ? (cursor ? { cursor, previous: current } : undefined) : current.previous
    if (next && !snapshot.pending) void refresh({ ...snapshot.pages, [list]: next })
  }
  const remember = (value: WorkbenchState) => {
    if (!snapshot.state) snapshot = { state: value, pages: firstPage }
  }
  const subscribe = (listener: () => void, refreshOnMount = true) => {
    listeners.add(listener)
    if (refreshOnMount && listeners.size === 1 && !snapshot.pending) void refresh()
    return () => {
      listeners.delete(listener)
      if (!listeners.size)
        queueMicrotask(() => {
          if (listeners.size) return
          request?.abort()
          snapshot = { pages: firstPage }
          const scopes = registries.get(client)
          const key = mode + ':' + (installationId ?? '')
          if (scopes?.get(key)?.id === id) scopes.delete(key)
        })
    }
  }
  const mutate = async (input: Parameters<WorkbenchClient['mutate']>[0]) => {
    if (snapshot.pending) throw new Error('BUSY')
    emit({ ...snapshot, pending: true, writing: true })
    try {
      const state = await client.mutate(input, mode === 'manage' || mode === 'archived')
      if (listeners.size) {
        if (mode === 'archived') {
          emit({ ...snapshot, pending: false, writing: false })
          void refresh(firstPage)
        } else if (state) emit({ state, pages: firstPage })
      }
      for (const other of registries.get(client)?.values() ?? []) {
        if (other.id !== id && other.active()) void other.refresh()
      }
    } finally {
      if (snapshot.writing) emit({ ...snapshot, pending: false, writing: false })
    }
  }
  return {
    id,
    remember,
    subscribe,
    read: () => snapshot,
    active: () => listeners.size > 0,
    refresh,
    page,
    mutate,
  }
}

// Keep the mounted board summary across a shallow Issue drawer transition.
// A direct Issue link must never start a project summary request.
export function retainBoardSummary(client: WorkbenchClient) {
  const summary = registries.get(client)?.get('summary:')
  if (summary?.read().state) return summary.subscribe(() => undefined, false)
}

export function isBoardDefault(client: WorkbenchClient) {
  return registries.get(client)?.get('summary:')?.read().state?.defaultInstallationId === null
}

export function useRegistry(
  client: WorkbenchClient,
  mode: Mode = 'summary',
  installationId?: string,
) {
  let scopes = registries.get(client)
  if (!scopes) {
    scopes = new Map()
    registries.set(client, scopes)
    clients.set(client, ++registryId)
  }
  const key = mode + ':' + (installationId ?? '')
  let registry = scopes.get(key)
  if (!registry) {
    registry = createRegistry(client, mode, installationId)
    if (mode === 'summary' && installationId) {
      const current = scopes.get('summary:')
      const previous = current?.read().state
      if (previous?.installations[0]?.id === installationId) registry.remember(previous)
    }
    scopes.set(key, registry)
  }
  const snapshot = useSyncExternalStore(registry.subscribe, registry.read, registry.read)
  return { ...snapshot, ...registry, clientId: clients.get(client) }
}
