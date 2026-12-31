import { getRuntimeProjectOwner, isDeviceRuntimeProject } from '@/lib/runtime-project-state'
import { normalizeRuntimeWorkspacePath, runtimeProjectUiId } from '@/lib/runtime-project'
import type {
  RuntimeDeviceWorkspace,
  RuntimeTaskCreateRequest,
  RuntimeWorkListResponse,
} from '@/types/api'

export type RuntimeTaskWorkspaceBinding = Pick<
  RuntimeTaskCreateRequest,
  | 'projectId'
  | 'deviceWorkspaceId'
  | 'deviceId'
  | 'runtimeProjectKey'
  | 'runtimeProjectName'
  | 'runtimeWorkspaceRoots'
>

export interface RuntimeTaskWorkspaceSelection {
  binding: RuntimeTaskWorkspaceBinding
  deviceId: string
}

interface ResolveRuntimeTaskWorkspaceBindingInput {
  runtimeWork: RuntimeWorkListResponse | null | undefined
  projectUiId: number | null | undefined
  deviceWorkspaceId?: number | null
}

function executionDeviceId(workspace: RuntimeDeviceWorkspace): string {
  const remoteHostId = workspace.remoteHostId?.trim()
  return workspace.workspaceSource === 'remote' && remoteHostId ? remoteHostId : workspace.deviceId
}

function selectedWorkspace(
  workspaces: RuntimeDeviceWorkspace[],
  deviceWorkspaceId?: number | null,
  primaryRoot?: string
): RuntimeDeviceWorkspace | null {
  const available = workspaces.filter(workspace => workspace.available)
  if (deviceWorkspaceId != null) {
    return available.find(workspace => workspace.id === deviceWorkspaceId) ?? null
  }
  if (primaryRoot)
    return (
      available.find(
        workspace =>
          !workspace.worktreeId &&
          workspace.workspaceKind !== 'worktree' &&
          normalizeRuntimeWorkspacePath(workspace.workspacePath) ===
            normalizeRuntimeWorkspacePath(primaryRoot)
      ) ?? null
    )
  return available.length === 1 ? available[0] : null
}

export function normalizedRuntimeWorkspaceRoots(
  roots: { path: string }[] | null | undefined
): string[] {
  return [
    ...new Set((roots ?? []).map(root => normalizeRuntimeWorkspacePath(root.path)).filter(Boolean)),
  ]
}

function resolveSelectedWorkspace({
  runtimeWork,
  projectUiId,
  deviceWorkspaceId,
}: ResolveRuntimeTaskWorkspaceBindingInput) {
  if (projectUiId == null) return null
  const projectWork = runtimeWork?.projects.find(
    item => runtimeProjectUiId(item.project) === projectUiId
  )
  if (!projectWork) return null

  const workspace = selectedWorkspace(
    projectWork.deviceWorkspaces,
    deviceWorkspaceId,
    isDeviceRuntimeProject(projectWork.project) ? projectWork.project.roots?.[0]?.path : undefined
  )
  return workspace ? { projectWork, workspace } : null
}

export function resolveRuntimeTaskWorkspaceSelection(
  input: ResolveRuntimeTaskWorkspaceBindingInput
): RuntimeTaskWorkspaceSelection | null {
  const resolved = resolveSelectedWorkspace(input)
  if (!resolved) return null
  const { projectWork, workspace } = resolved
  const deviceId = executionDeviceId(workspace)

  const isDeviceProject = isDeviceRuntimeProject(projectWork.project)
  const backendProjectId =
    workspace.projectId ?? (!isDeviceProject ? projectWork.project.id : undefined)
  if (backendProjectId != null) {
    return {
      binding: {
        projectId: backendProjectId,
        ...(workspace.id != null ? { deviceWorkspaceId: workspace.id } : {}),
      },
      deviceId,
    }
  }

  const runtimeProjectKey = getRuntimeProjectOwner(projectWork).projectKey
  if (!runtimeProjectKey) return null
  return {
    binding: {
      deviceId,
      runtimeProjectKey,
      runtimeProjectName: projectWork.project.name,
      runtimeWorkspaceRoots: normalizedRuntimeWorkspaceRoots(projectWork.project.roots),
    },
    deviceId,
  }
}

export function resolveRuntimeTaskWorkspaceBinding(
  input: ResolveRuntimeTaskWorkspaceBindingInput
): RuntimeTaskWorkspaceBinding | null {
  return resolveRuntimeTaskWorkspaceSelection(input)?.binding ?? null
}

export function runtimeTaskProjectUiId(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  request:
    | Pick<
        RuntimeTaskCreateRequest,
        'deviceId' | 'deviceWorkspaceId' | 'projectId' | 'workspacePath' | 'runtimeProjectKey'
      >
    | null
    | undefined
): number | null {
  if (!request) return null

  if (request.projectId != null) {
    const projectWork = runtimeWork?.projects.find(item =>
      item.deviceWorkspaces.some(
        workspace =>
          workspace.projectId === request.projectId &&
          (request.deviceWorkspaceId == null || workspace.id === request.deviceWorkspaceId)
      )
    )
    if (projectWork) return runtimeProjectUiId(projectWork.project)
  }

  const directDeviceId = request.deviceId?.trim()
  const directWorkspacePath = normalizeRuntimeWorkspacePath(request.workspacePath ?? '')
  if (directDeviceId && directWorkspacePath) {
    const projectWork = runtimeWork?.projects.find(item =>
      item.deviceWorkspaces.some(
        workspace =>
          executionDeviceId(workspace) === directDeviceId &&
          normalizeRuntimeWorkspacePath(workspace.workspacePath) === directWorkspacePath
      )
    )
    if (projectWork) return runtimeProjectUiId(projectWork.project)
  }

  const runtimeProjectKey = request.runtimeProjectKey?.trim()
  const deviceId = request.deviceId?.trim()
  if (!runtimeProjectKey || !deviceId) return null
  const projectWork = runtimeWork?.projects.find(
    item =>
      getRuntimeProjectOwner(item).projectKey === runtimeProjectKey &&
      item.deviceWorkspaces.some(workspace => executionDeviceId(workspace) === deviceId)
  )
  return projectWork ? runtimeProjectUiId(projectWork.project) : null
}

export function withoutRuntimeTaskWorkspaceBinding<
  Request extends Partial<RuntimeTaskCreateRequest>,
>(request: Request): Request {
  const taskIntent = { ...request }
  delete taskIntent.projectId
  delete taskIntent.deviceWorkspaceId
  delete taskIntent.deviceId
  delete taskIntent.workspacePath
  delete taskIntent.runtimeProjectKey
  delete taskIntent.runtimeProjectName
  delete taskIntent.runtimeWorkspaceRoots
  return taskIntent
}
