import { indexedRows, singleWorkspaceRows } from '@/features/workbench/pinSnapshot'
import { getRuntimeTaskLifecycleKey } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskMachine'
import { getUnambiguousWorkbenchDeviceAliases } from '@/lib/workbench-device'
import type { DeviceInfo, RuntimeDeviceWorkspace, RuntimeTaskSummary } from '@/types/api'
import { getRuntimeTaskSortableId, isRuntimeTaskWaiting } from './desktopSidebarHelpers'
import {
  regularSidebarTasks,
  hasNoSidebarOrigins,
  getRuntimeSidebarTaskItems,
  getRuntimeTaskAddress,
  getVisibleRuntimeSidebarTaskItems,
  isRuntimeTaskQueued,
  RUNTIME_PROJECT_TASK_PREVIEW_LIMIT,
  type RuntimeSidebarTaskItem,
} from './runtimeTaskSidebarHelpers'

export interface RuntimeSidebarDelegationGroup {
  key: string
  parent: RuntimeSidebarTaskItem
  children: RuntimeSidebarTaskItem[]
  containerKey?: string
}

interface DelegatedTaskOrigin {
  sourceTaskId: string
  sourceDeviceId: string | null
  originDeviceId: string | null
  ancestors: string[]
  rootDevice: string | null
}

const deviceAliasCache = new WeakMap<DeviceInfo[], ReadonlyMap<string, string>>()
let lastStableDeviceAliases: ReadonlyMap<string, string> = new Map()
const EMPTY_DELEGATED_GROUPS: RuntimeSidebarDelegationGroup[] = []
const nonEmptyDelegationGroupsCache = new WeakMap<
  readonly RuntimeSidebarDelegationGroup[],
  RuntimeSidebarDelegationGroup[]
>()

function sameStringMap(
  left: ReadonlyMap<string, string>,
  right: ReadonlyMap<string, string>
): boolean {
  if (left.size !== right.size) return false
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false
  }
  return true
}

export function getStableDeviceAliases(devices: DeviceInfo[]): ReadonlyMap<string, string> {
  const cached = deviceAliasCache.get(devices)
  if (cached) return cached
  const computed = getUnambiguousWorkbenchDeviceAliases(devices)
  const stable = sameStringMap(lastStableDeviceAliases, computed)
    ? lastStableDeviceAliases
    : computed
  lastStableDeviceAliases = stable
  deviceAliasCache.set(devices, stable)
  return stable
}

export function getNonEmptyDelegationGroups(
  groups: readonly RuntimeSidebarDelegationGroup[]
): RuntimeSidebarDelegationGroup[] {
  const cached = nonEmptyDelegationGroupsCache.get(groups)
  if (cached) return cached
  const nonEmpty = groups.filter(group => group.children.length > 0)
  const result = nonEmpty.length === 0 ? EMPTY_DELEGATED_GROUPS : nonEmpty
  nonEmptyDelegationGroupsCache.set(groups, result)
  return result
}

interface ProjectDelegationCacheEntry {
  collapsedReadTaskKeys: ReadonlySet<string>
  aliases: ReadonlyMap<string, string>
  containerKey?: string
  groups: RuntimeSidebarDelegationGroup[]
}

const projectDelegationGroupCache = new WeakMap<
  RuntimeDeviceWorkspace[],
  ProjectDelegationCacheEntry
>()

/**
 * Memoizes per-project delegation groups by unchanged `(deviceWorkspaces, collapsedReadTaskKeys,
 * stable device aliases, containerKey)` identity so unrelated project or device-metadata updates
 * preserve group references and WeakMap caches.
 */
export function getCachedProjectDelegationGroups(
  deviceWorkspaces: RuntimeDeviceWorkspace[],
  collapsedReadTaskKeys: ReadonlySet<string>,
  devicesOrAliases: DeviceInfo[] | ReadonlyMap<string, string>,
  containerKey?: string
): RuntimeSidebarDelegationGroup[] {
  const aliases = Array.isArray(devicesOrAliases)
    ? getStableDeviceAliases(devicesOrAliases)
    : devicesOrAliases
  const cached = projectDelegationGroupCache.get(deviceWorkspaces)
  if (
    cached &&
    cached.collapsedReadTaskKeys === collapsedReadTaskKeys &&
    cached.aliases === aliases &&
    cached.containerKey === containerKey
  ) {
    return cached.groups
  }
  const items = regularSidebarTasks(
    getRuntimeSidebarTaskItems(deviceWorkspaces),
    collapsedReadTaskKeys
  )
  const groups = buildRuntimeSidebarDelegationGroups(items, aliases, containerKey)
  projectDelegationGroupCache.set(deviceWorkspaces, {
    collapsedReadTaskKeys,
    aliases,
    containerKey,
    groups,
  })
  return groups
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function getDelegatedTaskOrigin(task: RuntimeTaskSummary): DelegatedTaskOrigin | null {
  const origin = task.runtimeHandle?.origin
  if (!origin || typeof origin !== 'object' || Array.isArray(origin)) return null
  const record = origin as Record<string, unknown>
  if (record.type !== 'stand_in_task') return null
  const sourceTaskId = nonEmptyString(record.sourceTaskId)
  const roleDelegation =
    record.roleDelegation &&
    typeof record.roleDelegation === 'object' &&
    !Array.isArray(record.roleDelegation)
      ? (record.roleDelegation as Record<string, unknown>)
      : null
  const ancestors = Array.isArray(roleDelegation?.ancestors)
    ? roleDelegation.ancestors
        .map(nonEmptyString)
        .filter((ancestor): ancestor is string => ancestor !== null)
    : []
  if (!sourceTaskId && ancestors.length === 0) return null
  return {
    sourceTaskId: sourceTaskId ?? ancestors[ancestors.length - 1]!,
    sourceDeviceId: nonEmptyString(record.sourceDeviceId),
    originDeviceId: nonEmptyString(record.deviceId),
    ancestors,
    rootDevice: nonEmptyString(roleDelegation?.rootDevice),
  }
}

function canonicalDeviceId(
  deviceId: string | null | undefined,
  aliases: ReadonlyMap<string, string>
): string {
  const trimmed = deviceId?.trim() ?? ''
  return trimmed ? (aliases.get(trimmed) ?? trimmed) : ''
}

function canonicalTaskKey(
  deviceId: string | null | undefined,
  taskId: string,
  aliases: ReadonlyMap<string, string>
): string {
  return `${canonicalDeviceId(deviceId, aliases)}\0${taskId}`
}

function isSameOriginDevice(
  candidateDeviceId: string,
  originDeviceId: string | null,
  aliases: ReadonlyMap<string, string>
): boolean {
  if (!originDeviceId) return false
  return (
    canonicalDeviceId(candidateDeviceId, aliases) === canonicalDeviceId(originDeviceId, aliases)
  )
}

function candidateDevicesForAncestor(
  origin: DelegatedTaskOrigin,
  fallbackDeviceId: string,
  isDirectSource: boolean,
  isRootAncestor: boolean,
  aliases: ReadonlyMap<string, string>
): string[] {
  const unique: string[] = []
  const push = (device: string | null) => {
    if (device && !unique.includes(device)) unique.push(device)
  }

  // Never fall back to the worker's own device when an explicit remote source/root device differs
  // from origin.deviceId, or an unrelated task with the same ID on the worker could capture this
  // child. When sourceDeviceId/rootDevice matches origin.deviceId (same-device local delegation),
  // also include fallbackDeviceId so historical tasks match after local device-ID rotations.
  if (isDirectSource && origin.sourceDeviceId) {
    push(origin.sourceDeviceId)
    if (isSameOriginDevice(origin.sourceDeviceId, origin.originDeviceId, aliases)) {
      push(fallbackDeviceId)
    }
    return unique
  }
  if (isRootAncestor && origin.rootDevice) {
    push(origin.rootDevice)
    if (isSameOriginDevice(origin.rootDevice, origin.originDeviceId, aliases)) {
      push(fallbackDeviceId)
    }
    return unique
  }
  const raw = isRootAncestor
    ? [origin.sourceDeviceId, origin.originDeviceId, fallbackDeviceId]
    : [origin.sourceDeviceId, origin.originDeviceId, fallbackDeviceId, origin.rootDevice]
  for (const device of raw) {
    push(device)
  }
  return unique
}

function findMatchingParentIndex(
  item: RuntimeSidebarTaskItem,
  itemIndex: number,
  origin: DelegatedTaskOrigin,
  indexByCanonicalKey: ReadonlyMap<string, number>,
  aliases: ReadonlyMap<string, string>
): number | null {
  const candidates: Array<{ taskId: string; isDirectSource: boolean; isRoot: boolean }> = [
    {
      taskId: origin.sourceTaskId,
      isDirectSource: true,
      isRoot: origin.ancestors.length === 1 && origin.ancestors[0] === origin.sourceTaskId,
    },
  ]
  for (let index = origin.ancestors.length - 1; index >= 0; index -= 1) {
    const ancestorId = origin.ancestors[index]!
    if (ancestorId === origin.sourceTaskId) continue
    candidates.push({ taskId: ancestorId, isDirectSource: false, isRoot: index === 0 })
  }

  for (const candidate of candidates) {
    const devices = candidateDevicesForAncestor(
      origin,
      item.workspace.deviceId,
      candidate.isDirectSource,
      candidate.isRoot,
      aliases
    )
    for (const deviceId of devices) {
      const key = canonicalTaskKey(deviceId, candidate.taskId, aliases)
      const parentIndex = indexByCanonicalKey.get(key)
      if (parentIndex !== undefined && parentIndex !== itemIndex) {
        return parentIndex
      }
    }
  }
  return null
}

/**
 * Groups visible delegated `stand_in_task` conversations under their nearest visible parent
 * conversation in the same list in O(N * α(N)). Preserves input order among roots and sibling
 * children, flattening multi-level descendants in DFS pre-order so narrow sidebars stay readable.
 */
export function buildRuntimeSidebarDelegationGroups(
  items: RuntimeSidebarTaskItem[],
  devicesOrAliases: DeviceInfo[] | ReadonlyMap<string, string>,
  containerKey?: string
): RuntimeSidebarDelegationGroup[] {
  if (items.length === 0) return []
  // No row can become a child without an origin. Keep the common case lazy
  // and avoid allocating union-find state for every visible conversation.
  if (hasNoSidebarOrigins(items)) {
    const asGroup = (parent: RuntimeSidebarTaskItem): RuntimeSidebarDelegationGroup => ({
      key: getRuntimeTaskSortableId(parent.workspace, parent.task),
      parent,
      children: [],
      ...(containerKey !== undefined ? { containerKey } : {}),
    })
    const single = singleWorkspaceRows.has(items)
    const resolved = new Map<number, RuntimeSidebarDelegationGroup>()
    // Mixed devices need every row for device grouping and drop anchors.
    const groups = single
      ? indexedRows(items.length, index => {
          const cached = resolved.get(index)
          if (cached) return cached
          const group = asGroup(items[index])
          resolved.set(index, group)
          return group
        })
      : items.map(asGroup)
    if (single) singleWorkspaceRows.add(groups)
    nonEmptyDelegationGroupsCache.set(groups, EMPTY_DELEGATED_GROUPS)
    return groups
  }
  const aliases = Array.isArray(devicesOrAliases)
    ? getStableDeviceAliases(devicesOrAliases)
    : devicesOrAliases
  const indexByCanonicalKey = new Map<string, number>()

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!
    const key = canonicalTaskKey(item.workspace.deviceId, item.task.taskId, aliases)
    if (!indexByCanonicalKey.has(key)) {
      indexByCanonicalKey.set(key, index)
    }
  }

  // Path-compressed union-find guarantees O(α(N)) cycle detection even on long chains.
  const componentRoot = Array.from({ length: items.length }, (_, index) => index)
  const findComponentRoot = (index: number): number => {
    let root = index
    while (componentRoot[root] !== root) {
      root = componentRoot[root]!
    }
    let current = index
    while (componentRoot[current] !== root) {
      const next = componentRoot[current]!
      componentRoot[current] = root
      current = next
    }
    return root
  }

  const parentByChildIndex = new Map<number, number>()
  const directChildrenByParentIndex = new Map<number, number[]>()

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!
    const origin = getDelegatedTaskOrigin(item.task)
    if (!origin) continue
    const parentIndex = findMatchingParentIndex(item, index, origin, indexByCanonicalKey, aliases)
    if (parentIndex === null) continue
    const childRoot = findComponentRoot(index)
    const parentRoot = findComponentRoot(parentIndex)
    if (childRoot === parentRoot) continue
    componentRoot[childRoot] = parentRoot
    parentByChildIndex.set(index, parentIndex)
    const siblings = directChildrenByParentIndex.get(parentIndex)
    if (siblings) siblings.push(index)
    else directChildrenByParentIndex.set(parentIndex, [index])
  }

  if (parentByChildIndex.size === 0) {
    return items.map(item => ({
      key: getRuntimeTaskSortableId(item.workspace, item.task),
      parent: item,
      children: [],
      ...(containerKey !== undefined ? { containerKey } : {}),
    }))
  }

  const collectDescendants = (rootIndex: number): RuntimeSidebarTaskItem[] => {
    const descendants: RuntimeSidebarTaskItem[] = []
    const visit = (parentIndex: number) => {
      for (const childIndex of directChildrenByParentIndex.get(parentIndex) ?? []) {
        descendants.push(items[childIndex]!)
        visit(childIndex)
      }
    }
    visit(rootIndex)
    return descendants
  }

  const groups: RuntimeSidebarDelegationGroup[] = []
  for (let index = 0; index < items.length; index += 1) {
    if (parentByChildIndex.has(index)) continue
    const item = items[index]!
    groups.push({
      key: getRuntimeTaskSortableId(item.workspace, item.task),
      parent: item,
      children: collectDescendants(index),
      ...(containerKey !== undefined ? { containerKey } : {}),
    })
  }
  return groups
}

interface DelegationVisibilityIndex {
  parentItems: RuntimeSidebarTaskItem[]
  groupByParent: Map<RuntimeSidebarTaskItem, RuntimeSidebarDelegationGroup>
  parentLifecycleKeysByChildTaskId: Map<string, string[]>
  parentLifecycleKeysByChildLifecycleKey: Map<string, string[]>
  alwaysPromotedParentLifecycleKeys: string[]
}

const delegationVisibilityIndexes = new WeakMap<
  RuntimeSidebarDelegationGroup[],
  DelegationVisibilityIndex
>()

function addIndexedValue(map: Map<string, string[]>, key: string, value: string) {
  const existing = map.get(key)
  if (existing) {
    if (!existing.includes(value)) existing.push(value)
  } else {
    map.set(key, [value])
  }
}

function getDelegationVisibilityIndex(
  groups: RuntimeSidebarDelegationGroup[]
): DelegationVisibilityIndex {
  const cached = delegationVisibilityIndexes.get(groups)
  if (cached) return cached

  const parentItems: RuntimeSidebarTaskItem[] = []
  const groupByParent = new Map<RuntimeSidebarTaskItem, RuntimeSidebarDelegationGroup>()
  const parentLifecycleKeysByChildTaskId = new Map<string, string[]>()
  const parentLifecycleKeysByChildLifecycleKey = new Map<string, string[]>()
  const alwaysPromotedParentLifecycleKeySet = new Set<string>()

  for (const group of groups) {
    parentItems.push(group.parent)
    groupByParent.set(group.parent, group)
    if (group.children.length === 0) continue

    const parentLifecycleKey = getRuntimeTaskLifecycleKey(
      getRuntimeTaskAddress(group.parent.workspace, group.parent.task)
    )
    for (const child of group.children) {
      addIndexedValue(parentLifecycleKeysByChildTaskId, child.task.taskId, parentLifecycleKey)
      const childLifecycleKey = getRuntimeTaskLifecycleKey(
        getRuntimeTaskAddress(child.workspace, child.task)
      )
      addIndexedValue(parentLifecycleKeysByChildLifecycleKey, childLifecycleKey, parentLifecycleKey)
      if (isRuntimeTaskQueued(child.task) || isRuntimeTaskWaiting(child.task)) {
        alwaysPromotedParentLifecycleKeySet.add(parentLifecycleKey)
      }
    }
  }

  const index: DelegationVisibilityIndex = {
    parentItems,
    groupByParent,
    parentLifecycleKeysByChildTaskId,
    parentLifecycleKeysByChildLifecycleKey,
    alwaysPromotedParentLifecycleKeys: [...alwaysPromotedParentLifecycleKeySet],
  }
  delegationVisibilityIndexes.set(groups, index)
  return index
}

export function getDelegationParentItems(
  groups: RuntimeSidebarDelegationGroup[]
): RuntimeSidebarTaskItem[] {
  return groups.length === 0 ? [] : getDelegationVisibilityIndex(groups).parentItems
}

/**
 * Applies project preview limits to top-level delegation groups so delegated children do not
 * consume preview slots, while promoting any parent group that contains the active, running,
 * waiting, or queued child in O(k) without overwriting `alwaysVisibleTaskId` or invalidating
 * the underlying visibility index cache.
 */
export function getVisibleRuntimeSidebarDelegationGroups(
  groups: RuntimeSidebarDelegationGroup[],
  visibleLimit = RUNTIME_PROJECT_TASK_PREVIEW_LIMIT,
  alwaysVisibleTaskId?: string | null,
  projectRunningTaskKeys?: ReadonlySet<string>,
  projectWaitingTaskKeys?: ReadonlySet<string>,
  alwaysVisibleTaskLifecycleKey?: string | null
): RuntimeSidebarDelegationGroup[] {
  if (groups.length === 0) return []
  const index = getDelegationVisibilityIndex(groups)

  let promotedRunningKeys: Set<string> | undefined
  const ensurePromotedRunningKeys = () => {
    if (!promotedRunningKeys) {
      promotedRunningKeys = new Set(projectRunningTaskKeys)
    }
    return promotedRunningKeys
  }

  // Promote matching parent(s) via lifecycle keys while keeping `alwaysVisibleTaskId` intact so
  // a selected parent on another device with the same taskId is never displaced.
  if (alwaysVisibleTaskLifecycleKey) {
    const parentKeys = index.parentLifecycleKeysByChildLifecycleKey.get(
      alwaysVisibleTaskLifecycleKey
    )
    if (parentKeys) {
      const target = ensurePromotedRunningKeys()
      for (const parentKey of parentKeys) target.add(parentKey)
    }
  } else if (alwaysVisibleTaskId != null) {
    const parentKeys = index.parentLifecycleKeysByChildTaskId.get(alwaysVisibleTaskId)
    if (parentKeys) {
      const target = ensurePromotedRunningKeys()
      for (const parentKey of parentKeys) target.add(parentKey)
    }
  }

  const promoteMatchingChildren = (keys?: ReadonlySet<string>) => {
    if (!keys || keys.size === 0) return
    for (const key of keys) {
      const parentKeys = index.parentLifecycleKeysByChildLifecycleKey.get(key)
      if (!parentKeys) continue
      const target = ensurePromotedRunningKeys()
      for (const parentKey of parentKeys) target.add(parentKey)
    }
  }
  promoteMatchingChildren(projectRunningTaskKeys)
  promoteMatchingChildren(projectWaitingTaskKeys)

  if (index.alwaysPromotedParentLifecycleKeys.length > 0) {
    const target = ensurePromotedRunningKeys()
    for (const parentKey of index.alwaysPromotedParentLifecycleKeys) target.add(parentKey)
  }

  const visibleParents = getVisibleRuntimeSidebarTaskItems(
    index.parentItems,
    visibleLimit,
    alwaysVisibleTaskId,
    promotedRunningKeys ?? projectRunningTaskKeys
  )
  return visibleParents
    .map(parent => index.groupByParent.get(parent))
    .filter((group): group is RuntimeSidebarDelegationGroup => group !== undefined)
}
