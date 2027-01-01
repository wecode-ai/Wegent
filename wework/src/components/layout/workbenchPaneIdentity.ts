import type {
  DeviceInfo,
  ProjectWithTasks,
  RuntimeTaskAddress,
  RuntimeProjectWork,
  RuntimeDeviceWorkspace,
  RuntimeWorkListResponse,
} from '@/types/api'
import { runtimeTasksShareOwner } from '@/lib/workbench-device'
import { runtimeProjectToProject } from '@/lib/runtime-project'
import {
  findExactRuntimeTaskEntry,
  findRuntimeTaskProjectWork,
  runtimeTaskMembershipKey,
} from '@wegent/chat-core/runtime-task-lookup'

export interface WorkbenchPaneIdentity {
  currentRuntimeTask: RuntimeTaskAddress | null
  currentProject: ProjectWithTasks | null
  standaloneChatKey?: number
  surface?: 'assistant'
}

export function getWorkbenchPaneKey({
  currentRuntimeTask,
  standaloneChatKey,
  surface,
}: WorkbenchPaneIdentity): string {
  if (currentRuntimeTask) return runtimePaneKey(currentRuntimeTask)
  return surface ?? `blank:${standaloneChatKey ?? 0}`
}

function runtimePaneKey(address: RuntimeTaskAddress) {
  return `runtime:${address.deviceId}:${address.taskId}`
}

// Split groups and browser routing only depend on ordered membership. Resolve the
// current summary when a pane is opened so a title or thread update needs no rescan.
interface RuntimePaneIndex {
  addresses: ReadonlyMap<string, RuntimeTaskAddress>
  keys: readonly string[]
}

const paneIndexes = new WeakMap<object, RuntimePaneIndex>()
const projects = new WeakMap<RuntimeProjectWork, ProjectWithTasks>()
const emptyPanes: RuntimePaneIndex = { addresses: new Map(), keys: [] }

function runtimePaneIndex(runtimeWork: RuntimeWorkListResponse | null): RuntimePaneIndex {
  if (!runtimeWork) return emptyPanes
  const membership = runtimeTaskMembershipKey(runtimeWork)
  const cached = paneIndexes.get(membership)
  if (cached) return cached
  const addresses = new Map<string, RuntimeTaskAddress>()
  const keys: string[] = []
  const add = ({ deviceId, tasks }: RuntimeDeviceWorkspace) => {
    for (const { taskId } of tasks) {
      const address = { deviceId, taskId }
      const key = runtimePaneKey(address)
      if (addresses.has(key)) continue
      addresses.set(key, address)
      keys.push(key)
    }
  }
  runtimeWork.chats.forEach(add)
  for (const project of runtimeWork.projects) project.deviceWorkspaces.forEach(add)
  const index = { addresses, keys }
  paneIndexes.set(membership, index)
  return index
}

export function indexRuntimeWorkbenchPanes(runtimeWork: RuntimeWorkListResponse | null) {
  return runtimePaneIndex(runtimeWork).addresses
}

export function getRuntimeWorkbenchPaneKeys(runtimeWork: RuntimeWorkListResponse | null) {
  return runtimePaneIndex(runtimeWork).keys
}

function paneProject(owner: RuntimeProjectWork) {
  const cached = projects.get(owner)
  if (cached) return cached
  const project = runtimeProjectToProject(owner)
  projects.set(owner, project)
  return project
}

export function resolveRuntimeWorkbenchPane(
  runtimeWork: RuntimeWorkListResponse | null,
  paneKey: string
): WorkbenchPaneIdentity | null {
  const address = indexRuntimeWorkbenchPanes(runtimeWork).get(paneKey)
  if (!address) return null
  const entry = findExactRuntimeTaskEntry(runtimeWork, address)
  if (!entry) return null
  const { workspace, task } = entry
  const owner = findRuntimeTaskProjectWork(runtimeWork, address)
  return {
    currentRuntimeTask: {
      deviceId: workspace.deviceId,
      taskId: task.taskId,
      threadId: task.threadId,
      workspacePath: task.workspacePath || workspace.workspacePath,
      runtimeHandle: task.runtimeHandle,
    },
    currentProject: owner ? paneProject(owner) : null,
  }
}

/** Preserve UI ownership only when discovery proves both addresses identify one task. */
export function workbenchPanesShareTask(
  previous: WorkbenchPaneIdentity,
  current: WorkbenchPaneIdentity,
  devices: DeviceInfo[]
): boolean {
  return runtimeTasksShareOwner(previous.currentRuntimeTask, current.currentRuntimeTask, devices)
}
