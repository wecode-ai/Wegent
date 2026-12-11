import {
  getRuntimeTaskLifecycleKey,
  useRuntimeTaskLifecycleReadStore,
  type RuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'
import type { RuntimeTaskUnreadKeySource } from '@/features/workbench/runtimeTaskReminderSource'
import type { RuntimeProjectWork } from '@/types/api'
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { isRuntimeTaskWaiting } from './desktopSidebarHelpers'
import { getRuntimeSidebarTaskItems, getRuntimeTaskAddress } from './runtimeTaskSidebarHelpers'

export interface RuntimeSidebarProjectStatus {
  activeCount: number
  waitingCount: number
  unreadCount: number
  runningTaskKeys: ReadonlySet<string>
}

const EMPTY_KEYS: ReadonlySet<string> = new Set()
const EMPTY_PROJECTS: RuntimeProjectWork[] = []
const EMPTY_STATUS: RuntimeSidebarProjectStatus = {
  activeCount: 0,
  waitingCount: 0,
  unreadCount: 0,
  runningTaskKeys: EMPTY_KEYS,
}

interface ProjectEntry {
  project: RuntimeProjectWork
  activeCount: number
  waitingCount: number
  unreadCount: number
  running: Set<string>
  snapshot: RuntimeSidebarProjectStatus
}

interface TaskMultiplicity {
  count: number
  nonWaitingCount: number
}

interface KeyMembership extends TaskMultiplicity {
  entry: ProjectEntry
}

interface IndexedKey {
  memberships: KeyMembership[]
  running: boolean
  waiting: boolean
  unread: boolean
}

const projectInventories = new WeakMap<
  RuntimeProjectWork['deviceWorkspaces'],
  { counts: Map<string, TaskMultiplicity>; listedWaitingCount: number }
>()

function getProjectInventory(project: RuntimeProjectWork) {
  const workspaces = project.deviceWorkspaces
  const cached = projectInventories.get(workspaces)
  if (cached) return cached

  const counts = new Map<string, TaskMultiplicity>()
  let listedWaitingCount = 0
  for (const { workspace, task } of getRuntimeSidebarTaskItems(workspaces)) {
    const key = getRuntimeTaskLifecycleKey(getRuntimeTaskAddress(workspace, task))
    const count = counts.get(key) ?? { count: 0, nonWaitingCount: 0 }
    counts.set(key, count)
    count.count++
    if (isRuntimeTaskWaiting(task)) listedWaitingCount++
    else count.nonWaitingCount++
  }
  const inventory = { counts, listedWaitingCount }
  projectInventories.set(workspaces, inventory)
  return inventory
}

function projectSnapshot(
  entry: ProjectEntry,
  runningChanged: boolean
): RuntimeSidebarProjectStatus {
  return {
    activeCount: entry.activeCount,
    waitingCount: entry.waitingCount,
    unreadCount: entry.unreadCount,
    runningTaskKeys: runningChanged ? new Set(entry.running) : entry.snapshot.runningTaskKeys,
  }
}

/** Inventory is indexed once. Each status event visits only its changed keys and matching projects. */
export function createRuntimeSidebarProjectStatusSource(
  projects: RuntimeProjectWork[],
  lifecycleStore: RuntimeTaskLifecycleStore,
  unreadKeySource?: RuntimeTaskUnreadKeySource
) {
  const entries = new Map<RuntimeProjectWork, ProjectEntry>()
  const index = new Map<string, IndexedKey>()
  const listeners = new Set<() => void>()
  let observedLifecycle = lifecycleStore.getSidebarSnapshot()
  let observedUnread = unreadKeySource?.getSnapshot() ?? EMPTY_KEYS
  let version = 0
  let stopLifecycle: (() => void) | undefined
  let stopUnread: (() => void) | undefined
  let detached = false

  for (const project of projects) {
    const { counts, listedWaitingCount } = getProjectInventory(project)
    const entry: ProjectEntry = {
      project,
      activeCount: 0,
      waitingCount: listedWaitingCount,
      unreadCount: 0,
      running: new Set(),
      snapshot: EMPTY_STATUS,
    }
    entries.set(project, entry)
    for (const [key, multiplicity] of counts) {
      const indexed = index.get(key) ?? {
        memberships: [],
        running: observedLifecycle.runningTaskKeys.has(key),
        waiting: observedLifecycle.waitingTaskKeys.has(key),
        unread: observedUnread.has(key),
      }
      index.set(key, indexed)
      indexed.memberships.push({ entry, ...multiplicity })
      if (indexed.running) {
        entry.running.add(key)
        if (!indexed.waiting) entry.activeCount += multiplicity.nonWaitingCount
      }
      if (indexed.waiting) entry.waitingCount += multiplicity.nonWaitingCount
      if (indexed.unread) entry.unreadCount += multiplicity.count
    }
    entry.snapshot = projectSnapshot(entry, true)
  }

  function refresh(keys: Iterable<string>) {
    const lifecycle = lifecycleStore.getSidebarSnapshot()
    const unread = unreadKeySource?.getSnapshot() ?? EMPTY_KEYS
    const affected = new Map<ProjectEntry, boolean>()
    for (const key of keys) {
      const indexed = index.get(key)
      if (!indexed) continue
      const running = lifecycle.runningTaskKeys.has(key)
      const waiting = lifecycle.waitingTaskKeys.has(key)
      const visibleUnread = unread.has(key)
      const runningDelta = Number(running) - Number(indexed.running)
      const waitingDelta = Number(waiting) - Number(indexed.waiting)
      const unreadDelta = Number(visibleUnread) - Number(indexed.unread)
      const activeDelta = Number(running && !waiting) - Number(indexed.running && !indexed.waiting)
      if (!runningDelta && !waitingDelta && !unreadDelta) continue
      indexed.running = running
      indexed.waiting = waiting
      indexed.unread = visibleUnread
      for (const { entry, count, nonWaitingCount } of indexed.memberships) {
        entry.activeCount += activeDelta * nonWaitingCount
        entry.waitingCount += waitingDelta * nonWaitingCount
        entry.unreadCount += unreadDelta * count
        if (runningDelta) {
          if (running) entry.running.add(key)
          else entry.running.delete(key)
        }
        if (runningDelta || waitingDelta * nonWaitingCount || unreadDelta)
          affected.set(entry, Boolean(runningDelta) || (affected.get(entry) ?? false))
      }
    }
    observedLifecycle = lifecycle
    observedUnread = unread
    if (!affected.size) return
    for (const [entry, runningChanged] of affected) {
      entry.snapshot = projectSnapshot(entry, runningChanged)
    }
    version++
    listeners.forEach(listener => listener())
  }

  return {
    getVersion: () => version,
    getStatus(project?: RuntimeProjectWork): RuntimeSidebarProjectStatus {
      return project ? (entries.get(project)?.snapshot ?? EMPTY_STATUS) : EMPTY_STATUS
    },
    countUnreadKeys(keys: ReadonlySet<string>) {
      const counts = new Map<RuntimeProjectWork, number>()
      for (const key of keys) {
        for (const { entry, count } of index.get(key)?.memberships ?? []) {
          counts.set(entry.project, (counts.get(entry.project) ?? 0) + count)
        }
      }
      return counts
    },
    subscribe(listener: () => void) {
      if (!index.size) return () => {}
      listeners.add(listener)
      if (!stopLifecycle) {
        stopLifecycle = lifecycleStore.subscribeTaskChanges(refresh)
        stopUnread = unreadKeySource?.subscribeKeyChanges(refresh)
        if (
          detached ||
          lifecycleStore.getSidebarSnapshot() !== observedLifecycle ||
          (unreadKeySource?.getSnapshot() ?? EMPTY_KEYS) !== observedUnread
        ) {
          refresh(index.keys())
        }
        detached = false
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size) return
        stopLifecycle?.()
        stopUnread?.()
        stopLifecycle = undefined
        stopUnread = undefined
        detached = true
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
  const source = useMemo(
    () => createRuntimeSidebarProjectStatusSource(projects, lifecycleStore, unreadKeySource),
    [projects, lifecycleStore, unreadKeySource]
  )
  useSyncExternalStore(source.subscribe, source.getVersion, source.getVersion)
  const unreadCounts = useMemo(
    () => (unreadKeySource ? null : source.countUnreadKeys(unreadTaskKeys)),
    [source, unreadKeySource, unreadTaskKeys]
  )
  return useCallback(
    (project?: RuntimeProjectWork) => {
      const status = source.getStatus(project)
      if (!unreadCounts || !project) return status
      const unreadCount = unreadCounts.get(project) ?? 0
      return unreadCount === status.unreadCount ? status : { ...status, unreadCount }
    },
    [source, unreadCounts]
  )
}
