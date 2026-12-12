import { BTreeEx } from 'sorted-btree/extended/index.js'
import type {
  RuntimeDeviceWorkspace,
  RuntimeTaskSummary,
  RuntimeWorkListResponse,
} from '@/types/api'
import { getRuntimeTaskLifecycleKey } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskMachine'
import { isRuntimeTaskWaiting } from './desktopSidebarHelpers'
import { isRuntimeSidebarTaskVisible } from './runtimeTaskSidebarHelpers'

export interface TaskMultiplicity {
  count: number
  nonWaitingCount: number
}

export type RuntimeSidebarWorkspaceInventory = BTreeEx<string, TaskMultiplicity>

interface WorkspaceInventory {
  counts: RuntimeSidebarWorkspaceInventory
  positions: ReadonlyMap<string, readonly number[]>
}

export const EMPTY_WORKSPACE_INVENTORY = new BTreeEx<string, TaskMultiplicity>()
const inventories = new WeakMap<RuntimeTaskSummary[], Map<string, WorkspaceInventory>>()

function cachedInventory(workspace: RuntimeDeviceWorkspace) {
  return inventories.get(workspace.tasks)?.get(workspace.deviceId)
}

function rememberInventory(workspace: RuntimeDeviceWorkspace, inventory: WorkspaceInventory) {
  const byDevice = inventories.get(workspace.tasks) ?? new Map<string, WorkspaceInventory>()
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
  if (cached) return cached.counts
  const counts = new BTreeEx<string, TaskMultiplicity>()
  const positions = new Map<string, number[]>()
  workspace.tasks.forEach((task, index) => {
    const rows = positions.get(task.taskId) ?? []
    rows.push(index)
    positions.set(task.taskId, rows)
    const membership = taskMembership(workspace, task)
    if (membership) adjust(counts, membership, 1)
  })
  rememberInventory(workspace, { counts, positions })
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
  let counts = previous.counts
  let positions: Map<string, readonly number[]> | undefined
  for (const index of changedPositions) {
    const oldTask = before.tasks[index]
    const newTask = after.tasks[index]
    if (oldTask === newTask) continue
    if (oldTask.taskId !== newTask.taskId) {
      // A genuine identity change also invalidates the shared task-location index.
      positions ??= new Map(previous.positions)
      const oldPositions = (positions.get(oldTask.taskId) ?? []).filter(
        position => position !== index
      )
      if (oldPositions.length) positions.set(oldTask.taskId, oldPositions)
      else positions.delete(oldTask.taskId)
      positions.set(newTask.taskId, [...(positions.get(newTask.taskId) ?? []), index])
    }
    const oldMembership = taskMembership(before, oldTask)
    const newMembership = taskMembership(after, newTask)
    if (
      oldMembership?.key === newMembership?.key &&
      oldMembership?.nonWaiting === newMembership?.nonWaiting
    )
      continue
    if (counts === previous.counts) counts = previous.counts.clone()
    if (oldMembership) adjust(counts, oldMembership, -1)
    if (newMembership) adjust(counts, newMembership, 1)
  }
  rememberInventory(after, { counts, positions: positions ?? previous.positions })
}

export function reuseRuntimeSidebarWorkInventories(
  before: RuntimeWorkListResponse,
  after: RuntimeWorkListResponse,
  taskId: string
) {
  if (before.projects === after.projects) return
  after.projects.forEach((project, projectIndex) => {
    const previous = before.projects[projectIndex]
    if (previous === project) return
    project.deviceWorkspaces.forEach((workspace, workspaceIndex) => {
      const old = previous.deviceWorkspaces[workspaceIndex]
      if (old === workspace) return
      const cached = cachedInventory(old)
      if (cached)
        reuseRuntimeSidebarWorkspaceInventory(old, workspace, cached.positions.get(taskId) ?? [])
    })
  })
}
