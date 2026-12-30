import { EmptyBTree } from 'sorted-btree'
import type BTree from 'sorted-btree'
import {
  RuntimeTaskKeySet,
  useRuntimeTaskLifecycleReadStore,
  type RuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'
import type { RuntimeTaskUnreadKeySource } from '@/features/workbench/runtimeTaskReminderSource'
import type { RuntimeProjectWork } from '@/types/api'
import { runtimeProjectKey } from '@/lib/runtime-project'
import { getRuntimeProjectSidebarStateKey } from '@/lib/runtime-project-state'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import {
  getActiveArchiveHostKeys,
  subscribeActiveArchiveHostKeyChanges,
} from './pendingRuntimeTaskArchives'
import {
  EMPTY_WORKSPACE_INVENTORY,
  getRuntimeSidebarWorkspaceInventory,
  type RuntimeSidebarWorkspaceInventory,
  type TaskMultiplicity,
} from './runtimeSidebarWorkspaceInventory'

export interface RuntimeSidebarProjectStatus {
  activeCount: number
  waitingCount: number
  unreadCount: number
  runningTaskKeys: ReadonlySet<string>
  waitingTaskKeys: ReadonlySet<string>
  archiveHostTaskKeys?: ReadonlySet<string>
}

const EMPTY_KEYS: ReadonlySet<string> = new Set()
const EMPTY_RUNNING_KEYS = new RuntimeTaskKeySet()
const EMPTY_WAITING_KEYS = new RuntimeTaskKeySet()
const EMPTY_ARCHIVE_HOST_KEYS = new RuntimeTaskKeySet()
const EMPTY_PROJECTS: RuntimeProjectWork[] = []
const EMPTY_STATUS: RuntimeSidebarProjectStatus = {
  activeCount: 0,
  waitingCount: 0,
  unreadCount: 0,
  runningTaskKeys: EMPTY_RUNNING_KEYS,
  waitingTaskKeys: EMPTY_WAITING_KEYS,
  archiveHostTaskKeys: EMPTY_ARCHIVE_HOST_KEYS,
}

interface ProjectEntry {
  project: RuntimeProjectWork
  inventories: RuntimeSidebarWorkspaceInventory[]
  activeCount: number
  waitingCount: number
  unreadCount: number
  running: RuntimeTaskKeySet
  waiting: RuntimeTaskKeySet
  archiveHosts: RuntimeTaskKeySet
  nextOrder: number
  snapshot: RuntimeSidebarProjectStatus
}

interface KeyMembership {
  count: number
  nonWaitingCount: number
  order: number
}

interface IndexedKey {
  memberships: ReadonlyMap<string, KeyMembership>
  running: boolean
  waiting: boolean
  unread: boolean
  archiveHost: boolean
}

interface StatusState {
  entries: Map<string, ProjectEntry>
  index: BTree<string, IndexedKey>
  lifecycle: ReturnType<RuntimeTaskLifecycleStore['getSidebarSnapshot']>
  tasks: ReturnType<RuntimeTaskLifecycleStore['getSnapshot']>['tasks']
  unread: ReadonlySet<string>
  archiveHosts: ReadonlySet<string>
}

interface StatusSource {
  getVersion: () => number
  getStatus: (project?: RuntimeProjectWork) => RuntimeSidebarProjectStatus
  countUnreadKeys: (keys: ReadonlySet<string>) => (project: RuntimeProjectWork) => number
  subscribe: (listener: () => void) => () => void
  withProjects: (projects: RuntimeProjectWork[]) => StatusSource
}

function projectStatusKey({ project }: RuntimeProjectWork) {
  const key = getRuntimeProjectSidebarStateKey(project) || runtimeProjectKey(project)
  return `${project.stateDeviceId?.trim() ?? ''}\0${project.id ?? ''}\0${key}`
}

function projectSnapshot(entry: ProjectEntry): RuntimeSidebarProjectStatus {
  const previous = entry.snapshot
  if (
    entry.activeCount === previous.activeCount &&
    entry.waitingCount === previous.waitingCount &&
    entry.unreadCount === previous.unreadCount &&
    entry.running === previous.runningTaskKeys &&
    entry.waiting === previous.waitingTaskKeys &&
    entry.archiveHosts === previous.archiveHostTaskKeys
  )
    return previous
  return {
    activeCount: entry.activeCount,
    waitingCount: entry.waitingCount,
    unreadCount: entry.unreadCount,
    runningTaskKeys: entry.running,
    waitingTaskKeys: entry.waiting,
    archiveHostTaskKeys: entry.archiveHosts,
  }
}

/** Inventory revisions share their unchanged subtrees; status events visit only changed keys. */
export function createRuntimeSidebarProjectStatusSource(
  projects: RuntimeProjectWork[],
  lifecycleStore: RuntimeTaskLifecycleStore,
  unreadKeySource?: RuntimeTaskUnreadKeySource,
  previous?: StatusState
): StatusSource {
  const entries = new Map<string, ProjectEntry>()
  const index: BTree<string, IndexedKey> = previous?.index.clone() ?? EmptyBTree.clone()
  const listeners = new Set<() => void>()
  const archiveScopePrefix = `${lifecycleStore.notificationScope}:`
  const archiveKeyToLifecycleKey = (archiveKey: string) =>
    archiveKey.startsWith(archiveScopePrefix) ? archiveKey.slice(archiveScopePrefix.length) : null
  let observedLifecycle = previous?.lifecycle ?? lifecycleStore.getSidebarSnapshot()
  let observedTasks = previous?.tasks ?? lifecycleStore.getSnapshot().tasks
  let observedUnread = previous?.unread ?? unreadKeySource?.getSnapshot() ?? EMPTY_KEYS
  let observedArchiveHosts = previous?.archiveHosts ?? getActiveArchiveHostKeys()
  let version = 0
  let stopLifecycle: (() => void) | undefined
  let stopUnread: (() => void) | undefined
  let stopArchiveHosts: (() => void) | undefined

  function adjustMembership(
    projectKey: string,
    entry: ProjectEntry,
    key: string,
    countDelta: number,
    nonWaitingDelta: number
  ) {
    if (!countDelta && !nonWaitingDelta) return
    const indexed = index.get(key) ?? {
      memberships: new Map<string, KeyMembership>(),
      running: observedLifecycle.runningTaskKeys.has(key),
      waiting: observedLifecycle.waitingTaskKeys.has(key),
      unread: observedUnread.has(key),
      archiveHost: observedArchiveHosts.has(`${archiveScopePrefix}${key}`),
    }
    const memberships = new Map(indexed.memberships)
    const before = memberships.get(projectKey)
    const count = (before?.count ?? 0) + countDelta
    const nonWaitingCount = (before?.nonWaitingCount ?? 0) + nonWaitingDelta
    const order = before?.order ?? entry.nextOrder++
    if (count) memberships.set(projectKey, { count, nonWaitingCount, order })
    else memberships.delete(projectKey)
    if (memberships.size) index.set(key, { ...indexed, memberships })
    else index.delete(key)
    entry.activeCount += Number(indexed.running && !indexed.waiting) * nonWaitingDelta
    entry.waitingCount += countDelta - nonWaitingDelta + Number(indexed.waiting) * nonWaitingDelta
    if (indexed.unread) entry.unreadCount += Number(count > 0) - Number(Boolean(before?.count))
    if (indexed.running && Boolean(before?.count) !== Boolean(count))
      entry.running = entry.running.withMembership(key, count ? order : undefined)
    if (indexed.waiting && Boolean(before?.count) !== Boolean(count))
      entry.waiting = entry.waiting.withMembership(key, count ? order : undefined)
    if (indexed.archiveHost && Boolean(before?.count) !== Boolean(count))
      entry.archiveHosts = entry.archiveHosts.withMembership(key, count ? order : undefined)
  }

  function updateInventory(
    projectKey: string,
    entry: ProjectEntry,
    inventories: RuntimeSidebarWorkspaceInventory[]
  ) {
    const old = entry.inventories
    const deltas = new Map<string, TaskMultiplicity>()
    const addDelta = (key: string, count: number, nonWaitingCount: number) => {
      const previous = deltas.get(key)
      deltas.set(key, {
        count: (previous?.count ?? 0) + count,
        nonWaitingCount: (previous?.nonWaitingCount ?? 0) + nonWaitingCount,
      })
    }
    for (let i = 0; i < Math.max(old.length, inventories.length); i++) {
      const before = old[i] ?? EMPTY_WORKSPACE_INVENTORY
      const after = inventories[i] ?? EMPTY_WORKSPACE_INVENTORY
      if (before === after) continue
      before.diffAgainst(
        after,
        (key, value) => addDelta(key, -value.count, -value.nonWaitingCount),
        (key, value) => addDelta(key, value.count, value.nonWaitingCount),
        (key, left, right) =>
          addDelta(key, right.count - left.count, right.nonWaitingCount - left.nonWaitingCount)
      )
    }
    for (const [key, delta] of deltas)
      adjustMembership(projectKey, entry, key, delta.count, delta.nonWaitingCount)
    entry.inventories = inventories
    entry.snapshot = projectSnapshot(entry)
  }

  for (const project of projects) {
    const projectKey = projectStatusKey(project)
    const old = previous?.entries.get(projectKey)
    if (old?.project === project) {
      entries.set(projectKey, old)
      continue
    }
    const entry: ProjectEntry = old
      ? { ...old, project }
      : {
          project,
          inventories: [],
          activeCount: 0,
          waitingCount: 0,
          unreadCount: 0,
          running: EMPTY_RUNNING_KEYS,
          waiting: EMPTY_WAITING_KEYS,
          archiveHosts: EMPTY_ARCHIVE_HOST_KEYS,
          nextOrder: 0,
          snapshot: EMPTY_STATUS,
        }
    updateInventory(
      projectKey,
      entry,
      project.deviceWorkspaces.map(getRuntimeSidebarWorkspaceInventory)
    )
    entries.set(projectKey, entry)
  }
  for (const [projectKey, old] of previous?.entries ?? []) {
    if (!entries.has(projectKey)) updateInventory(projectKey, { ...old }, [])
  }

  function refresh(keys: Iterable<string>) {
    const lifecycle = lifecycleStore.getSidebarSnapshot()
    const unread = unreadKeySource?.getSnapshot() ?? EMPTY_KEYS
    const archiveHosts = getActiveArchiveHostKeys()
    const affected = new Map<string, ProjectEntry>()
    for (const key of keys) {
      const indexed = index.get(key)
      if (!indexed) continue
      const running = lifecycle.runningTaskKeys.has(key)
      const waiting = lifecycle.waitingTaskKeys.has(key)
      const visibleUnread = unread.has(key)
      const archiveHost = archiveHosts.has(`${archiveScopePrefix}${key}`)
      const runningDelta = Number(running) - Number(indexed.running)
      const waitingDelta = Number(waiting) - Number(indexed.waiting)
      const unreadDelta = Number(visibleUnread) - Number(indexed.unread)
      const archiveHostDelta = Number(archiveHost) - Number(indexed.archiveHost)
      const activeDelta = Number(running && !waiting) - Number(indexed.running && !indexed.waiting)
      if (!runningDelta && !waitingDelta && !unreadDelta && !archiveHostDelta) continue
      index.set(key, { ...indexed, running, waiting, unread: visibleUnread, archiveHost })
      for (const [projectKey, { nonWaitingCount, order }] of indexed.memberships) {
        const entry = affected.get(projectKey) ?? { ...entries.get(projectKey)! }
        entry.activeCount += activeDelta * nonWaitingCount
        entry.waitingCount += waitingDelta * nonWaitingCount
        entry.unreadCount += unreadDelta
        if (runningDelta)
          entry.running = entry.running.withMembership(key, running ? order : undefined)
        if (waitingDelta)
          entry.waiting = entry.waiting.withMembership(key, waiting ? order : undefined)
        if (archiveHostDelta)
          entry.archiveHosts = entry.archiveHosts.withMembership(
            key,
            archiveHost ? order : undefined
          )
        affected.set(projectKey, entry)
      }
    }
    let changed = false
    for (const [projectKey, entry] of affected) {
      const snapshot = projectSnapshot(entry)
      changed ||= snapshot !== entry.snapshot
      entry.snapshot = snapshot
      entries.set(projectKey, entry)
    }
    if (changed) {
      version++
      listeners.forEach(listener => listener())
    }
  }

  // A new inventory projection can be rendered before its subscription is attached.
  // Catch up using only prior and current live status keys, never the historical inventory.
  function synchronize() {
    const lifecycle = lifecycleStore.getSidebarSnapshot()
    const unread = unreadKeySource?.getSnapshot() ?? EMPTY_KEYS
    const archiveHosts = getActiveArchiveHostKeys()
    const keys = new Set<string>()
    if (lifecycle !== observedLifecycle) {
      for (const set of [
        observedLifecycle.runningTaskKeys,
        observedLifecycle.waitingTaskKeys,
        lifecycle.runningTaskKeys,
        lifecycle.waitingTaskKeys,
      ])
        for (const key of set) keys.add(key)
    }
    if (unread !== observedUnread) {
      for (const key of observedUnread) keys.add(key)
      for (const key of unread) keys.add(key)
    }
    if (archiveHosts !== observedArchiveHosts) {
      for (const archiveKey of observedArchiveHosts) {
        const lifecycleKey = archiveKeyToLifecycleKey(archiveKey)
        if (lifecycleKey) keys.add(lifecycleKey)
      }
      for (const archiveKey of archiveHosts) {
        const lifecycleKey = archiveKeyToLifecycleKey(archiveKey)
        if (lifecycleKey) keys.add(lifecycleKey)
      }
    }
    observedLifecycle = lifecycle
    observedTasks = lifecycleStore.getSnapshot().tasks
    observedUnread = unread
    observedArchiveHosts = archiveHosts
    refresh(keys)
  }

  synchronize()
  return {
    getVersion: () => version,
    getStatus(project) {
      return project
        ? (entries.get(projectStatusKey(project))?.snapshot ?? EMPTY_STATUS)
        : EMPTY_STATUS
    },
    countUnreadKeys(keys) {
      const counts = new Map<string, number>()
      for (const key of keys) {
        for (const projectKey of index.get(key)?.memberships.keys() ?? []) {
          counts.set(projectKey, (counts.get(projectKey) ?? 0) + 1)
        }
      }
      return project => counts.get(projectStatusKey(project)) ?? 0
    },
    withProjects(next) {
      if (!next.length)
        return createRuntimeSidebarProjectStatusSource(next, lifecycleStore, unreadKeySource)
      return createRuntimeSidebarProjectStatusSource(next, lifecycleStore, unreadKeySource, {
        entries,
        index,
        lifecycle: observedLifecycle,
        tasks: observedTasks,
        unread: observedUnread,
        archiveHosts: observedArchiveHosts,
      })
    },
    subscribe(listener) {
      if (!index.size) return () => {}
      listeners.add(listener)
      if (!stopLifecycle) {
        stopLifecycle = lifecycleStore.subscribeTaskChanges((keys, before, after) => {
          // General lifecycle listeners can publish another change before this
          // event is delivered. Reconcile the gap before exposing the snapshot.
          if (before !== observedTasks || after !== lifecycleStore.getSnapshot().tasks) {
            synchronize()
            return
          }
          observedTasks = after
          observedLifecycle = lifecycleStore.getSidebarSnapshot()
          refresh(keys)
        })
        stopUnread = unreadKeySource?.subscribeKeyChanges(keys => {
          observedUnread = unreadKeySource.getSnapshot()
          refresh(keys)
        })
        stopArchiveHosts = subscribeActiveArchiveHostKeyChanges(archiveKey => {
          observedArchiveHosts = getActiveArchiveHostKeys()
          const lifecycleKey = archiveKeyToLifecycleKey(archiveKey)
          if (lifecycleKey) refresh([lifecycleKey])
        })
        synchronize()
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size) return
        stopLifecycle?.()
        stopUnread?.()
        stopArchiveHosts?.()
        stopLifecycle = undefined
        stopUnread = undefined
        stopArchiveHosts = undefined
      }
    },
  }
}

export function useRuntimeSidebarProjectStatuses(
  projects: RuntimeProjectWork[] = EMPTY_PROJECTS,
  unreadTaskKeys: ReadonlySet<string> = EMPTY_KEYS,
  unreadKeySource?: RuntimeTaskUnreadKeySource
) {
  const lifecycleStore = useRuntimeTaskLifecycleReadStore()
  const [state, setState] = useState(() => ({
    projects,
    lifecycleStore,
    unreadKeySource,
    source: createRuntimeSidebarProjectStatusSource(projects, lifecycleStore, unreadKeySource),
  }))
  let source = state.source
  if (
    state.projects !== projects ||
    state.lifecycleStore !== lifecycleStore ||
    state.unreadKeySource !== unreadKeySource
  ) {
    source =
      state.lifecycleStore === lifecycleStore && state.unreadKeySource === unreadKeySource
        ? state.source.withProjects(projects)
        : createRuntimeSidebarProjectStatusSource(projects, lifecycleStore, unreadKeySource)
    setState({ projects, lifecycleStore, unreadKeySource, source })
  }
  useSyncExternalStore(source.subscribe, source.getVersion, source.getVersion)
  const unreadCounts = useMemo(
    () => (unreadKeySource ? null : source.countUnreadKeys(unreadTaskKeys)),
    [source, unreadKeySource, unreadTaskKeys]
  )
  return useCallback(
    (project?: RuntimeProjectWork) => {
      const status = source.getStatus(project)
      if (!unreadCounts || !project) return status
      const unreadCount = unreadCounts(project)
      return unreadCount === status.unreadCount ? status : { ...status, unreadCount }
    },
    [source, unreadCounts]
  )
}
