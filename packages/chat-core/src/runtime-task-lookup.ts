import type {
  RuntimeWorkListResponse,
  RuntimeTaskSummary,
  RuntimeDeviceWorkspace,
  RuntimeProjectWork,
} from './runtime-task-api-types'
import type { RuntimeTaskAddress } from './runtime'
import { runtimeProjectUiId } from './runtime-project'

interface WorkspaceTasks {
  projectIndex: number | null
  workspaceIndex: number
  taskIndexes: number[]
}

interface TaskLocations {
  firstExact?: WorkspaceTasks
  workspaces: WorkspaceTasks[]
  projectIndex: number | null
  firstDeviceWorkspace?: WorkspaceTasks
  otherDeviceWorkspaces?: Map<string, WorkspaceTasks>
}

type DeviceTasks = Map<string, TaskLocations>

// Published inventory membership and order are immutable. Summary updates share the index.
interface Inventory {
  membership: object
  uniqueWorkspace: Map<string, WorkspaceTasks | null>
  tasks: Map<string, DeviceTasks>
  projects: Map<number, number>
}

const inventories = new WeakMap<RuntimeWorkListResponse, Inventory>()

function indexDeviceWorkspace(locations: TaskLocations, location: WorkspaceTasks, path: string) {
  if (!locations.firstDeviceWorkspace) {
    locations.firstDeviceWorkspace = location
    return
  }
  // Most tasks have just one workspace. Allocate a path index only for duplicates.
  const others = (locations.otherDeviceWorkspaces ??= new Map())
  if (!others.has(path)) others.set(path, location)
}

function inventory(runtimeWork: RuntimeWorkListResponse): Inventory {
  const existing = inventories.get(runtimeWork)
  if (existing) return existing

  const index = new Map<string, DeviceTasks>()
  const uniqueWorkspace = new Map<string, WorkspaceTasks | null>()
  const addWorkspace = (
    workspace: RuntimeDeviceWorkspace,
    projectIndex: number | null,
    workspaceIndex: number
  ) => {
    for (const deviceId of new Set([workspace.deviceId, workspace.remoteHostId])) {
      if (deviceId == null) continue
      let tasks = index.get(deviceId)
      if (!tasks) {
        tasks = new Map()
        index.set(deviceId, tasks)
      }
      workspace.tasks.forEach((task, taskIndex) => {
        const id = task.taskId
        let locations = tasks.get(id)
        if (!locations) {
          locations = { workspaces: [], projectIndex }
          tasks.set(id, locations)
        } else if (locations.projectIndex === null) {
          locations.projectIndex = projectIndex
        }
        const last = locations.workspaces.at(-1)
        if (last?.projectIndex === projectIndex && last.workspaceIndex === workspaceIndex) {
          last.taskIndexes.push(taskIndex)
        } else {
          const location = {
            projectIndex,
            workspaceIndex,
            taskIndexes: [taskIndex],
          }
          locations.workspaces.push(location)
          if (deviceId === workspace.deviceId) {
            locations.firstExact ??= location
            uniqueWorkspace.set(id, uniqueWorkspace.has(id) ? null : location)
            if (projectIndex !== null)
              indexDeviceWorkspace(locations, location, workspace.workspacePath)
          }
        }
      })
    }
  }
  // Standalone chats take precedence for task lookup, independently of project lookup.
  runtimeWork.chats.forEach((workspace, index) => addWorkspace(workspace, null, index))
  const projects = new Map<number, number>()
  runtimeWork.projects.forEach((project, projectIndex) => {
    const id = runtimeProjectUiId(project.project)
    if (!projects.has(id)) projects.set(id, projectIndex)
    project.deviceWorkspaces.forEach((workspace, index) =>
      addWorkspace(workspace, projectIndex, index)
    )
  })
  const result = { membership: {}, tasks: index, projects, uniqueWorkspace }
  inventories.set(runtimeWork, result)
  return result
}

function workspaceAt(runtimeWork: RuntimeWorkListResponse, location: WorkspaceTasks) {
  const { projectIndex, workspaceIndex } = location
  return projectIndex === null
    ? runtimeWork.chats[workspaceIndex]
    : runtimeWork.projects[projectIndex].deviceWorkspaces[workspaceIndex]
}

function findTaskLocations(runtimeWork: RuntimeWorkListResponse, address: RuntimeTaskAddress) {
  return inventory(runtimeWork).tasks.get(address.deviceId)?.get(address.taskId)
}

/** Stable across summary edits only. Never cache task or workspace objects by this key. */
export function runtimeTaskMembershipKey(work: RuntimeWorkListResponse): object {
  return inventory(work).membership
}

/** A saved pane belongs to an exact device, even when a host alias was listed first. */
export function findExactRuntimeTaskEntry(
  work: RuntimeWorkListResponse | null,
  address: RuntimeTaskAddress
) {
  if (!work) return null
  const location = findTaskLocations(work, address)?.firstExact
  if (!location) return null
  const workspace = workspaceAt(work, location)
  return { workspace, task: workspace.tasks[location.taskIndexes[0]] }
}

/** Resolve the first matching project, including when its task is outside the current page. */
export function findRuntimeProjectWorkByUiId(
  work: RuntimeWorkListResponse | null | undefined,
  id: number
): RuntimeProjectWork | null {
  if (!work) return null
  const index = inventory(work).projects.get(id)
  return index === undefined ? null : work.projects[index]
}

export function findRuntimeTask(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  address: RuntimeTaskAddress | null | undefined
): RuntimeTaskSummary | null {
  if (!runtimeWork || !address) return null
  const location = findTaskLocations(runtimeWork, address)?.workspaces[0]
  return location ? workspaceAt(runtimeWork, location).tasks[location.taskIndexes[0]] : null
}

export function findRuntimeTaskWorkspace(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  address: RuntimeTaskAddress | null | undefined
): RuntimeDeviceWorkspace | null {
  if (!runtimeWork || !address) return null
  const location = findTaskLocations(runtimeWork, address)?.workspaces[0]
  return location ? workspaceAt(runtimeWork, location) : null
}

/** Keep explicit paths, otherwise prefer an exact device match over a unique workspace. */
export function resolveRuntimeTaskWorkspacePath(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  address: RuntimeTaskAddress | null | undefined
): string | null {
  if (address?.workspacePath) return address.workspacePath
  if (!runtimeWork || !address) return null
  const { tasks, uniqueWorkspace } = inventory(runtimeWork)
  const location =
    tasks.get(address.deviceId)?.get(address.taskId)?.firstExact ??
    uniqueWorkspace.get(address.taskId)
  return location ? workspaceAt(runtimeWork, location).workspacePath : null
}

export function findRuntimeTaskProjectWork(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  address: RuntimeTaskAddress | null | undefined
): RuntimeProjectWork | null {
  if (!runtimeWork || !address) return null
  const projectIndex = findTaskLocations(runtimeWork, address)?.projectIndex
  return projectIndex == null ? null : runtimeWork.projects[projectIndex]
}

/** Only valid for summary patches preserving membership, order and workspace identities. */
export function reuseRuntimeTaskLocations(
  before: RuntimeWorkListResponse,
  after: RuntimeWorkListResponse
) {
  const index = inventories.get(before)
  if (index) inventories.set(after, index)
}

/** Resolve a concrete workspace without matching standalone chats or remote-host aliases. */
export function findRuntimeTaskWorkspaceProject(
  runtimeWork: RuntimeWorkListResponse,
  address: RuntimeTaskAddress
): RuntimeProjectWork | null {
  const locations = findTaskLocations(runtimeWork, address)
  const first = locations?.firstDeviceWorkspace
  if (!first) return null
  const path = address.workspacePath?.trim()
  const location =
    !path || workspaceAt(runtimeWork, first).workspacePath === path
      ? first
      : locations.otherDeviceWorkspaces?.get(path)
  return location?.projectIndex == null ? null : runtimeWork.projects[location.projectIndex]
}

/** Replace summaries for an existing address without changing inventory membership or order. */
export function replaceRuntimeTaskSummaries(
  runtimeWork: RuntimeWorkListResponse,
  address: RuntimeTaskAddress,
  replace: (task: RuntimeTaskSummary, workspace: RuntimeDeviceWorkspace) => RuntimeTaskSummary,
  onChanged?: (
    previous: RuntimeDeviceWorkspace,
    next: RuntimeDeviceWorkspace,
    positions: readonly number[],
    projectIndex: number | null,
    workspaceIndex: number
  ) => void
): RuntimeWorkListResponse {
  const locations = findTaskLocations(runtimeWork, address)
  if (!locations) return runtimeWork

  let { chats, projects } = runtimeWork
  let membershipUnchanged = true
  for (const location of locations.workspaces) {
    const { projectIndex, workspaceIndex, taskIndexes } = location
    const workspace = workspaceAt(runtimeWork, location)
    let { tasks } = workspace
    for (const taskIndex of taskIndexes) {
      const current = workspace.tasks[taskIndex]
      const next = replace(current, workspace)
      if (next === current) continue
      membershipUnchanged &&= current.taskId === next.taskId
      if (tasks === workspace.tasks) tasks = tasks.slice()
      tasks[taskIndex] = next
    }
    if (tasks === workspace.tasks) continue
    const updated = { ...workspace, tasks }
    onChanged?.(workspace, updated, taskIndexes, projectIndex, workspaceIndex)
    if (projectIndex === null) {
      if (chats === runtimeWork.chats) chats = chats.slice()
      chats[workspaceIndex] = updated
    } else {
      if (projects === runtimeWork.projects) projects = projects.slice()
      if (projects[projectIndex] === runtimeWork.projects[projectIndex]) {
        const project = projects[projectIndex]
        projects[projectIndex] = {
          ...project,
          deviceWorkspaces: project.deviceWorkspaces.slice(),
        }
      }
      projects[projectIndex].deviceWorkspaces[workspaceIndex] = updated
    }
  }
  if (projects === runtimeWork.projects && chats === runtimeWork.chats) return runtimeWork
  const updated = { ...runtimeWork, projects, chats }
  if (membershipUnchanged) reuseRuntimeTaskLocations(runtimeWork, updated)
  return updated
}
