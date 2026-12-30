import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import {
  useRuntimeTaskLifecycleStore,
  type RuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'
import { getRuntimeTaskLifecycleKey } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskMachine'
import { isRuntimeTaskExecutionRunning } from '@/features/workbench/runtimeTaskLifecycle/projection'
import { runtimeProjectUiId } from '@/lib/runtime-project'
import type {
  DeviceInfo,
  RuntimeProjectWork,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
} from '@/types/api'
import { isRuntimeTaskWaiting } from './desktopSidebarHelpers'
import {
  getActiveArchiveHostKeys,
  subscribeActiveArchiveHostKeys,
} from './pendingRuntimeTaskArchives'
import {
  buildRuntimeSidebarDelegationGroups,
  getCachedProjectDelegationGroups,
  getNonEmptyDelegationGroups,
  getStableDeviceAliases,
  type RuntimeSidebarDelegationGroup,
} from './runtimeSidebarDelegationTree'
import {
  getRuntimeTaskAddress,
  isRuntimeTaskSelected,
  type RuntimeSidebarTaskItem,
} from './runtimeTaskSidebarHelpers'

export interface DelegationContainerScope {
  mounted: ReadonlySet<string>
  known?: ReadonlySet<string>
}

export interface SidebarDelegationExpansionState {
  scope: string
  expandedKeys: ReadonlySet<string>
  seenActiveChildKeys: ReadonlySet<string>
  expandedContainerByKey: ReadonlyMap<string, string>
  seenActiveContainerByKey: ReadonlyMap<string, string>
  lastSelectedChildKey: string | null
  lastSelectedChildContainerKey: string | null
  lastSelectedChildLifecycleKey: string | null
  reconciledGroups?: readonly RuntimeSidebarDelegationGroup[]
  reconciledTask?: RuntimeTaskAddress | null
  reconciledActiveChildKeys?: ReadonlySet<string>
  reconciledMountedContainers?: ReadonlySet<string>
  reconciledKnownContainers?: ReadonlySet<string>
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
const EMPTY_DELEGATION_GROUPS: readonly RuntimeSidebarDelegationGroup[] = []
const EMPTY_TASK_ITEMS: RuntimeSidebarTaskItem[] = []
const subscribeNoop = () => () => {}
const getEmptyStringSet = () => EMPTY_STRING_SET

const taskItemsByLifecycleKeyCache = new WeakMap<
  readonly RuntimeSidebarTaskItem[],
  ReadonlyMap<string, RuntimeSidebarTaskItem[]>
>()

function getTaskItemsByLifecycleKey(
  items: readonly RuntimeSidebarTaskItem[]
): ReadonlyMap<string, RuntimeSidebarTaskItem[]> {
  const cached = taskItemsByLifecycleKeyCache.get(items)
  if (cached) return cached
  const byKey = new Map<string, RuntimeSidebarTaskItem[]>()
  for (const item of items) {
    const key = getRuntimeTaskLifecycleKey(getRuntimeTaskAddress(item.workspace, item.task))
    const existing = byKey.get(key)
    if (existing) existing.push(item)
    else byKey.set(key, [item])
  }
  taskItemsByLifecycleKeyCache.set(items, byKey)
  return byKey
}

/**
 * Resolves only the tasks with active pending-archive / confirmation hosts inside a collapsed
 * project in O(|active|) time. When `projectArchiveHostTaskKeys` is supplied by
 * `useRuntimeSidebarProjectStatuses`, avoids subscribing collapsed projects to the global store.
 */
export function useCollapsedProjectArchiveHostItems(
  expanded: boolean,
  items: readonly RuntimeSidebarTaskItem[],
  projectArchiveHostTaskKeys?: ReadonlySet<string>
): readonly RuntimeSidebarTaskItem[] {
  const lifecycleStore = useRuntimeTaskLifecycleStore()
  const useFallbackSubscription = !expanded && projectArchiveHostTaskKeys === undefined
  const subscribeFallback = useCallback(
    (listener: () => void) =>
      useFallbackSubscription ? subscribeActiveArchiveHostKeys(listener) : subscribeNoop(),
    [useFallbackSubscription]
  )
  const fallbackArchiveHostKeys = useSyncExternalStore(
    subscribeFallback,
    useFallbackSubscription ? getActiveArchiveHostKeys : getEmptyStringSet,
    getEmptyStringSet
  )
  return useMemo(() => {
    if (expanded) return EMPTY_TASK_ITEMS
    if (projectArchiveHostTaskKeys !== undefined) {
      if (projectArchiveHostTaskKeys.size === 0) return EMPTY_TASK_ITEMS
      const byLifecycleKey = getTaskItemsByLifecycleKey(items)
      const matched: RuntimeSidebarTaskItem[] = []
      for (const lifecycleKey of projectArchiveHostTaskKeys) {
        const found = byLifecycleKey.get(lifecycleKey)
        if (found) matched.push(...found)
      }
      return matched.length > 0 ? matched : EMPTY_TASK_ITEMS
    }
    if (fallbackArchiveHostKeys.size === 0) return EMPTY_TASK_ITEMS
    const scopePrefix = `${lifecycleStore.notificationScope}:`
    const byLifecycleKey = getTaskItemsByLifecycleKey(items)
    const matched: RuntimeSidebarTaskItem[] = []
    for (const archiveKey of fallbackArchiveHostKeys) {
      if (!archiveKey.startsWith(scopePrefix)) continue
      const found = byLifecycleKey.get(archiveKey.slice(scopePrefix.length))
      if (found) matched.push(...found)
    }
    return matched.length > 0 ? matched : EMPTY_TASK_ITEMS
  }, [
    expanded,
    fallbackArchiveHostKeys,
    items,
    lifecycleStore.notificationScope,
    projectArchiveHostTaskKeys,
  ])
}

function sameDelegationGroupList(
  previous: readonly RuntimeSidebarDelegationGroup[] | undefined,
  next: readonly RuntimeSidebarDelegationGroup[]
): boolean {
  if (!previous) return false
  if (previous === next) return true
  if (previous.length !== next.length) return false
  for (let index = 0; index < next.length; index += 1) {
    if (previous[index] !== next[index]) return false
  }
  return true
}

export function collectNonEmptyDelegationGroups(
  regularChatDelegationGroups: readonly RuntimeSidebarDelegationGroup[],
  projectDelegationGroupsById: ReadonlyMap<number, RuntimeSidebarDelegationGroup[]>,
  previous?: readonly RuntimeSidebarDelegationGroup[]
): readonly RuntimeSidebarDelegationGroup[] {
  const chatDelegated = getNonEmptyDelegationGroups(regularChatDelegationGroups)
  let singleSource: readonly RuntimeSidebarDelegationGroup[] | null =
    chatDelegated.length > 0 ? chatDelegated : null
  let merged: RuntimeSidebarDelegationGroup[] | null = null
  for (const projectGroups of projectDelegationGroupsById.values()) {
    const delegated = getNonEmptyDelegationGroups(projectGroups)
    if (delegated.length === 0) continue
    if (merged !== null) {
      merged.push(...delegated)
    } else if (singleSource !== null) {
      merged = [...singleSource, ...delegated]
    } else {
      singleSource = delegated
    }
  }
  const next = merged ?? singleSource ?? EMPTY_DELEGATION_GROUPS
  return sameDelegationGroupList(previous, next) ? previous! : next
}

export function createInitialDelegationExpansionState(
  scope: string
): SidebarDelegationExpansionState {
  return {
    scope,
    expandedKeys: new Set(),
    seenActiveChildKeys: new Set(),
    expandedContainerByKey: new Map(),
    seenActiveContainerByKey: new Map(),
    lastSelectedChildKey: null,
    lastSelectedChildContainerKey: null,
    lastSelectedChildLifecycleKey: null,
  }
}

export function getDelegationActiveChildKey(groupKey: string, childLifecycleKey: string): string {
  return `${groupKey}\0${childLifecycleKey}`
}

function sameStringSets(previous: ReadonlySet<string> | null, next: ReadonlySet<string>): boolean {
  if (!previous || previous.size !== next.size) return false
  for (const value of next) {
    if (!previous.has(value)) return false
  }
  return true
}

interface IndexedDelegatedChild {
  groupKey: string
  child: RuntimeSidebarDelegationGroup['children'][number]
  activeKey: string
}

interface DelegationGroupIndex {
  validParentKeys: ReadonlySet<string>
  childrenByLifecycleKey: ReadonlyMap<string, IndexedDelegatedChild[]>
  groupKeyByActiveChildKey: ReadonlyMap<string, string>
  containerByParentKey: ReadonlyMap<string, string>
  containerByActiveChildKey: ReadonlyMap<string, string>
}

const delegationGroupIndexCache = new WeakMap<
  readonly RuntimeSidebarDelegationGroup[],
  DelegationGroupIndex
>()

function getDelegationGroupIndex(
  groups: readonly RuntimeSidebarDelegationGroup[]
): DelegationGroupIndex {
  const cached = delegationGroupIndexCache.get(groups)
  if (cached) return cached

  const validParentKeys = new Set<string>()
  const childrenByLifecycleKey = new Map<string, IndexedDelegatedChild[]>()
  const groupKeyByActiveChildKey = new Map<string, string>()
  const containerByParentKey = new Map<string, string>()
  const containerByActiveChildKey = new Map<string, string>()

  for (const group of groups) {
    if (group.children.length === 0) continue
    validParentKeys.add(group.key)
    if (group.containerKey !== undefined) {
      containerByParentKey.set(group.key, group.containerKey)
    }
    for (const child of group.children) {
      const lifecycleKey = getRuntimeTaskLifecycleKey(
        getRuntimeTaskAddress(child.workspace, child.task)
      )
      const activeKey = getDelegationActiveChildKey(group.key, lifecycleKey)
      groupKeyByActiveChildKey.set(activeKey, group.key)
      if (group.containerKey !== undefined) {
        containerByActiveChildKey.set(activeKey, group.containerKey)
      }
      const entry: IndexedDelegatedChild = { groupKey: group.key, child, activeKey }
      const existing = childrenByLifecycleKey.get(lifecycleKey)
      if (existing) existing.push(entry)
      else childrenByLifecycleKey.set(lifecycleKey, [entry])
    }
  }

  const index: DelegationGroupIndex = {
    validParentKeys,
    childrenByLifecycleKey,
    groupKeyByActiveChildKey,
    containerByParentKey,
    containerByActiveChildKey,
  }
  delegationGroupIndexCache.set(groups, index)
  return index
}

interface ChildLifecycleEntry {
  lifecycleKey: string
  activeKey: string
  address: RuntimeTaskAddress
  task: RuntimeTaskSummary
}

interface DelegatedActiveChildSource {
  getSnapshot: () => ReadonlySet<string>
  subscribe: (listener: () => void) => () => void
}

function isChildActive(
  store: RuntimeTaskLifecycleStore,
  snapshot: ReturnType<RuntimeTaskLifecycleStore['getSnapshot']>,
  entry: ChildLifecycleEntry
): boolean {
  const taskLifecycle = store.selectTask(snapshot, entry.address)
  return taskLifecycle
    ? taskLifecycle.derived.shouldShowSidebarWaiting === true ||
        taskLifecycle.derived.shouldShowSidebarRunning === true
    : isRuntimeTaskWaiting(entry.task) || isRuntimeTaskExecutionRunning(entry.task)
}

/**
 * Incremental `subscribeTaskChanges`-backed active-child source.
 * Each lifecycle event and catch-up sync visits only changed or live-active keys in O(Δ).
 */
function createDelegatedActiveChildSource(
  groups: readonly RuntimeSidebarDelegationGroup[],
  store: RuntimeTaskLifecycleStore,
  deviceAliases: ReadonlyMap<string, string>
): DelegatedActiveChildSource {
  const entriesByLifecycleKey = new Map<string, ChildLifecycleEntry[]>()
  const addEntry = (key: string, entry: ChildLifecycleEntry) => {
    const existing = entriesByLifecycleKey.get(key)
    if (existing) existing.push(entry)
    else entriesByLifecycleKey.set(key, [entry])
  }
  for (const group of groups) {
    for (const child of group.children) {
      const address = getRuntimeTaskAddress(child.workspace, child.task)
      const rawLifecycleKey = getRuntimeTaskLifecycleKey(address)
      const canonicalDevice = deviceAliases.get(address.deviceId) ?? address.deviceId
      const canonicalLifecycleKey =
        canonicalDevice === address.deviceId
          ? rawLifecycleKey
          : getRuntimeTaskLifecycleKey({ ...address, deviceId: canonicalDevice })
      const entry: ChildLifecycleEntry = {
        lifecycleKey: canonicalLifecycleKey,
        activeKey: getDelegationActiveChildKey(group.key, rawLifecycleKey),
        address,
        task: child.task,
      }
      addEntry(canonicalLifecycleKey, entry)
      if (rawLifecycleKey !== canonicalLifecycleKey) {
        addEntry(rawLifecycleKey, entry)
      }
    }
  }

  if (entriesByLifecycleKey.size === 0) {
    return {
      getSnapshot: () => EMPTY_STRING_SET,
      subscribe: () => () => {},
    }
  }

  let observedTasks = store.getSnapshot().tasks
  let observedSidebar = store.getSidebarSnapshot()
  const activeKeys = new Set<string>()
  const activeLifecycleKeys = new Set<string>()
  const initialSnapshot = store.getSnapshot()
  for (const entries of entriesByLifecycleKey.values()) {
    for (const entry of entries) {
      if (isChildActive(store, initialSnapshot, entry)) {
        activeKeys.add(entry.activeKey)
        activeLifecycleKeys.add(entry.lifecycleKey)
      }
    }
  }
  let snapshotSet: ReadonlySet<string> = new Set(activeKeys)
  const listeners = new Set<() => void>()
  let stopStore: (() => void) | undefined

  function applyChangedKeys(keys: Iterable<string>) {
    const lifecycleSnapshot = store.getSnapshot()
    let changed = false
    for (const key of keys) {
      const entries = entriesByLifecycleKey.get(key)
      if (!entries) continue
      let anyActiveForKey = false
      for (const entry of entries) {
        const active = isChildActive(store, lifecycleSnapshot, entry)
        if (active) anyActiveForKey = true
        const had = activeKeys.has(entry.activeKey)
        if (active && !had) {
          activeKeys.add(entry.activeKey)
          changed = true
        } else if (!active && had) {
          activeKeys.delete(entry.activeKey)
          changed = true
        }
      }
      if (anyActiveForKey) activeLifecycleKeys.add(key)
      else activeLifecycleKeys.delete(key)
    }
    observedTasks = lifecycleSnapshot.tasks
    observedSidebar = store.getSidebarSnapshot()
    if (changed) {
      snapshotSet = new Set(activeKeys)
      listeners.forEach(listener => listener())
    }
  }

  function synchronize() {
    const nextSidebar = store.getSidebarSnapshot()
    const keys = new Set<string>(activeLifecycleKeys)
    for (const set of [
      observedSidebar.runningTaskKeys,
      observedSidebar.waitingTaskKeys,
      nextSidebar.runningTaskKeys,
      nextSidebar.waitingTaskKeys,
    ]) {
      for (const key of set) {
        if (entriesByLifecycleKey.has(key)) keys.add(key)
      }
    }
    applyChangedKeys(keys)
  }

  return {
    getSnapshot: () => snapshotSet,
    subscribe(listener) {
      listeners.add(listener)
      if (!stopStore) {
        if (observedTasks !== store.getSnapshot().tasks) {
          synchronize()
        }
        stopStore = store.subscribeTaskChanges((changedKeys, before, after) => {
          if (before !== observedTasks || after !== store.getSnapshot().tasks) {
            synchronize()
            return
          }
          applyChangedKeys(changedKeys)
        })
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0 && stopStore) {
          stopStore()
          stopStore = undefined
        }
      }
    },
  }
}

function useDelegatedActiveChildKeys(
  groups: readonly RuntimeSidebarDelegationGroup[],
  deviceAliases: ReadonlyMap<string, string>
): ReadonlySet<string> {
  const store = useRuntimeTaskLifecycleStore()
  const source = useMemo(
    () => createDelegatedActiveChildSource(groups, store, deviceAliases),
    [deviceAliases, groups, store]
  )
  return useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot)
}

function collectFallbackActiveChildKeys(
  groups: readonly RuntimeSidebarDelegationGroup[],
  runningTaskKeys?: ReadonlySet<string>,
  waitingTaskKeys?: ReadonlySet<string>
): ReadonlySet<string> {
  const active = new Set<string>()
  for (const group of groups) {
    for (const child of group.children) {
      const lifecycleKey = getRuntimeTaskLifecycleKey(
        getRuntimeTaskAddress(child.workspace, child.task)
      )
      if (
        runningTaskKeys?.has(lifecycleKey) ||
        waitingTaskKeys?.has(lifecycleKey) ||
        isRuntimeTaskExecutionRunning(child.task) ||
        isRuntimeTaskWaiting(child.task)
      ) {
        active.add(getDelegationActiveChildKey(group.key, lifecycleKey))
      }
    }
  }
  return active
}

function sameStringMap(
  previous: ReadonlyMap<string, string>,
  next: ReadonlyMap<string, string>
): boolean {
  if (previous.size !== next.size) return false
  for (const [key, value] of next) {
    if (previous.get(key) !== value) return false
  }
  return true
}

export function reconcileDelegationExpansionState(
  state: SidebarDelegationExpansionState,
  scope: string,
  groups: readonly RuntimeSidebarDelegationGroup[],
  currentRuntimeTask: RuntimeTaskAddress | null | undefined,
  activeChildKeys?: ReadonlySet<string>,
  runningTaskKeys?: ReadonlySet<string>,
  waitingTaskKeys?: ReadonlySet<string>,
  containerScope?: DelegationContainerScope
): SidebarDelegationExpansionState {
  // Fast-path O(1) skip when inputs match the last committed reconciliation snapshot.
  if (
    activeChildKeys !== undefined &&
    state.scope === scope &&
    state.reconciledGroups === groups &&
    state.reconciledTask === (currentRuntimeTask ?? null) &&
    state.reconciledActiveChildKeys === activeChildKeys &&
    state.reconciledMountedContainers === containerScope?.mounted &&
    state.reconciledKnownContainers === containerScope?.known
  ) {
    return state
  }

  const base = state.scope === scope ? state : createInitialDelegationExpansionState(scope)
  const resolvedActiveChildKeys =
    activeChildKeys ?? collectFallbackActiveChildKeys(groups, runningTaskKeys, waitingTaskKeys)
  const groupIndex = getDelegationGroupIndex(groups)
  const prevGroupIndex = base.reconciledGroups
    ? getDelegationGroupIndex(base.reconciledGroups)
    : null
  const isSuspendedContainer = (containerKey: string | undefined): boolean =>
    Boolean(
      containerKey &&
      containerScope &&
      !containerScope.mounted.has(containerKey) &&
      (!containerScope.known || containerScope.known.has(containerKey))
    )

  // O(1) selected-child lookup via pre-indexed lifecycle key.
  const selectedLifecycleKey = currentRuntimeTask
    ? getRuntimeTaskLifecycleKey(currentRuntimeTask)
    : null
  let selectedChildSelectionKey: string | null = null
  let selectedChildParentKey: string | null = null
  if (currentRuntimeTask && selectedLifecycleKey) {
    const matchingChildren = groupIndex.childrenByLifecycleKey.get(selectedLifecycleKey)
    if (matchingChildren) {
      for (const entry of matchingChildren) {
        if (isRuntimeTaskSelected(currentRuntimeTask, entry.child.workspace, entry.child.task)) {
          selectedChildSelectionKey = `${entry.groupKey}\0${entry.child.workspace.deviceId}\0${entry.child.task.taskId}`
          selectedChildParentKey = entry.groupKey
          break
        }
      }
    }
  }

  // O(|expanded|) stale-key pruning: preserve expanded keys whose container is collapsed (suspended),
  // while pruning keys removed from mounted containers or deleted projects.
  let nextExpanded: Set<string> | null = null
  for (const key of base.expandedKeys) {
    if (groupIndex.validParentKeys.has(key)) continue
    const containerKey =
      base.expandedContainerByKey.get(key) ?? prevGroupIndex?.containerByParentKey.get(key)
    if (isSuspendedContainer(containerKey)) continue
    nextExpanded ??= new Set(base.expandedKeys)
    nextExpanded.delete(key)
  }

  // O(|active|) newly-active parent detection (only active child keys, never all children).
  for (const childActiveKey of resolvedActiveChildKeys) {
    if (base.seenActiveChildKeys.has(childActiveKey)) continue
    const parentKey = groupIndex.groupKeyByActiveChildKey.get(childActiveKey)
    if (!parentKey) continue
    nextExpanded ??= new Set(base.expandedKeys)
    nextExpanded.add(parentKey)
  }

  let nextLastSelectedChildKey = base.lastSelectedChildKey
  let nextLastSelectedChildContainerKey = base.lastSelectedChildContainerKey
  let nextLastSelectedChildLifecycleKey = base.lastSelectedChildLifecycleKey
  if (selectedChildSelectionKey !== null) {
    const selectedContainerKey = selectedChildParentKey
      ? (groupIndex.containerByParentKey.get(selectedChildParentKey) ?? null)
      : null
    if (selectedChildSelectionKey !== base.lastSelectedChildKey) {
      nextLastSelectedChildKey = selectedChildSelectionKey
      if (selectedChildParentKey) {
        nextExpanded ??= new Set(base.expandedKeys)
        nextExpanded.add(selectedChildParentKey)
      }
    }
    nextLastSelectedChildContainerKey = selectedContainerKey
    nextLastSelectedChildLifecycleKey = selectedLifecycleKey
  } else if (base.lastSelectedChildKey !== null) {
    const keepSuspendedSelection =
      isSuspendedContainer(base.lastSelectedChildContainerKey ?? undefined) &&
      selectedLifecycleKey !== null &&
      selectedLifecycleKey === base.lastSelectedChildLifecycleKey
    if (!keepSuspendedSelection) {
      nextLastSelectedChildKey = null
      nextLastSelectedChildContainerKey = null
      nextLastSelectedChildLifecycleKey = null
    }
  }

  // Keep currently-active child keys plus any seen keys belonging to suspended (collapsed)
  // containers so collapsing/re-expanding a project never resets manual collapse state.
  const nextSeenActive = new Set<string>(resolvedActiveChildKeys)
  const nextSeenActiveContainerByKey = new Map<string, string>()
  for (const childActiveKey of resolvedActiveChildKeys) {
    const containerKey =
      groupIndex.containerByActiveChildKey.get(childActiveKey) ??
      base.seenActiveContainerByKey.get(childActiveKey)
    if (containerKey !== undefined) {
      nextSeenActiveContainerByKey.set(childActiveKey, containerKey)
    }
  }
  for (const childActiveKey of base.seenActiveChildKeys) {
    if (nextSeenActive.has(childActiveKey)) continue
    const containerKey =
      base.seenActiveContainerByKey.get(childActiveKey) ??
      prevGroupIndex?.containerByActiveChildKey.get(childActiveKey)
    if (!isSuspendedContainer(containerKey)) continue
    nextSeenActive.add(childActiveKey)
    if (containerKey !== undefined) {
      nextSeenActiveContainerByKey.set(childActiveKey, containerKey)
    }
  }

  const finalExpanded = nextExpanded ?? base.expandedKeys
  const nextExpandedContainerByKey = new Map<string, string>()
  for (const key of finalExpanded) {
    const containerKey =
      groupIndex.containerByParentKey.get(key) ??
      base.expandedContainerByKey.get(key) ??
      prevGroupIndex?.containerByParentKey.get(key)
    if (containerKey !== undefined) {
      nextExpandedContainerByKey.set(key, containerKey)
    }
  }

  const seenChanged = !sameStringSets(base.seenActiveChildKeys, nextSeenActive)
  const expandedContainersChanged = !sameStringMap(
    base.expandedContainerByKey,
    nextExpandedContainerByKey
  )
  const seenContainersChanged = !sameStringMap(
    base.seenActiveContainerByKey,
    nextSeenActiveContainerByKey
  )

  if (
    base === state &&
    nextExpanded === null &&
    !seenChanged &&
    !expandedContainersChanged &&
    !seenContainersChanged &&
    nextLastSelectedChildKey === base.lastSelectedChildKey &&
    nextLastSelectedChildContainerKey === base.lastSelectedChildContainerKey &&
    nextLastSelectedChildLifecycleKey === base.lastSelectedChildLifecycleKey &&
    state.reconciledGroups !== undefined
  ) {
    return state
  }

  return {
    scope,
    expandedKeys: finalExpanded,
    seenActiveChildKeys: seenChanged ? nextSeenActive : base.seenActiveChildKeys,
    expandedContainerByKey: expandedContainersChanged
      ? nextExpandedContainerByKey
      : base.expandedContainerByKey,
    seenActiveContainerByKey: seenContainersChanged
      ? nextSeenActiveContainerByKey
      : base.seenActiveContainerByKey,
    lastSelectedChildKey: nextLastSelectedChildKey,
    lastSelectedChildContainerKey: nextLastSelectedChildContainerKey,
    lastSelectedChildLifecycleKey: nextLastSelectedChildLifecycleKey,
    reconciledGroups: groups,
    reconciledTask: currentRuntimeTask ?? null,
    reconciledActiveChildKeys: resolvedActiveChildKeys,
    reconciledMountedContainers: containerScope?.mounted,
    reconciledKnownContainers: containerScope?.known,
  }
}

function getKnownParentContainerKey(
  state: SidebarDelegationExpansionState,
  parentKey: string,
  explicitContainerKey?: string
): string | undefined {
  return (
    explicitContainerKey ??
    state.expandedContainerByKey.get(parentKey) ??
    (state.reconciledGroups
      ? getDelegationGroupIndex(state.reconciledGroups).containerByParentKey.get(parentKey)
      : undefined)
  )
}

export function toggleDelegationParent(
  state: SidebarDelegationExpansionState,
  parentKey: string,
  explicitContainerKey?: string
): SidebarDelegationExpansionState {
  const nextExpanded = new Set(state.expandedKeys)
  const nextExpandedContainerByKey = new Map(state.expandedContainerByKey)
  if (nextExpanded.has(parentKey)) {
    nextExpanded.delete(parentKey)
    nextExpandedContainerByKey.delete(parentKey)
  } else {
    nextExpanded.add(parentKey)
    const containerKey = getKnownParentContainerKey(state, parentKey, explicitContainerKey)
    if (containerKey !== undefined) {
      nextExpandedContainerByKey.set(parentKey, containerKey)
    }
  }
  return {
    ...state,
    expandedKeys: nextExpanded,
    expandedContainerByKey: nextExpandedContainerByKey,
  }
}

/**
 * Accordion activation when clicking a main/parent conversation row:
 * collapses other expanded parent groups, and expands this parent (or collapses it if it was
 * already both selected/focused and expanded). Never suppresses future active children in idle
 * sibling groups.
 */
export function activateDelegationParent(
  state: SidebarDelegationExpansionState,
  parentKey: string,
  wasAlreadySelected: boolean,
  explicitContainerKey?: string
): SidebarDelegationExpansionState {
  const wasExpanded = state.expandedKeys.has(parentKey)
  const shouldExpand = !(wasAlreadySelected && wasExpanded)
  const nextExpanded = shouldExpand ? new Set<string>([parentKey]) : new Set<string>()
  const nextExpandedContainerByKey = new Map<string, string>()
  if (shouldExpand) {
    const containerKey = getKnownParentContainerKey(state, parentKey, explicitContainerKey)
    if (containerKey !== undefined) {
      nextExpandedContainerByKey.set(parentKey, containerKey)
    }
  }
  return {
    ...state,
    expandedKeys: nextExpanded,
    expandedContainerByKey: nextExpandedContainerByKey,
  }
}

export function activateDelegationChild(
  state: SidebarDelegationExpansionState,
  parentKey: string,
  explicitContainerKey?: string
): SidebarDelegationExpansionState {
  if (state.expandedKeys.has(parentKey)) {
    return state
  }
  const nextExpanded = new Set(state.expandedKeys)
  nextExpanded.add(parentKey)
  const nextExpandedContainerByKey = new Map(state.expandedContainerByKey)
  const containerKey = getKnownParentContainerKey(state, parentKey, explicitContainerKey)
  if (containerKey !== undefined) {
    nextExpandedContainerByKey.set(parentKey, containerKey)
  }
  return {
    ...state,
    expandedKeys: nextExpanded,
    expandedContainerByKey: nextExpandedContainerByKey,
  }
}

export function useSidebarDelegationExpansion(
  scope: string,
  groups: readonly RuntimeSidebarDelegationGroup[],
  currentRuntimeTask: RuntimeTaskAddress | null | undefined,
  devicesOrAliases: DeviceInfo[] | ReadonlyMap<string, string> = [],
  containerScope?: DelegationContainerScope
) {
  const deviceAliases = Array.isArray(devicesOrAliases)
    ? getStableDeviceAliases(devicesOrAliases)
    : devicesOrAliases
  const activeChildKeys = useDelegatedActiveChildKeys(groups, deviceAliases)
  const [rawState, setRawState] = useState<SidebarDelegationExpansionState>(() =>
    createInitialDelegationExpansionState(scope)
  )
  const state = useMemo(
    () =>
      reconcileDelegationExpansionState(
        rawState,
        scope,
        groups,
        currentRuntimeTask,
        activeChildKeys,
        undefined,
        undefined,
        containerScope
      ),
    [activeChildKeys, containerScope, currentRuntimeTask, groups, rawState, scope]
  )
  if (state !== rawState) {
    setRawState(state)
  }

  const onToggleParent = useCallback(
    (parentKey: string) => {
      const containerKey = getDelegationGroupIndex(groups).containerByParentKey.get(parentKey)
      setRawState(current => toggleDelegationParent(current, parentKey, containerKey))
    },
    [groups]
  )

  const onActivateParent = useCallback(
    (parentKey: string, wasAlreadySelected: boolean) => {
      const containerKey = getDelegationGroupIndex(groups).containerByParentKey.get(parentKey)
      setRawState(current =>
        activateDelegationParent(current, parentKey, wasAlreadySelected, containerKey)
      )
    },
    [groups]
  )

  const onActivateChild = useCallback(
    (parentKey: string) => {
      const containerKey = getDelegationGroupIndex(groups).containerByParentKey.get(parentKey)
      setRawState(current => activateDelegationChild(current, parentKey, containerKey))
    },
    [groups]
  )

  return {
    expandedKeys: state.expandedKeys,
    onToggleParent,
    onActivateParent,
    onActivateChild,
  }
}

export function useDesktopSidebarDelegation({
  storageScope,
  devices,
  regularChatTaskItems,
  sidebarRuntimeProjects,
  visibleExpandedProjectIds,
  collapsedReadTaskKeys,
  currentRuntimeTask,
}: {
  storageScope: string
  devices: DeviceInfo[]
  regularChatTaskItems: RuntimeSidebarTaskItem[]
  sidebarRuntimeProjects: RuntimeProjectWork[]
  visibleExpandedProjectIds: ReadonlySet<number>
  collapsedReadTaskKeys: ReadonlySet<string>
  currentRuntimeTask: RuntimeTaskAddress | null | undefined
}) {
  const deviceAliases = getStableDeviceAliases(devices)
  const regularChatDelegationGroups = useMemo(
    () => buildRuntimeSidebarDelegationGroups(regularChatTaskItems, deviceAliases, 'chats'),
    [deviceAliases, regularChatTaskItems]
  )
  const projectDelegationGroupsById = useMemo(() => {
    const byProjectId = new Map<number, RuntimeSidebarDelegationGroup[]>()
    for (const projectWork of sidebarRuntimeProjects) {
      const projectId = runtimeProjectUiId(projectWork.project)
      if (!visibleExpandedProjectIds.has(projectId)) continue
      byProjectId.set(
        projectId,
        getCachedProjectDelegationGroups(
          projectWork.deviceWorkspaces,
          collapsedReadTaskKeys,
          deviceAliases,
          `project:${projectId}`
        )
      )
    }
    return byProjectId
  }, [collapsedReadTaskKeys, deviceAliases, sidebarRuntimeProjects, visibleExpandedProjectIds])

  const knownContainerKeys = useMemo(() => {
    const known = new Set<string>(['chats'])
    for (const projectWork of sidebarRuntimeProjects) {
      known.add(`project:${runtimeProjectUiId(projectWork.project)}`)
    }
    return known
  }, [sidebarRuntimeProjects])

  const mountedContainerKeys = useMemo(() => {
    const mounted = new Set<string>(['chats'])
    for (const projectId of visibleExpandedProjectIds) {
      mounted.add(`project:${projectId}`)
    }
    return mounted
  }, [visibleExpandedProjectIds])

  const containerScope = useMemo<DelegationContainerScope>(
    () => ({ mounted: mountedContainerKeys, known: knownContainerKeys }),
    [knownContainerKeys, mountedContainerKeys]
  )

  const nextDelegationGroups = useMemo(
    () => collectNonEmptyDelegationGroups(regularChatDelegationGroups, projectDelegationGroupsById),
    [projectDelegationGroupsById, regularChatDelegationGroups]
  )
  const [stableDelegationGroups, setStableDelegationGroups] = useState(nextDelegationGroups)
  const allDelegationGroups = sameDelegationGroupList(stableDelegationGroups, nextDelegationGroups)
    ? stableDelegationGroups
    : nextDelegationGroups
  if (allDelegationGroups !== stableDelegationGroups) {
    setStableDelegationGroups(allDelegationGroups)
  }

  const {
    expandedKeys: expandedDelegationKeys,
    onToggleParent: onToggleDelegationParent,
    onActivateParent: onActivateDelegationParent,
    onActivateChild: onActivateDelegationChild,
  } = useSidebarDelegationExpansion(
    storageScope,
    allDelegationGroups,
    currentRuntimeTask,
    deviceAliases,
    containerScope
  )

  return {
    regularChatDelegationGroups,
    hasDelegatedChatGroups: getNonEmptyDelegationGroups(regularChatDelegationGroups).length > 0,
    projectDelegationGroupsById,
    expandedDelegationKeys,
    onToggleDelegationParent,
    onActivateDelegationParent,
    onActivateDelegationChild,
  }
}
