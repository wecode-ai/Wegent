import type {
  DeviceInfo,
  ProjectWithTasks,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  RuntimeDeviceWorkspace,
  RuntimeWorkListResponse,
} from '@/types/api'
import { runtimeTasksShareOwner } from '@/lib/workbench-device'
import { runtimeProjectToProject } from '@/lib/runtime-project'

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
  if (currentRuntimeTask) {
    return ['runtime', currentRuntimeTask.deviceId, currentRuntimeTask.taskId].join(':')
  }
  return surface ?? `blank:${standaloneChatKey ?? 0}`
}

interface RuntimePaneEntry {
  workspace: RuntimeDeviceWorkspace
  task: RuntimeTaskSummary
  project: ProjectWithTasks | null
}

const paneIndexes = new WeakMap<RuntimeWorkListResponse, Map<string, RuntimePaneEntry>>()

export function indexRuntimeWorkbenchPanes(runtimeWork: RuntimeWorkListResponse | null) {
  const cached = runtimeWork && paneIndexes.get(runtimeWork)
  if (cached) return cached
  const entries = new Map<string, RuntimePaneEntry>()
  const projectOwners = new Map<string, ProjectWithTasks>()
  const addOwner = (key: string, project: ProjectWithTasks) => {
    if (projectOwners.has(key)) return
    projectOwners.set(key, project)
    const entry = entries.get(key)
    if (entry) entry.project = project
  }
  const add = (workspace: RuntimeDeviceWorkspace, project: ProjectWithTasks | null) => {
    for (const task of workspace.tasks) {
      const key = getWorkbenchPaneKey({
        currentRuntimeTask: { deviceId: workspace.deviceId, taskId: task.taskId },
        currentProject: null,
      })
      if (project) {
        addOwner(key, project)
        if (workspace.remoteHostId && workspace.remoteHostId !== workspace.deviceId) {
          addOwner(['runtime', workspace.remoteHostId, task.taskId].join(':'), project)
        }
      }
      if (!entries.has(key)) {
        entries.set(key, { workspace, task, project: projectOwners.get(key) ?? null })
      }
    }
  }
  for (const workspace of runtimeWork?.chats ?? []) add(workspace, null)
  for (const project of runtimeWork?.projects ?? []) {
    const uiProject = runtimeProjectToProject(project)
    for (const workspace of project.deviceWorkspaces) add(workspace, uiProject)
  }
  if (runtimeWork) paneIndexes.set(runtimeWork, entries)
  return entries
}

export function getRuntimeWorkbenchPaneKeys(runtimeWork: RuntimeWorkListResponse | null): string[] {
  return [...indexRuntimeWorkbenchPanes(runtimeWork).keys()]
}

export function resolveRuntimeWorkbenchPane(
  runtimeWork: RuntimeWorkListResponse | null,
  paneKey: string
): WorkbenchPaneIdentity | null {
  const entry = indexRuntimeWorkbenchPanes(runtimeWork).get(paneKey)
  if (!entry) return null
  const { workspace, task, project } = entry
  return {
    currentRuntimeTask: {
      deviceId: workspace.deviceId,
      taskId: task.taskId,
      threadId: task.threadId,
      workspacePath: task.workspacePath || workspace.workspacePath,
      runtimeHandle: task.runtimeHandle,
    },
    currentProject: project,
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
