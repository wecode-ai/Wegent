import type { WeworkWorkspaceRuntimePort, WorkspaceRuntimeTaskAddress } from '@wegent/collaboration'
import { modelSelectionFromRuntimeHandle } from '@wegent/chat-core/runtime-model-selection'
import type { CloudLoopItem, CloudProject } from '@/api/deliveries'
import type { RuntimeTaskAddress } from '@/types/api'
import type { WorkbenchServices } from './workbenchServices'

const cloudRuntimeApis = new WeakMap<WeworkWorkspaceRuntimePort, ProjectTaskRuntimeApi>()

export class ProjectSpaceTaskContextIncompleteError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ProjectSpaceTaskContextIncompleteError'
  }
}

export interface ProjectTaskRuntimeContext {
  linked_at?: string | null
  project: CloudProject
  loop_item: CloudLoopItem | null
}

export type CheckTaskBinding = (projectId: string, linkedAt?: string | null) => void

export interface ProjectTaskRuntimeApi {
  findCloudContextForTask(
    task: RuntimeTaskAddress,
    check?: CheckTaskBinding
  ): Promise<ProjectTaskRuntimeContext>
  bindTask(issueId: string, task: RuntimeTaskAddress, taskTitle?: string | null): Promise<void>
  verifyCloudSelection?(task: RuntimeTaskAddress): Promise<string | null>
  unbindCloudContext(
    task: RuntimeTaskAddress,
    issue?: { projectId: string; itemId: string }
  ): Promise<string | null | void>
  trackProjectTask(
    projectId: string,
    task: RuntimeTaskAddress,
    title: string,
    description: string
  ): Promise<{ item: CloudLoopItem }>
}

function toCloudProject(
  project: Awaited<ReturnType<WeworkWorkspaceRuntimePort['findCloudContextForTask']>>['project']
): CloudProject {
  return {
    ...project,
    provider_config: project.provider_config as CloudProject['provider_config'],
  }
}

function toCloudLoopItem(
  issue: Awaited<ReturnType<WeworkWorkspaceRuntimePort['findIssueForTask']>>
): CloudLoopItem {
  return { ...issue, current_delivery_id: null } as unknown as CloudLoopItem
}

export function toWorkspaceRuntimeTaskAddress(
  task: RuntimeTaskAddress
): WorkspaceRuntimeTaskAddress {
  const modelSelection = modelSelectionFromRuntimeHandle(task.runtimeHandle)
  const team = task.runtimeHandle?.wegentTeam as { id?: number } | undefined
  return {
    deviceId: task.deviceId,
    taskId: task.taskId,
    ...(team?.id ? { wegentTeamId: team.id } : {}),
    ...(modelSelection ? { modelSelection: { ...modelSelection } } : {}),
  }
}

export function createCloudProjectTaskRuntimeApi(
  port: WeworkWorkspaceRuntimePort
): ProjectTaskRuntimeApi {
  const existing = cloudRuntimeApis.get(port)
  if (existing) return existing
  const api: ProjectTaskRuntimeApi = {
    async findCloudContextForTask(task, check) {
      const sharedTask = toWorkspaceRuntimeTaskAddress(task)
      const context = await port.findCloudContextForTask(sharedTask)
      check?.(context.project.id, context.linkedAt)
      let issue: Awaited<ReturnType<WeworkWorkspaceRuntimePort['findIssueForTask']>> | null = null
      if (context.issueId) {
        try {
          issue = await port.findIssueForTask(sharedTask)
        } catch (cause) {
          // The first read found an Issue. A failed second read cannot establish
          // that the task is unbound, even if the Issue is now missing.
          throw new ProjectSpaceTaskContextIncompleteError('Failed to resolve the task Issue', {
            cause,
          })
        }
        if (issue.id !== context.issueId || issue.cloud_project_id !== context.project.id)
          throw new ProjectSpaceTaskContextIncompleteError(
            'Project-space task context changed during lookup'
          )
      }
      return {
        project: toCloudProject(context.project),
        linked_at: context.linkedAt,
        loop_item: issue ? toCloudLoopItem(issue) : null,
      }
    },
    async bindTask(issueId, task, taskTitle) {
      await port.bindTask(issueId, toWorkspaceRuntimeTaskAddress(task), taskTitle)
    },
    verifyCloudSelection(task) {
      return port.verifyCloudSelection(toWorkspaceRuntimeTaskAddress(task))
    },
    unbindCloudContext(task, issue) {
      return port.unbindCloudContext(toWorkspaceRuntimeTaskAddress(task), issue)
    },
    async trackProjectTask(projectId, task, title, description) {
      const result = await port.trackProjectTask(
        projectId,
        toWorkspaceRuntimeTaskAddress(task),
        title,
        description
      )
      return { item: toCloudLoopItem(result.issue) }
    },
  }
  cloudRuntimeApis.set(port, api)
  return api
}

function localProjectTaskRuntimeApi(
  services: WorkbenchServices
): ProjectTaskRuntimeApi | undefined {
  return services.projectSpaceApis?.local
}

function cloudProjectTaskRuntimeApi(
  services: WorkbenchServices
): ProjectTaskRuntimeApi | undefined {
  return services.workspaceRuntimePort
    ? createCloudProjectTaskRuntimeApi(services.workspaceRuntimePort)
    : undefined
}

export function projectTaskRuntimeApiForProject(
  services: WorkbenchServices | undefined,
  project: Pick<CloudProject, 'project_store' | 'task_provider'>
): ProjectTaskRuntimeApi | undefined {
  if (!services) return undefined
  return project.project_store === 'local' || project.task_provider === 'dingtalk_aitable'
    ? localProjectTaskRuntimeApi(services)
    : cloudProjectTaskRuntimeApi(services)
}
