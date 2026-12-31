import type {
  DeviceInfo,
  RuntimeTaskSummary,
  ProjectWithTasks,
  RuntimeDeviceWorkspace,
  RuntimeTaskAddress,
  RuntimeWorkListResponse,
} from '@/types/api'
import {
  executionDeviceId,
  resolveProjectWorkspacePath,
  type ProjectWorkspaceRootApi,
} from '@/lib/project-workspace'
import {
  normalizeRuntimeWorkspacePath,
  runtimeProjectToProject,
  runtimeProjectUiId,
} from '@/lib/runtime-project'
import { isAbsoluteWorkspacePath } from '@/lib/workspace-paths'
import {
  getLocalRuntimeWorkspaceIdentity,
  qualifyLocalRuntimeSource,
} from '@/lib/local-runtime-sidebar-identity'
import {
  isAbsoluteWorkspacePath as isAbsoluteFilePath,
  normalizeAbsoluteWorkspacePath,
  splitAbsoluteWorkspaceFilePath,
} from '@/lib/workspace-file-contract'
import { LOCAL_WORKBENCH_DEVICE_ALIAS, resolveLocalWorkbenchDeviceId } from '@/lib/workbench-device'
import type { WorkspaceTarget } from '@/types/workspace-files'

interface ResolveWorkspaceTargetOptions {
  currentProject: ProjectWithTasks | null
  api: ProjectWorkspaceRootApi
}

interface ResolveRuntimeWorkspaceContextOptions {
  currentRuntimeTask: RuntimeTaskAddress | null
  projects: ProjectWithTasks[]
  runtimeWork: RuntimeWorkListResponse | null
}

interface ResolveProjectRuntimeWorkspaceTargetOptions {
  currentProject: ProjectWithTasks | null
  runtimeWork: RuntimeWorkListResponse | null
  selectedDeviceWorkspaceId?: number | null
}

interface ResolveProjectRuntimeWorkspaceTargetsOptions {
  currentProject: ProjectWithTasks | null
  runtimeWork: RuntimeWorkListResponse | null
}

export interface RuntimeWorkspaceContext {
  project: ProjectWithTasks | null
  workspaceTarget: WorkspaceTarget | null
}

export interface RuntimeTaskSource {
  workspace: RuntimeDeviceWorkspace
  task: RuntimeTaskSummary
}

export function createLocalFileWorkspaceTarget(
  filePath: string,
  devices: DeviceInfo[],
  options: {
    workspaceTargets?: WorkspaceTarget[]
    isDirectory?: boolean
    pathStyleSource?: string
  } = {}
): WorkspaceTarget | null {
  const trimmedPath = filePath.trim()
  if (!isAbsoluteWorkspacePath(trimmedPath) && !trimmedPath.startsWith('\\\\')) return null
  if (!isAbsoluteFilePath(trimmedPath, options.pathStyleSource)) return null
  const normalizedPath = normalizeAbsoluteWorkspacePath(
    filePath,
    'Workspace file path must be absolute'
  )

  const deviceId = resolveLocalWorkbenchDeviceId(devices, LOCAL_WORKBENCH_DEVICE_ALIAS)
  if (!deviceId) return null

  const matchingRoot = (options.workspaceTargets ?? [])
    .filter(
      target =>
        target.deviceId === deviceId &&
        target.workspaceSource !== 'remote' &&
        isAbsoluteWorkspacePath(target.path.trim().replace(/\\/g, '/'))
    )
    .map(target => ({
      target,
      root: normalizeAbsoluteWorkspacePath(target.path, 'Workspace root must be absolute'),
    }))
    .filter(({ root }) => {
      const windows = /^[a-z]:\//i.test(root) || root.startsWith('//')
      const path = windows ? normalizedPath.toLowerCase() : normalizedPath
      const comparableRoot = windows ? root.toLowerCase() : root
      return path === comparableRoot || path.startsWith(`${comparableRoot.replace(/\/+$/, '')}/`)
    })
    .sort((left, right) => right.root.length - left.root.length)[0]
  if (matchingRoot) return { ...matchingRoot.target, workspaceSource: 'local' }

  return {
    deviceId,
    path: options.isDirectory
      ? normalizedPath
      : splitAbsoluteWorkspaceFilePath(normalizedPath).parentPath,
    source: 'runtime',
    workspaceSource: 'local',
  }
}

export function createLocalAttachmentWorkspaceTarget(
  filePath: string,
  devices: DeviceInfo[]
): WorkspaceTarget | null {
  const normalizedPath = filePath.trim().replace(/\\/g, '/')
  const isLocalAttachment =
    normalizedPath.includes('/.wework/workspace/attachments/') ||
    normalizedPath.includes('/.wegent/attachments/')
  return isLocalAttachment ? createLocalFileWorkspaceTarget(normalizedPath, devices) : null
}

async function projectWorkspaceTarget(
  project: ProjectWithTasks,
  api: ProjectWorkspaceRootApi
): Promise<WorkspaceTarget | null> {
  const deviceId = executionDeviceId(project)
  const workspacePath = deviceId
    ? await resolveProjectWorkspacePath(project, deviceId, api)
    : undefined
  if (!deviceId || !workspacePath) return null
  return { deviceId, path: workspacePath, source: 'project' }
}

export async function resolveWorkspaceTarget({
  currentProject,
  api,
}: ResolveWorkspaceTargetOptions): Promise<WorkspaceTarget | null> {
  if (currentProject) {
    return projectWorkspaceTarget(currentProject, api)
  }

  return null
}

export interface RuntimeWorkProjectPositionIndex {
  projectIndex: number
  availableWorkspaceIndexes: number[]
  workspaceIndexById: Map<number, number>
  availableWorkspaceIndexById: Map<number, number>
}

interface RuntimeWorkProjectIndexState {
  rootsByProjectIndex?: Map<number, string[]>
  scannedProjects: number
  projectIndexById: Map<number, number>
  workspacesByProjectIndex: Map<number, RuntimeWorkProjectPositionIndex>
}

const runtimeWorkProjectPositionIndexes = new WeakMap<
  RuntimeWorkListResponse,
  RuntimeWorkProjectIndexState
>()

function getOrCreateRuntimeWorkIndexState(
  runtimeWork: RuntimeWorkListResponse
): RuntimeWorkProjectIndexState {
  let state = runtimeWorkProjectPositionIndexes.get(runtimeWork)
  if (!state) {
    state = {
      scannedProjects: 0,
      projectIndexById: new Map(),
      workspacesByProjectIndex: new Map(),
    }
    runtimeWorkProjectPositionIndexes.set(runtimeWork, state)
  }
  return state
}

function findRuntimeWorkProjectIndex(
  runtimeWork: RuntimeWorkListResponse,
  projectId: number
): number | null {
  const state = getOrCreateRuntimeWorkIndexState(runtimeWork)
  const cached = state.projectIndexById.get(projectId)
  if (cached !== undefined) return cached
  while (state.scannedProjects < runtimeWork.projects.length) {
    const projectIndex = state.scannedProjects
    state.scannedProjects += 1
    const projectKey = runtimeProjectUiId(runtimeWork.projects[projectIndex].project)
    if (!state.projectIndexById.has(projectKey)) {
      state.projectIndexById.set(projectKey, projectIndex)
    }
    if (projectKey === projectId) return state.projectIndexById.get(projectId) ?? projectIndex
  }
  return null
}

export function findRuntimeWorkProject(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  projectId: number | null | undefined
): RuntimeWorkListResponse['projects'][number] | null {
  if (!runtimeWork || projectId == null) return null
  const projectIndex = findRuntimeWorkProjectIndex(runtimeWork, projectId)
  return projectIndex === null ? null : (runtimeWork.projects[projectIndex] ?? null)
}

export function getRuntimeWorkProjectPositionIndex(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  projectId: number | null | undefined
): RuntimeWorkProjectPositionIndex | null {
  if (!runtimeWork || projectId == null) return null
  const projectIndex = findRuntimeWorkProjectIndex(runtimeWork, projectId)
  if (projectIndex === null) return null
  const state = getOrCreateRuntimeWorkIndexState(runtimeWork)
  let indexed = state.workspacesByProjectIndex.get(projectIndex)
  if (!indexed) {
    const item = runtimeWork.projects[projectIndex]
    const availableWorkspaceIndexes: number[] = []
    const workspaceIndexById = new Map<number, number>()
    const availableWorkspaceIndexById = new Map<number, number>()
    for (
      let workspaceIndex = 0;
      workspaceIndex < item.deviceWorkspaces.length;
      workspaceIndex += 1
    ) {
      const workspace = item.deviceWorkspaces[workspaceIndex]
      if (typeof workspace.id === 'number' && !workspaceIndexById.has(workspace.id)) {
        workspaceIndexById.set(workspace.id, workspaceIndex)
      }
      if (!workspace.available) continue
      availableWorkspaceIndexes.push(workspaceIndex)
      if (typeof workspace.id === 'number' && !availableWorkspaceIndexById.has(workspace.id)) {
        availableWorkspaceIndexById.set(workspace.id, workspaceIndex)
      }
    }
    indexed = {
      projectIndex,
      availableWorkspaceIndexes,
      workspaceIndexById,
      availableWorkspaceIndexById,
    }
    state.workspacesByProjectIndex.set(projectIndex, indexed)
  }
  return indexed
}

const emptyRoots: string[] = []

// Task-only updates reuse project positions and paths, even when they replace
// the workspace arrays. A new inventory gets a fresh index.
export function getRuntimeWorkProjectRoots(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  projectId: number | null | undefined
): string[] {
  if (!runtimeWork || projectId == null) return emptyRoots
  const index = findRuntimeWorkProjectIndex(runtimeWork, projectId)
  if (index === null) return emptyRoots
  const state = getOrCreateRuntimeWorkIndexState(runtimeWork)
  const roots = (state.rootsByProjectIndex ??= new Map<number, string[]>())
  const cached = roots.get(index)
  if (cached) return cached

  const { project, deviceWorkspaces } = runtimeWork.projects[index]
  const paths = project.roots?.map(root => normalizeRuntimeWorkspacePath(root.path)).filter(Boolean)
  const result = [
    ...new Set(
      paths?.length
        ? paths
        : deviceWorkspaces
            .map(item => normalizeRuntimeWorkspacePath(item.workspacePath))
            .filter(Boolean)
    ),
  ]
  roots.set(index, result)
  return result
}

export function reuseRuntimeWorkProjectIndex(
  previous: RuntimeWorkListResponse,
  next: RuntimeWorkListResponse
): void {
  const index = runtimeWorkProjectPositionIndexes.get(previous)
  if (index) {
    runtimeWorkProjectPositionIndexes.set(next, index)
  }
}

function projectDeviceWorkspaces(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  projectId: number | null | undefined
): RuntimeDeviceWorkspace[] {
  if (!runtimeWork) return []
  const indexed = getRuntimeWorkProjectPositionIndex(runtimeWork, projectId)
  if (!indexed) return []
  const workspaces = runtimeWork.projects[indexed.projectIndex]?.deviceWorkspaces
  if (!workspaces) return []
  return indexed.availableWorkspaceIndexes.map(workspaceIndex => workspaces[workspaceIndex])
}

function selectProjectDeviceWorkspace(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  projectId: number | null | undefined,
  selectedDeviceWorkspaceId?: number | null
): RuntimeDeviceWorkspace | null {
  if (!runtimeWork) return null
  const indexed = getRuntimeWorkProjectPositionIndex(runtimeWork, projectId)
  if (!indexed) return null
  const workspaces = runtimeWork.projects[indexed.projectIndex]?.deviceWorkspaces
  if (!workspaces) return null
  if (selectedDeviceWorkspaceId != null) {
    const workspaceIndex = indexed.availableWorkspaceIndexById.get(selectedDeviceWorkspaceId)
    return workspaceIndex === undefined ? null : (workspaces[workspaceIndex] ?? null)
  }
  return indexed.availableWorkspaceIndexes.length === 1
    ? (workspaces[indexed.availableWorkspaceIndexes[0]] ?? null)
    : null
}

export function workspaceTargetDeviceId(workspace: RuntimeDeviceWorkspace): string {
  const remoteHostId = workspace.remoteHostId?.trim()
  return workspace.workspaceSource === 'remote' && remoteHostId ? remoteHostId : workspace.deviceId
}

function runtimeWorkspaceTarget(
  workspace: RuntimeDeviceWorkspace,
  path: string,
  taskId?: string
): WorkspaceTarget {
  const target: WorkspaceTarget = {
    deviceId: workspaceTargetDeviceId(workspace),
    path,
    ...(taskId === undefined ? { source: 'project' } : { source: 'runtime', taskId }),
    ...(workspace.workspaceSource !== undefined
      ? { workspaceSource: workspace.workspaceSource }
      : {}),
  }
  const localSource = getLocalRuntimeWorkspaceIdentity(workspace)
  return localSource ? qualifyLocalRuntimeSource(target, localSource) : target
}

export function resolveProjectRuntimeWorkspaceTarget({
  currentProject,
  runtimeWork,
  selectedDeviceWorkspaceId,
}: ResolveProjectRuntimeWorkspaceTargetOptions): WorkspaceTarget | null {
  const workspace = selectProjectDeviceWorkspace(
    runtimeWork,
    currentProject?.id,
    selectedDeviceWorkspaceId
  )
  const workspacePath = workspace?.workspacePath.trim()
  if (!workspace || !workspacePath) return null

  return runtimeWorkspaceTarget(workspace, workspacePath)
}

export function resolveProjectRuntimeWorkspaceTargets({
  currentProject,
  runtimeWork,
}: ResolveProjectRuntimeWorkspaceTargetsOptions): WorkspaceTarget[] {
  return projectDeviceWorkspaces(runtimeWork, currentProject?.id).map(workspace =>
    runtimeWorkspaceTarget(workspace, workspace.workspacePath)
  )
}

function workspaceTargetFromRuntimeTask(
  workspace: RuntimeDeviceWorkspace,
  task: RuntimeTaskSummary
): WorkspaceTarget | null {
  const taskWorkspacePath = task.workspacePath.trim()
  const groupWorkspacePath = workspace.workspacePath.trim()
  // Only a first admission may still refer to a planned worktree. A queued
  // follow-up keeps the same materialized workspace as its previous turn.
  const queuedIndependentWorkspace =
    task.status === 'queued' &&
    !task.threadId?.trim() &&
    !task.executionState?.latestTurnId?.trim() &&
    (task.workspaceKind === 'worktree' ||
      workspace.workspaceKind === 'worktree' ||
      Boolean(task.worktreeId) ||
      Boolean(workspace.worktreeId) ||
      (Boolean(taskWorkspacePath) &&
        Boolean(groupWorkspacePath) &&
        taskWorkspacePath !== groupWorkspacePath))
  if (queuedIndependentWorkspace) return null

  const resolvedWorkspacePath =
    workspace.workspaceKind === 'worktree' || workspace.worktreeId
      ? workspace.workspacePath
      : task.workspacePath || workspace.workspacePath

  return runtimeWorkspaceTarget(workspace, resolvedWorkspacePath, task.taskId)
}

function runtimeTaskMatches(
  address: RuntimeTaskAddress,
  workspace: RuntimeDeviceWorkspace,
  task: RuntimeTaskSummary
) {
  if (workspace.deviceId !== address.deviceId || task.taskId !== address.taskId) {
    return false
  }

  const addressPath = address.workspacePath?.trim()
  if (!addressPath) return true

  const taskPath = task.workspacePath || workspace.workspacePath
  return addressPath === taskPath || addressPath === workspace.workspacePath
}

export function resolveRuntimeTaskSource({
  currentRuntimeTask,
  runtimeWork,
}: Pick<
  ResolveRuntimeWorkspaceContextOptions,
  'currentRuntimeTask' | 'runtimeWork'
>): RuntimeTaskSource | null {
  if (!currentRuntimeTask) return null
  for (const workspace of [
    ...(runtimeWork?.projects.flatMap(project => project.deviceWorkspaces) ?? []),
    ...(runtimeWork?.chats ?? []),
  ]) {
    const task = workspace.tasks.find(item =>
      runtimeTaskMatches(currentRuntimeTask, workspace, item)
    )
    if (task) return { workspace, task }
  }
  return null
}

export function resolveRuntimeWorkspaceContext({
  currentRuntimeTask,
  projects,
  runtimeWork,
}: ResolveRuntimeWorkspaceContextOptions): RuntimeWorkspaceContext | null {
  if (!currentRuntimeTask) return null

  for (const projectWork of runtimeWork?.projects ?? []) {
    for (const workspace of projectWork.deviceWorkspaces) {
      const task = workspace.tasks.find(item =>
        runtimeTaskMatches(currentRuntimeTask, workspace, item)
      )
      if (!task) continue

      return {
        project:
          projects.find(project => project.id === runtimeProjectUiId(projectWork.project)) ??
          runtimeProjectToProject(projectWork),
        workspaceTarget: workspaceTargetFromRuntimeTask(workspace, task),
      }
    }
  }

  for (const workspace of runtimeWork?.chats ?? []) {
    const task = workspace.tasks.find(item =>
      runtimeTaskMatches(currentRuntimeTask, workspace, item)
    )
    if (!task) continue

    return {
      project: null,
      workspaceTarget: workspaceTargetFromRuntimeTask(workspace, task),
    }
  }

  const workspacePath = currentRuntimeTask.workspacePath?.trim()
  if (!workspacePath) return null
  if (
    (currentRuntimeTask.workspaceKind === 'worktree' || currentRuntimeTask.worktreeId) &&
    !currentRuntimeTask.issueExecution
  ) {
    return null
  }

  return {
    project: null,
    workspaceTarget: {
      deviceId: currentRuntimeTask.deviceId,
      path: workspacePath,
      source: 'runtime',
      taskId: currentRuntimeTask.taskId,
    },
  }
}

export function workspaceTargetKey(target: WorkspaceTarget | null): string {
  return target
    ? `${target.deviceId}:${target.path}:${target.source}:${target.taskId ?? ''}:${target.workspaceSource ?? ''}`
    : ''
}
