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

export const RUNTIME_PROJECT_TASK_PREVIEW_LIMIT = 5
export const RUNTIME_PROJECT_TASK_EXPAND_STEP = 10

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

export function isRuntimeTaskQueued(task: RuntimeTaskSummary): boolean {
  return task.status?.trim().toLowerCase() === 'queued'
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
  const sorted = [...items].sort((left, right) =>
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

export function sortRuntimeTasks(tasks: RuntimeTaskSummary[] = []) {
  return sortQueuedTasksWithinRecencyOrder(
    tasks,
    task => task,
    () => 'local'
  )
}

export function getRuntimeTaskRuntimeLabel(runtime: string) {
  if (runtime === 'claude_code') return 'Claude Code'
  if (runtime === 'codex') return 'Codex'
  return runtime
}

// Workbench inventory updates replace workspace snapshots. Share the derived order
// across the sidebar, task reminders and tray for the lifetime of that snapshot.
const sidebarItems = new WeakMap<RuntimeDeviceWorkspace[], RuntimeSidebarTaskItem[]>()
const chatItems = new WeakMap<RuntimeDeviceWorkspace[], RuntimeSidebarTaskItem[]>()

export function getRuntimeSidebarTaskItems(
  workspaces: RuntimeDeviceWorkspace[] = []
): RuntimeSidebarTaskItem[] {
  const cached = sidebarItems.get(workspaces)
  if (cached) return cached
  const items = sortRuntimeTaskItems(
    workspaces.flatMap(workspace =>
      workspace.tasks.filter(isRuntimeSidebarTaskVisible).map(task => ({ workspace, task }))
    )
  )
  sidebarItems.set(workspaces, items)
  return items
}

export function getRuntimeChatSidebarTaskItems(
  workspaces: RuntimeDeviceWorkspace[] = []
): RuntimeSidebarTaskItem[] {
  const cached = chatItems.get(workspaces)
  if (cached) return cached
  const items = getRuntimeSidebarTaskItems(
    workspaces.every(isRuntimeChatWorkspace)
      ? workspaces
      : workspaces.filter(isRuntimeChatWorkspace)
  )
  chatItems.set(workspaces, items)
  return items
}

export function sortRuntimeTaskItems(items: RuntimeSidebarTaskItem[]) {
  return sortQueuedTasksWithinRecencyOrder(
    items,
    item => item.task,
    item => item.workspace.deviceId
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
  const { pinnedItems, unpinnedItems } = partitionRuntimeSidebarTaskItems(items)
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

export function getNextRuntimeSidebarTaskVisibleLimit(currentLimit: number, totalCount: number) {
  return Math.min(
    Math.max(RUNTIME_PROJECT_TASK_PREVIEW_LIMIT, currentLimit) + RUNTIME_PROJECT_TASK_EXPAND_STEP,
    totalCount
  )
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

export function getRuntimeTaskWorkspaceTitle(workspace: RuntimeDeviceWorkspace) {
  const deviceName = workspace.deviceName?.trim()
  return deviceName ? `${deviceName} ${workspace.workspacePath}` : workspace.workspacePath
}

export function getRuntimeTaskWorkspacePath(
  workspace: RuntimeDeviceWorkspace,
  task: RuntimeTaskSummary
) {
  return task.workspacePath || workspace.workspacePath
}

export function getRuntimeTaskAddress(
  workspace: RuntimeDeviceWorkspace,
  task: RuntimeTaskSummary
): RuntimeTaskAddress {
  return {
    deviceId: workspace.deviceId,
    taskId: task.taskId,
    ...(task.runtime !== 'codex' ? { runtime: task.runtime } : {}),
    workspacePath: getRuntimeTaskWorkspacePath(workspace, task),
    ...(task.runtimeHandle ? { runtimeHandle: task.runtimeHandle } : {}),
  }
}

export function isRuntimeWorktreeTask(task: RuntimeTaskSummary) {
  return task.workspaceKind === 'worktree' || Boolean(task.worktreeId)
}

export function isRuntimeChatWorkspace(workspace: RuntimeDeviceWorkspace) {
  return (
    workspace.workspaceKind === 'chat' ||
    workspace.tasks.some(task => task.workspaceKind === 'chat') ||
    isRuntimeChatPath(workspace.workspacePath)
  )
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

function partitionRuntimeSidebarTaskItems(items: RuntimeSidebarTaskItem[]) {
  const pinnedItems: RuntimeSidebarTaskItem[] = []
  const unpinnedItems: RuntimeSidebarTaskItem[] = []
  for (const item of items) {
    if (item.pinned) {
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
