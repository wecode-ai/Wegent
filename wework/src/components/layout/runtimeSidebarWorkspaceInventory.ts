import { BTreeEx } from 'sorted-btree/extended/index.js'
import type { RuntimeDeviceWorkspace, RuntimeTaskSummary } from '@/types/api'
import { getRuntimeTaskLifecycleKey } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskMachine'
import { isRuntimeTaskWaiting } from './desktopSidebarHelpers'
import { isRuntimeSidebarTaskVisible } from './runtimeTaskSidebarHelpers'

export interface TaskMultiplicity {
  count: number
  nonWaitingCount: number
}

export type RuntimeSidebarWorkspaceInventory = BTreeEx<string, TaskMultiplicity>

export const EMPTY_WORKSPACE_INVENTORY = new BTreeEx<string, TaskMultiplicity>()
const inventories = new WeakMap<
  RuntimeTaskSummary[],
  Map<string, RuntimeSidebarWorkspaceInventory>
>()

function cachedInventory(workspace: RuntimeDeviceWorkspace) {
  return inventories.get(workspace.tasks)?.get(workspace.deviceId)
}

function rememberInventory(
  workspace: RuntimeDeviceWorkspace,
  inventory: RuntimeSidebarWorkspaceInventory
) {
  const byDevice =
    inventories.get(workspace.tasks) ?? new Map<string, RuntimeSidebarWorkspaceInventory>()
  byDevice.set(workspace.deviceId, inventory)
  inventories.set(workspace.tasks, byDevice)
}

function taskMembership(workspace: RuntimeDeviceWorkspace, task: RuntimeTaskSummary) {
  if (!isRuntimeSidebarTaskVisible(task)) return null
  return {
    key: getRuntimeTaskLifecycleKey({ deviceId: workspace.deviceId, taskId: task.taskId }),
    nonWaiting: !isRuntimeTaskWaiting(task),
  }
}

function adjust(
  inventory: RuntimeSidebarWorkspaceInventory,
  membership: NonNullable<ReturnType<typeof taskMembership>>,
  delta: number
) {
  const previous = inventory.get(membership.key)
  const count = (previous?.count ?? 0) + delta
  const nonWaitingCount = (previous?.nonWaitingCount ?? 0) + Number(membership.nonWaiting) * delta
  if (count) inventory.set(membership.key, { count, nonWaitingCount })
  else inventory.delete(membership.key)
}

export function getRuntimeSidebarWorkspaceInventory(workspace: RuntimeDeviceWorkspace) {
  const cached = cachedInventory(workspace)
  if (cached) return cached
  const counts = new BTreeEx<string, TaskMultiplicity>()
  workspace.tasks.forEach(task => {
    const membership = taskMembership(workspace, task)
    if (membership) adjust(counts, membership, 1)
  })
  rememberInventory(workspace, counts)
  return counts
}

/** Summary replacement preserves row positions. Carry cached membership through those updates. */
export function reuseRuntimeSidebarWorkspaceInventory(
  before: RuntimeDeviceWorkspace,
  after: RuntimeDeviceWorkspace,
  changedPositions: readonly number[]
) {
  const previous = cachedInventory(before)
  if (!previous) return
  let counts = previous
  for (const index of changedPositions) {
    const oldTask = before.tasks[index]
    const newTask = after.tasks[index]
    if (oldTask === newTask) continue
    const oldMembership = taskMembership(before, oldTask)
    const newMembership = taskMembership(after, newTask)
    if (
      oldMembership?.key === newMembership?.key &&
      oldMembership?.nonWaiting === newMembership?.nonWaiting
    )
      continue
    if (counts === previous) counts = previous.clone()
    if (oldMembership) adjust(counts, oldMembership, -1)
    if (newMembership) adjust(counts, newMembership, 1)
  }
  rememberInventory(after, counts)
}
