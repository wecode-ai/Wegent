import {
  indexedRows,
  pinChanges,
  replacePinRow,
  singleWorkspaceRows,
  setPinRank,
  selectPinRank,
  type PinRanks,
} from '@/features/workbench/pinSnapshot'
import {
  isRuntimeTaskQueued,
  RUNTIME_PROJECT_TASK_PREVIEW_LIMIT,
} from '@wegent/chat-core/runtime-sidebar'
import { getRuntimeProviderLabel, taskAddressRuntimeField } from '@/providers'
import type { RuntimeTaskSummary, RuntimeDeviceWorkspace, RuntimeTaskAddress } from '@/types/api'
import { getRuntimeTaskLifecycleKey } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskMachine'
import {
  isPersonalStandInConversation,
  isStandInMemoryReviewTask,
} from '@/lib/runtime-task-visibility'

export interface RuntimeSidebarTaskItem {
  workspace: RuntimeDeviceWorkspace
  task: RuntimeTaskSummary
  pinned?: boolean
}

export {
  getNextRuntimeSidebarTaskVisibleLimit,
  isRuntimeTaskQueued,
  RUNTIME_PROJECT_TASK_PREVIEW_LIMIT,
} from '@wegent/chat-core/runtime-sidebar'

export function shortenSidebarHomePath(path: string): string {
  return path.replace(/^\/Users\/[^/]+(?=\/|$)/u, '~')
}

export function getRuntimeTaskTime(task: RuntimeTaskSummary) {
  return task.recencyAt ?? task.updatedAt ?? task.createdAt ?? undefined
}

export function getRuntimeTaskActivityTime(task: RuntimeTaskSummary): number {
  const value = getRuntimeTaskTime(task)
  if (value === undefined) return 0
  const numeric = typeof value === 'number' ? value : Number(value)
  const timestamp = Number.isFinite(numeric) ? numeric : new Date(value).getTime()
  return Number.isNaN(timestamp) ? 0 : timestamp
}

const sortTimes = new WeakMap<RuntimeTaskSummary, { value: string | number; time: number }>()

function getRuntimeTaskSortTime(task: RuntimeTaskSummary) {
  const value = task.recencyAt ?? task.updatedAt ?? task.createdAt ?? task.completedAt
  if (value == null) return 0
  const cached = sortTimes.get(task)
  if (cached?.value === value) return cached.time
  const timestamp = new Date(value).getTime()
  const time = Number.isNaN(timestamp) ? 0 : timestamp
  sortTimes.set(task, { value, time })
  return time
}

function compareRuntimeTasks(
  left: RuntimeTaskSummary,
  right: RuntimeTaskSummary,
  useSidebarOrder: boolean
) {
  const leftOrder = left.sidebarOrder
  const rightOrder = right.sidebarOrder
  if (useSidebarOrder && leftOrder != null && rightOrder != null && leftOrder !== rightOrder) {
    return leftOrder - rightOrder
  }
  if (useSidebarOrder && leftOrder != null && rightOrder == null) return 1
  if (useSidebarOrder && leftOrder == null && rightOrder != null) return -1
  return getRuntimeTaskSortTime(right) - getRuntimeTaskSortTime(left)
}

function getRuntimeTaskQueuePosition(task: RuntimeTaskSummary) {
  if (!isRuntimeTaskQueued(task)) return null
  if (!Number.isInteger(task.queuePosition) || Number(task.queuePosition) <= 0) return null
  return Number(task.queuePosition)
}

export function isRuntimeSidebarTaskVisible(task: RuntimeTaskSummary) {
  return !isPersonalStandInConversation(task) && !isStandInMemoryReviewTask(task)
}

export function hasSameRuntimeSidebarTaskPlacement(
  before: RuntimeTaskSummary,
  after: RuntimeTaskSummary
): boolean {
  return (
    before.taskId === after.taskId &&
    (before.workspaceKind === 'chat') === (after.workspaceKind === 'chat') &&
    isRuntimeSidebarTaskVisible(before) === isRuntimeSidebarTaskVisible(after) &&
    (before.sidebarOrder ?? null) === (after.sidebarOrder ?? null) &&
    getRuntimeTaskSortTime(before) === getRuntimeTaskSortTime(after) &&
    getRuntimeTaskQueuePosition(before) === getRuntimeTaskQueuePosition(after)
  )
}

function sortQueuedTasksWithinRecencyOrder<T>(
  items: T[],
  getTask: (item: T) => RuntimeTaskSummary,
  getQueueKey: (item: T) => string
) {
  const sorted = items.sort((left, right) =>
    compareRuntimeTasks(getTask(left), getTask(right), getQueueKey(left) === getQueueKey(right))
  )
  const queues = new Map<string, T[]>()

  for (const item of sorted) {
    const task = getTask(item)
    if (getRuntimeTaskQueuePosition(task) === null) continue
    const key = getQueueKey(item)
    const queue = queues.get(key) ?? []
    queue.push(item)
    queues.set(key, queue)
  }

  if (!queues.size) return sorted

  for (const queue of queues.values()) {
    queue.sort(
      (left, right) =>
        (getRuntimeTaskQueuePosition(getTask(left)) ?? 0) -
        (getRuntimeTaskQueuePosition(getTask(right)) ?? 0)
    )
  }

  const queueOffsets = new Map<string, number>()
  return sorted.map(item => {
    if (getRuntimeTaskQueuePosition(getTask(item)) === null) return item
    const key = getQueueKey(item)
    const offset = queueOffsets.get(key) ?? 0
    queueOffsets.set(key, offset + 1)
    return queues.get(key)?.[offset] ?? item
  })
}

export function getRuntimeTaskRuntimeLabel(runtime: string) {
  return getRuntimeProviderLabel(runtime)
}

// Pins do not change recency, queue order or visibility. Sort a new inventory
// once and retain both directions of the position mapping for pin-only views.
interface SidebarOrder {
  rows: { workspaceIndex: number; taskIndex: number }[]
  ranks: number[][]
  pinned: PinRanks
  hasOrigin: boolean
}
const sidebarItems = new WeakMap<RuntimeDeviceWorkspace[], RuntimeSidebarTaskItem[]>()
const chatItems = new WeakMap<RuntimeDeviceWorkspace[], RuntimeSidebarTaskItem[]>()
const orders = new WeakMap<RuntimeSidebarTaskItem[], SidebarOrder>()
const projectedOrders = [
  new WeakMap<RuntimeDeviceWorkspace[], SidebarOrder>(),
  new WeakMap<RuntimeDeviceWorkspace[], SidebarOrder>(),
]
const withoutOrigins = new WeakSet<RuntimeSidebarTaskItem[]>()

export function hasNoSidebarOrigins(items: RuntimeSidebarTaskItem[]) {
  return withoutOrigins.has(items)
}

function orderSidebarRows(workspaces: RuntimeDeviceWorkspace[], chatsOnly: boolean) {
  const rows: { workspaceIndex: number; taskIndex: number; item: RuntimeSidebarTaskItem }[] = []
  const ranks: number[][] = []
  workspaces.forEach((workspace, workspaceIndex) => {
    if (chatsOnly && !isRuntimeChatWorkspace(workspace)) return
    ranks[workspaceIndex] = []
    workspace.tasks.forEach((task, taskIndex) => {
      if (isRuntimeSidebarTaskVisible(task))
        rows.push({ workspaceIndex, taskIndex, item: { workspace, task } })
    })
  })
  const sorted = sortQueuedTasksWithinRecencyOrder(
    rows,
    row => row.item.task,
    row => row.item.workspace.deviceId
  )
  let hasOrigin = false
  let pinned: PinRanks
  const items = sorted.map(({ workspaceIndex, taskIndex, item }, rank) => {
    ranks[workspaceIndex][taskIndex] = rank
    hasOrigin ||= Boolean(item.task.runtimeHandle?.origin)
    if (item.task.pinned) pinned = setPinRank(pinned, sorted.length, rank, true)
    return item
  })
  if (workspaces.length === 1) singleWorkspaceRows.add(items)
  orders.set(items, { rows: sorted, ranks, pinned, hasOrigin })
  return items
}

// Preserve sorted positions only across pin changes. A lifecycle update
// (visibility, queue or recency) deliberately rebuilds from the new inventory.
export function replacePinnedWorkspace(
  before: RuntimeDeviceWorkspace[],
  index: number,
  workspace: RuntimeDeviceWorkspace,
  changed: readonly number[]
) {
  const next = replacePinRow(before, index, workspace)
  for (const chatsOnly of [false, true]) {
    const cache = chatsOnly ? chatItems : sidebarItems
    const prior = cache.get(before)
    const pending = projectedOrders[Number(chatsOnly)]
    const order = prior ? orders.get(prior) : pending.get(before)
    if (!order) continue
    let pinned = order.pinned
    const ranks = order.ranks[index]
    for (const taskIndex of changed) {
      const rank = ranks?.[taskIndex]
      if (rank !== undefined)
        pinned = setPinRank(
          pinned,
          order.rows.length,
          rank,
          Boolean(workspace.tasks[taskIndex].pinned)
        )
    }
    pending.set(next, { ...order, pinned })
  }
  return next
}

function projectSidebarRows(
  workspaces: RuntimeDeviceWorkspace[],
  chatsOnly: boolean
): RuntimeSidebarTaskItem[] {
  const cache = chatsOnly ? chatItems : sidebarItems
  const cached = cache.get(workspaces)
  if (cached) return cached
  const changes = pinChanges(workspaces)
  if (!changes) {
    const items = orderSidebarRows(workspaces, chatsOnly)
    cache.set(workspaces, items)
    return items
  }
  const base = projectSidebarRows(changes.base, chatsOnly)
  let order = projectedOrders[Number(chatsOnly)].get(workspaces)
  if (!order) {
    // The projection may have been created before this list was first read.
    const initial = orders.get(base)!
    let pinned = initial.pinned
    for (const [wi, workspace] of changes.edits.entries()) {
      const ranks = initial.ranks[wi]
      if (!ranks) continue
      for (const [ti, task] of pinChanges(workspace.tasks)!.edits.entries()) {
        const rank = ranks[ti]
        if (rank !== undefined) pinned = setPinRank(pinned, base.length, rank, Boolean(task.pinned))
      }
    }
    order = { ...initial, pinned }
  }
  const { rows, pinned, hasOrigin } = order
  // Rows are identity keys for visibility and drag. Resolve a row only on
  // demand and share it between the sorted, pinned and regular views.
  const resolved = new Map<number, RuntimeSidebarTaskItem>()
  const itemAt = (rank: number) => {
    const prior = resolved.get(rank)
    if (prior) return prior
    const { workspaceIndex, taskIndex } = rows[rank]
    const workspace = changes.edits.get(workspaceIndex)
    if (!workspace) return base[rank]
    const item = { workspace, task: workspace.tasks[taskIndex] }
    resolved.set(rank, item)
    return item
  }
  const items = indexedRows(base.length, itemAt)
  orders.set(items, order)
  const count = pinned?.count ?? 0
  const unpinnedItems = indexedRows(base.length - count, i =>
    itemAt(selectPinRank(pinned, base.length, i, false))
  )
  const pinnedItems = indexedRows(count, i => itemAt(selectPinRank(pinned, base.length, i, true)))
  if (!hasOrigin) withoutOrigins.add(unpinnedItems)
  if (workspaces.length === 1) singleWorkspaceRows.add(unpinnedItems)
  byTaskPin.set(items, { pinnedItems, unpinnedItems })
  cache.set(workspaces, items)
  return items
}

export function getRuntimeSidebarTaskItems(
  workspaces: RuntimeDeviceWorkspace[] = []
): RuntimeSidebarTaskItem[] {
  return projectSidebarRows(workspaces, false)
}

export function getRuntimeChatSidebarTaskItems(
  workspaces: RuntimeDeviceWorkspace[] = []
): RuntimeSidebarTaskItem[] {
  return projectSidebarRows(workspaces, true)
}

export function sortRuntimeTaskItems(items: RuntimeSidebarTaskItem[]) {
  return sortQueuedTasksWithinRecencyOrder(
    [...items],
    item => item.task,
    item => item.workspace.deviceId
  )
}

// Persisted pin state is distinct from the presentation-level item.pinned flag.
const byTaskPin = new WeakMap<
  RuntimeSidebarTaskItem[],
  ReturnType<typeof partitionRuntimeSidebarTaskItems>
>()

export function groupSidebarTasksByPin(items: RuntimeSidebarTaskItem[]) {
  const cached = byTaskPin.get(items)
  if (cached) return cached
  const groups = partitionRuntimeSidebarTaskItems(items, item => item.task.pinned)
  if (orders.get(items)?.hasOrigin === false) withoutOrigins.add(groups.unpinnedItems)
  if (singleWorkspaceRows.has(items)) singleWorkspaceRows.add(groups.unpinnedItems)
  byTaskPin.set(items, groups)
  return groups
}

export function regularSidebarTasks(
  items: RuntimeSidebarTaskItem[],
  collapsed: ReadonlySet<string>
) {
  const { unpinnedItems: regular } = groupSidebarTasksByPin(items)
  if (!collapsed.size) return regular
  return regular.filter(
    ({ workspace, task }) =>
      !collapsed.has(
        getRuntimeTaskLifecycleKey({ deviceId: workspace.deviceId, taskId: task.taskId })
      )
  )
}

interface RuntimeSidebarVisibilityIndex {
  pinnedItems: RuntimeSidebarTaskItem[]
  unpinnedItems: RuntimeSidebarTaskItem[]
  unpinnedOrder: Map<RuntimeSidebarTaskItem, number>
  byTaskId: Map<string, RuntimeSidebarTaskItem[]>
  byLifecycleKey: Map<string, RuntimeSidebarTaskItem[]>
  alwaysVisible: RuntimeSidebarTaskItem[]
}

const visibilityIndexes = new WeakMap<RuntimeSidebarTaskItem[], RuntimeSidebarVisibilityIndex>()

function indexTaskItem(
  index: Map<string, RuntimeSidebarTaskItem[]>,
  key: string,
  item: RuntimeSidebarTaskItem
) {
  const matches = index.get(key)
  if (matches) matches.push(item)
  else index.set(key, [item])
}

/** The immutable inventory changes less often than the live running-task set. */
function runtimeSidebarVisibilityIndex(
  items: RuntimeSidebarTaskItem[]
): RuntimeSidebarVisibilityIndex {
  const cached = visibilityIndexes.get(items)
  if (cached) return cached
  const { pinnedItems, unpinnedItems } = partitionRuntimeSidebarTaskItems(
    items,
    item => item.pinned
  )
  const unpinnedOrder = new Map<RuntimeSidebarTaskItem, number>()
  const byTaskId = new Map<string, RuntimeSidebarTaskItem[]>()
  const byLifecycleKey = new Map<string, RuntimeSidebarTaskItem[]>()
  let mostRecentItem: RuntimeSidebarTaskItem | undefined
  const queuedItems: RuntimeSidebarTaskItem[] = []
  for (const [position, item] of unpinnedItems.entries()) {
    if (!unpinnedOrder.has(item)) unpinnedOrder.set(item, position)
    indexTaskItem(byTaskId, item.task.taskId, item)
    indexTaskItem(
      byLifecycleKey,
      getRuntimeTaskLifecycleKey(getRuntimeTaskAddress(item.workspace, item.task)),
      item
    )
    if (
      !mostRecentItem ||
      getRuntimeTaskSortTime(item.task) > getRuntimeTaskSortTime(mostRecentItem.task)
    )
      mostRecentItem = item
    if (isRuntimeTaskQueued(item.task)) queuedItems.push(item)
  }
  const index = {
    pinnedItems,
    unpinnedItems,
    unpinnedOrder,
    byTaskId,
    byLifecycleKey,
    alwaysVisible: mostRecentItem ? [mostRecentItem, ...queuedItems] : queuedItems,
  }
  visibilityIndexes.set(items, index)
  return index
}

export function getVisibleRuntimeSidebarTaskItems(
  items: RuntimeSidebarTaskItem[],
  visibleLimit = RUNTIME_PROJECT_TASK_PREVIEW_LIMIT,
  alwaysVisibleTaskId?: string | null,
  projectRunningTaskKeys?: ReadonlySet<string>
) {
  const index = runtimeSidebarVisibilityIndex(items)
  const { pinnedItems, unpinnedItems } = index
  const visibleUnpinnedItems = unpinnedItems.slice(
    0,
    Math.max(RUNTIME_PROJECT_TASK_PREVIEW_LIMIT, visibleLimit)
  )
  const alwaysVisibleItems = new Set(index.alwaysVisible)
  if (alwaysVisibleTaskId != null) {
    for (const item of index.byTaskId.get(alwaysVisibleTaskId) ?? []) alwaysVisibleItems.add(item)
  }
  for (const key of projectRunningTaskKeys ?? []) {
    for (const item of index.byLifecycleKey.get(key) ?? []) alwaysVisibleItems.add(item)
  }
  // Sparse status updates touch only matching rows. For a dense queue or running
  // set, the inventory's existing order avoids sorting the full list again.
  const matchingCount = alwaysVisibleItems.size
  const orderedAlwaysVisibleItems =
    matchingCount * Math.log2(Math.max(1, matchingCount)) < unpinnedItems.length
      ? [...alwaysVisibleItems].sort(
          (left, right) => index.unpinnedOrder.get(left)! - index.unpinnedOrder.get(right)!
        )
      : unpinnedItems.filter(item => alwaysVisibleItems.has(item))
  const visibleTaskIds = new Set(visibleUnpinnedItems.map(item => item.task.taskId))
  for (const item of orderedAlwaysVisibleItems) {
    if (visibleTaskIds.has(item.task.taskId)) continue
    visibleTaskIds.add(item.task.taskId)
    visibleUnpinnedItems.push(item)
  }
  return [...pinnedItems, ...visibleUnpinnedItems]
}

export function hasHiddenRuntimeSidebarTaskItems(
  items: RuntimeSidebarTaskItem[],
  visibleItems: RuntimeSidebarTaskItem[]
) {
  const { unpinnedOrder } = runtimeSidebarVisibilityIndex(items)
  const visibleUnpinnedItems = new Set(visibleItems.filter(item => unpinnedOrder.has(item)))
  return visibleUnpinnedItems.size < unpinnedOrder.size
}

export function hasExpandedRuntimeSidebarTaskItems(
  items: RuntimeSidebarTaskItem[],
  visibleLimit = RUNTIME_PROJECT_TASK_PREVIEW_LIMIT
) {
  const { unpinnedItems } = runtimeSidebarVisibilityIndex(items)
  return (
    unpinnedItems.slice(0, Math.max(RUNTIME_PROJECT_TASK_PREVIEW_LIMIT, visibleLimit)).length >
    RUNTIME_PROJECT_TASK_PREVIEW_LIMIT
  )
}

export function getRuntimeTaskWorkspaceTitle(
  workspace: Pick<RuntimeDeviceWorkspace, 'deviceName' | 'workspacePath'>
) {
  const deviceName = workspace.deviceName?.trim()
  return deviceName ? `${deviceName} ${workspace.workspacePath}` : workspace.workspacePath
}

export function getRuntimeTaskWorkspacePath(
  workspace: Pick<RuntimeDeviceWorkspace, 'workspacePath'>,
  task: RuntimeTaskSummary
) {
  return task.workspacePath || workspace.workspacePath
}

export function getRuntimeTaskAddress(
  workspace: Pick<RuntimeDeviceWorkspace, 'deviceId' | 'workspacePath'>,
  task: RuntimeTaskSummary
): RuntimeTaskAddress {
  return {
    deviceId: workspace.deviceId,
    taskId: task.taskId,
    ...taskAddressRuntimeField(task.runtime),
    workspacePath: getRuntimeTaskWorkspacePath(workspace, task),
    ...(task.runtimeHandle ? { runtimeHandle: task.runtimeHandle } : {}),
  }
}

export function isRuntimeWorktreeTask(task: RuntimeTaskSummary) {
  return task.workspaceKind === 'worktree' || Boolean(task.worktreeId)
}

const chatMembership = new WeakMap<RuntimeDeviceWorkspace, boolean>()

export function isRuntimeChatWorkspace(workspace: RuntimeDeviceWorkspace) {
  const cached = chatMembership.get(workspace)
  if (cached !== undefined) return cached
  const chat =
    workspace.workspaceKind === 'chat' ||
    isRuntimeChatPath(workspace.workspacePath) ||
    workspace.tasks.some(task => task.workspaceKind === 'chat')
  chatMembership.set(workspace, chat)
  return chat
}

function isRuntimeChatPath(path: string) {
  const parts = path.split('/').filter(Boolean)
  for (let index = 0; index < parts.length; index += 1) {
    if (parts[index] !== 'workspace' || parts[index + 1] !== 'chats') continue
    const previous = parts[index - 1]
    if (!previous) return true
    return previous === '.wework'
  }
  return parts[0] === 'workspace' && parts[1] === 'chats'
}

function partitionRuntimeSidebarTaskItems(
  items: RuntimeSidebarTaskItem[],
  isPinned: (item: RuntimeSidebarTaskItem) => boolean | undefined
) {
  const pinnedItems: RuntimeSidebarTaskItem[] = []
  const unpinnedItems: RuntimeSidebarTaskItem[] = []
  for (const item of items) {
    if (isPinned(item)) {
      pinnedItems.push(item)
    } else {
      unpinnedItems.push(item)
    }
  }
  return { pinnedItems, unpinnedItems }
}

export function isRuntimeTaskSelected(
  currentRuntimeTask: RuntimeTaskAddress | null | undefined,
  workspace: RuntimeDeviceWorkspace,
  task: RuntimeTaskSummary
) {
  const taskAddress = getRuntimeTaskAddress(workspace, task)
  const currentPath = currentRuntimeTask?.workspacePath?.trim()
  const taskPath = taskAddress.workspacePath?.trim()
  return (
    currentRuntimeTask?.deviceId === taskAddress.deviceId &&
    currentRuntimeTask.taskId === taskAddress.taskId &&
    (!currentPath || !taskPath || currentPath === taskPath)
  )
}
