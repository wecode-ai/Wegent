import type { CollaborationExecutionEnvironment, SharedWorkspaceApi } from '@wegent/collaboration'
import { isDefaultWorkItemProject, type CloudProject } from '@/api/deliveries'
import { DshExecutorTransportError } from '@/api/dsh/executorTransport'
import { ApiError } from '@/api/http'
import { getRuntimeProviderByShell, isKnownRuntimeProviderId } from '@/providers'
import { LOCAL_WORKSPACE_ID } from './localWorkspaceApi'

function executionEnvironmentIdentity(environment: CollaborationExecutionEnvironment): string {
  return (
    environment.app_device_id?.trim() ||
    environment.device_key?.trim() ||
    `device:${environment.device_id ?? environment.id}`
  )
}

export function mergeExecutionEnvironmentResources(
  localEnvironments: CollaborationExecutionEnvironment[],
  cloudEnvironments: CollaborationExecutionEnvironment[]
): CollaborationExecutionEnvironment[] {
  const currentLocalDeviceKeys = new Set(
    localEnvironments
      .filter(environment => environment.kind === 'local_device')
      .map(executionEnvironmentIdentity)
  )
  const seen = new Set<string>()
  return cloudEnvironments.flatMap(environment => {
    const identity = executionEnvironmentIdentity(environment)
    // Historical records can share a desktop alias without being the same resource.
    const resourceId = String(environment.device_id ?? environment.id)
    if (seen.has(resourceId)) return []
    seen.add(resourceId)
    return [
      currentLocalDeviceKeys.has(identity)
        ? { ...environment, is_current_device: true }
        : environment,
    ]
  })
}

export function adaptWeworkWorkspaceApi(api: SharedWorkspaceApi): SharedWorkspaceApi {
  const resources = api.resources
  return {
    ...api,
    resources: resources && {
      ...resources,
      async list(options) {
        const catalog = await resources.list(options)
        if (!options?.market || options.projectId) return catalog
        // Match the local editor's provider IDs and the cloud editor's shell names.
        // Only shared profiles intentionally omit the owner's shell in this catalog.
        return {
          ...catalog,
          agents: catalog.agents.filter(agent => {
            if (agent.location === 'local') return isKnownRuntimeProviderId(agent.runtime)
            if (agent.shared && agent.runtime == null) return true
            return Boolean(getRuntimeProviderByShell(agent.runtime))
          }),
        }
      },
    },
    projects: {
      ...api.projects,
      async list(workspaceId) {
        return (await api.projects.list(workspaceId)).filter(
          project => !isDefaultWorkItemProject(project as CloudProject)
        )
      },
    },
  }
}

export function createWeworkPlatformApi(
  cloudApi: SharedWorkspaceApi | undefined,
  localWorkspaceApi: SharedWorkspaceApi | null,
  getProjectStore?: (projectId: string) => 'local' | 'cloud' | undefined
): SharedWorkspaceApi | null {
  if (!localWorkspaceApi) return cloudApi ? adaptWeworkWorkspaceApi(cloudApi) : null
  const localApi = localWorkspaceApi
  if (!cloudApi?.workspaces) {
    return adaptWeworkWorkspaceApi({
      ...localApi,
      resources: localApi.resources && {
        ...localApi.resources,
        async list(options) {
          if (options?.discovery) return { agents: [], execution_environments: [] }
          return localApi.resources!.list(options)
        },
      },
      projects: {
        ...localApi.projects,
        async create() {
          throw new Error('Cloud project creation is unavailable')
        },
      },
    })
  }

  const isLocalWorkspace = (workspaceId: string | undefined) => workspaceId === LOCAL_WORKSPACE_ID
  const localProject = async (projectId: string) => {
    const projects = await localApi.projects.list()
    return projects.find(project => String(project.id) === projectId)
  }
  const projectLocation = async (projectId: string) =>
    getProjectStore?.(projectId) ?? ((await localProject(projectId)) ? 'local' : 'cloud')
  const projectAutomations = async (projectId: string) => {
    const target = (await projectLocation(projectId)) === 'local' ? localApi : cloudApi
    if (!target.automations) {
      throw new Error('Automation API is unavailable')
    }
    return target.automations
  }
  const localIssue = async (issueId: string) => {
    try {
      return await localApi.issues.get(issueId)
    } catch (error) {
      if (
        (error instanceof ApiError && error.status === 404) ||
        (error instanceof DshExecutorTransportError && error.code === 'not_found')
      ) {
        return undefined
      }
      throw error
    }
  }
  const issueLocation = async (issueId: string) => ((await localIssue(issueId)) ? 'local' : 'cloud')

  return adaptWeworkWorkspaceApi({
    ...cloudApi,
    workspaces: {
      ...cloudApi.workspaces,
      async list() {
        const localWorkspace = await localApi.workspaces!.get(LOCAL_WORKSPACE_ID)
        try {
          return [localWorkspace, ...(await cloudApi.workspaces!.list())]
        } catch {
          return [localWorkspace]
        }
      },
      get(workspaceId) {
        return isLocalWorkspace(workspaceId)
          ? localApi.workspaces!.get(workspaceId)
          : cloudApi.workspaces!.get(workspaceId)
      },
      create: cloudApi.workspaces.create,
      update(workspaceId, input) {
        return isLocalWorkspace(workspaceId)
          ? localApi.workspaces!.update(workspaceId, input)
          : cloudApi.workspaces!.update(workspaceId, input)
      },
      archive(workspaceId, version) {
        return isLocalWorkspace(workspaceId)
          ? localApi.workspaces!.archive(workspaceId, version)
          : cloudApi.workspaces!.archive(workspaceId, version)
      },
      listMembers(workspaceId) {
        return isLocalWorkspace(workspaceId)
          ? localApi.workspaces!.listMembers(workspaceId)
          : cloudApi.workspaces!.listMembers(workspaceId)
      },
      addMember(workspaceId, input) {
        return isLocalWorkspace(workspaceId)
          ? localApi.workspaces!.addMember(workspaceId, input)
          : cloudApi.workspaces!.addMember(workspaceId, input)
      },
      updateMember(workspaceId, memberUserId, input) {
        return isLocalWorkspace(workspaceId)
          ? localApi.workspaces!.updateMember(workspaceId, memberUserId, input)
          : cloudApi.workspaces!.updateMember(workspaceId, memberUserId, input)
      },
      removeMember(workspaceId, memberUserId) {
        return isLocalWorkspace(workspaceId)
          ? localApi.workspaces!.removeMember(workspaceId, memberUserId)
          : cloudApi.workspaces!.removeMember(workspaceId, memberUserId)
      },
      async createTemplateAgent(workspaceId, agent, routing) {
        if (!isLocalWorkspace(workspaceId) || !localApi.workspaces!.createTemplateAgent)
          throw new Error('Local template Agent storage is unavailable')
        return localApi.workspaces!.createTemplateAgent(workspaceId, agent, routing)
      },
      listAgents(workspaceId, options) {
        const api = isLocalWorkspace(workspaceId) ? localApi : cloudApi
        return options
          ? api.workspaces!.listAgents(workspaceId, options)
          : api.workspaces!.listAgents(workspaceId)
      },
      addAgent(workspaceId, input) {
        return isLocalWorkspace(workspaceId)
          ? localApi.workspaces!.addAgent(workspaceId, input)
          : cloudApi.workspaces!.addAgent(workspaceId, input)
      },
      removeAgent(workspaceId, teamId) {
        return isLocalWorkspace(workspaceId)
          ? localApi.workspaces!.removeAgent(workspaceId, teamId)
          : cloudApi.workspaces!.removeAgent(workspaceId, teamId)
      },
      listCollaborationGroups(workspaceId) {
        return isLocalWorkspace(workspaceId)
          ? localApi.workspaces!.listCollaborationGroups(workspaceId)
          : cloudApi.workspaces!.listCollaborationGroups(workspaceId)
      },
      createCollaborationGroup(workspaceId, input) {
        return isLocalWorkspace(workspaceId)
          ? localApi.workspaces!.createCollaborationGroup(workspaceId, input)
          : cloudApi.workspaces!.createCollaborationGroup(workspaceId, input)
      },
      updateCollaborationGroup(workspaceId, groupId, input) {
        return isLocalWorkspace(workspaceId)
          ? localApi.workspaces!.updateCollaborationGroup(workspaceId, groupId, input)
          : cloudApi.workspaces!.updateCollaborationGroup(workspaceId, groupId, input)
      },
      removeCollaborationGroup(workspaceId, groupId) {
        return isLocalWorkspace(workspaceId)
          ? localApi.workspaces!.removeCollaborationGroup(workspaceId, groupId)
          : cloudApi.workspaces!.removeCollaborationGroup(workspaceId, groupId)
      },
      listExecutionEnvironments(workspaceId) {
        return isLocalWorkspace(workspaceId)
          ? localApi.workspaces!.listExecutionEnvironments(workspaceId)
          : cloudApi.workspaces!.listExecutionEnvironments(workspaceId)
      },
      addExecutionEnvironment(workspaceId, input) {
        return isLocalWorkspace(workspaceId)
          ? localApi.workspaces!.addExecutionEnvironment(workspaceId, input)
          : cloudApi.workspaces!.addExecutionEnvironment(workspaceId, input)
      },
      removeExecutionEnvironment(workspaceId, deviceId) {
        return isLocalWorkspace(workspaceId)
          ? localApi.workspaces!.removeExecutionEnvironment(workspaceId, deviceId)
          : cloudApi.workspaces!.removeExecutionEnvironment(workspaceId, deviceId)
      },
    },
    projects: {
      ...cloudApi.projects,
      async list(workspaceId) {
        if (isLocalWorkspace(workspaceId)) {
          return localApi.projects.list(LOCAL_WORKSPACE_ID)
        }
        if (workspaceId) {
          return cloudApi.projects.list(workspaceId)
        }
        const localProjects = await localApi.projects.list(LOCAL_WORKSPACE_ID)
        try {
          return [...localProjects, ...(await cloudApi.projects.list())]
        } catch {
          return localProjects
        }
      },
      async get(projectId) {
        const store = getProjectStore?.(projectId)
        if (store) return (store === 'local' ? localApi : cloudApi).projects.get(projectId)
        return (await localProject(projectId)) ?? cloudApi.projects.get(projectId)
      },
      async update(projectId, input) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.projects.update(projectId, input)
          : cloudApi.projects.update(projectId, input)
      },
      async archive(projectId, version) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.projects.archive(projectId, version)
          : cloudApi.projects.archive(projectId, version)
      },
      async listExecutionEnvironments(projectId) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.projects.listExecutionEnvironments(projectId)
          : cloudApi.projects.listExecutionEnvironments(projectId)
      },
      async addExecutionEnvironment(projectId, deviceId) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.projects.addExecutionEnvironment(projectId, deviceId)
          : cloudApi.projects.addExecutionEnvironment(projectId, deviceId)
      },
      async removeExecutionEnvironment(projectId, deviceId) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.projects.removeExecutionEnvironment(projectId, deviceId)
          : cloudApi.projects.removeExecutionEnvironment(projectId, deviceId)
      },
      async importMessages(projectId, input) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.projects.importMessages(projectId, input)
          : cloudApi.projects.importMessages(projectId, input)
      },
      async listCollaborationGroups(projectId) {
        return (await projectLocation(projectId)) === 'local'
          ? (localApi.projects.listCollaborationGroups?.(projectId) ?? [])
          : (cloudApi.projects.listCollaborationGroups?.(projectId) ?? [])
      },
      async adoptPersonalTeam(projectId, input) {
        const target =
          (await projectLocation(projectId)) === 'local' ? localApi.projects : cloudApi.projects
        if (!target.adoptPersonalTeam) throw new Error('Personal team binding API is unavailable')
        await target.adoptPersonalTeam(projectId, input)
      },
      async addCollaborationGroup(projectId, groupId) {
        const target =
          (await projectLocation(projectId)) === 'local' ? localApi.projects : cloudApi.projects
        if (!target.addCollaborationGroup) {
          throw new Error('Collaboration group API is unavailable')
        }
        return target.addCollaborationGroup(projectId, groupId)
      },
      async createCollaborationGroup(projectId, input) {
        const target =
          (await projectLocation(projectId)) === 'local' ? localApi.projects : cloudApi.projects
        if (!target.createCollaborationGroup) {
          throw new Error('Collaboration group API is unavailable')
        }
        return target.createCollaborationGroup(projectId, input)
      },
      async updateCollaborationGroup(projectId, groupId, input) {
        const target =
          (await projectLocation(projectId)) === 'local' ? localApi.projects : cloudApi.projects
        if (!target.updateCollaborationGroup) {
          throw new Error('Collaboration group API is unavailable')
        }
        return target.updateCollaborationGroup(projectId, groupId, input)
      },
      async removeCollaborationGroup(projectId, groupId) {
        const target =
          (await projectLocation(projectId)) === 'local' ? localApi.projects : cloudApi.projects
        if (!target.removeCollaborationGroup) {
          throw new Error('Collaboration group API is unavailable')
        }
        return target.removeCollaborationGroup(projectId, groupId)
      },
    },
    members: {
      ...cloudApi.members,
      list(projectId) {
        return projectLocation(projectId).then(location =>
          location === 'local' ? localApi.members.list(projectId) : cloudApi.members.list(projectId)
        )
      },
      searchUsers(query) {
        return cloudApi.members.searchUsers(query)
      },
      async add(projectId, memberUserId, role) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.members.add(projectId, memberUserId, role)
          : cloudApi.members.add(projectId, memberUserId, role)
      },
      async update(projectId, memberUserId, input) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.members.update(projectId, memberUserId, input)
          : cloudApi.members.update(projectId, memberUserId, input)
      },
      async remove(projectId, memberUserId) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.members.remove(projectId, memberUserId)
          : cloudApi.members.remove(projectId, memberUserId)
      },
    },
    agents: {
      ...cloudApi.agents,
      async remove(projectId, agentId, version) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.agents.remove(projectId, agentId, version)
          : cloudApi.agents.remove(projectId, agentId, version)
      },
      async list(projectId, options) {
        const api = (await projectLocation(projectId)) === 'local' ? localApi : cloudApi
        return options ? api.agents.list(projectId, options) : api.agents.list(projectId)
      },
      async create(projectId, input, store) {
        const local = store ? store === 'local' : (await projectLocation(projectId)) === 'local'
        return local
          ? localApi.agents.create(projectId, input)
          : cloudApi.agents.create(projectId, input)
      },
      async update(projectId, agentId, input) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.agents.update(projectId, agentId, input)
          : cloudApi.agents.update(projectId, agentId, input)
      },
    },
    automations: {
      async list(projectId) {
        return (await projectAutomations(projectId)).list(projectId)
      },
      async create(projectId, input) {
        return (await projectAutomations(projectId)).create(projectId, input)
      },
      async migrateWorkflow(projectId, input) {
        return (await projectAutomations(projectId)).migrateWorkflow(projectId, input)
      },
      async update(projectId, automationId, input) {
        return (await projectAutomations(projectId)).update(projectId, automationId, input)
      },
      async remove(projectId, automationId) {
        return (await projectAutomations(projectId)).remove(projectId, automationId)
      },
      async runNow(projectId, automationId) {
        return (await projectAutomations(projectId)).runNow(projectId, automationId)
      },
      async listRuns(projectId, automationId) {
        return (await projectAutomations(projectId)).listRuns(projectId, automationId)
      },
      async cancelRun(projectId, runId) {
        return (await projectAutomations(projectId)).cancelRun(projectId, runId)
      },
      async retryRun(projectId, runId) {
        return (await projectAutomations(projectId)).retryRun(projectId, runId)
      },
    },
    issues: {
      async submitRound(projectId, input) {
        const issues =
          (await projectLocation(projectId)) === 'local' ? localApi.issues : cloudApi.issues
        if (!issues.submitRound) throw new Error('Issue coordination is unavailable')
        await issues.submitRound(projectId, input)
      },
      async decideRound(projectId, input) {
        const issues =
          (await projectLocation(projectId)) === 'local' ? localApi.issues : cloudApi.issues
        if (!issues.decideRound) throw new Error('Issue coordination is unavailable')
        await issues.decideRound(projectId, input)
      },
      async list(projectId, filters) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.issues.list(projectId, filters)
          : cloudApi.issues.list(projectId, filters)
      },
      async listPage(projectId, input) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.issues.listPage(projectId, input)
          : cloudApi.issues.listPage(projectId, input)
      },
      async getBoardSnapshot(projectId) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.issues.getBoardSnapshot(projectId)
          : cloudApi.issues.getBoardSnapshot(projectId)
      },
      async get(issueId) {
        return (await localIssue(issueId)) ?? cloudApi.issues.get(issueId)
      },
      async create(projectId, input) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.issues.create(projectId, input)
          : cloudApi.issues.create(projectId, input)
      },
      async update(issueId, input) {
        return (await issueLocation(issueId)) === 'local'
          ? localApi.issues.update(issueId, input)
          : cloudApi.issues.update(issueId, input)
      },
      async assign(projectId, issueId, input) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.issues.assign(projectId, issueId, input)
          : cloudApi.issues.assign(projectId, issueId, input)
      },
      async approveRun(projectId, issueId, version) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.issues.approveRun(projectId, issueId, version)
          : cloudApi.issues.approveRun(projectId, issueId, version)
      },
      async rejectRun(projectId, issueId, version, reason) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.issues.rejectRun(projectId, issueId, version, reason)
          : cloudApi.issues.rejectRun(projectId, issueId, version, reason)
      },
      async archive(issueId) {
        return (await issueLocation(issueId)) === 'local'
          ? localApi.issues.archive(issueId)
          : cloudApi.issues.archive(issueId)
      },
      async listArchived(projectId, input) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.issues.listArchived(projectId, input)
          : cloudApi.issues.listArchived(projectId, input)
      },
      async restore(issueId) {
        return (await issueLocation(issueId)) === 'local'
          ? localApi.issues.restore(issueId)
          : cloudApi.issues.restore(issueId)
      },
      async reorder(projectId, input) {
        return (await projectLocation(projectId)) === 'local'
          ? localApi.issues.reorder(projectId, input)
          : cloudApi.issues.reorder(projectId, input)
      },
      async markRead(issueId, activitySequence, contentRevision) {
        return (await issueLocation(issueId)) === 'local'
          ? localApi.issues.markRead(issueId, activitySequence, contentRevision)
          : cloudApi.issues.markRead(issueId, activitySequence, contentRevision)
      },
    },
    resources: {
      agentAccess: cloudApi.resources?.agentAccess,
      listIssueGroups: cloudApi.resources?.listIssueGroups,
      async removeDevice(device) {
        if (!cloudApi.resources?.removeDevice) {
          throw new Error('Device deletion is unavailable')
        }
        await cloudApi.resources.removeDevice(device)
      },
      devices: {
        ...localApi.resources?.devices,
        ...cloudApi.resources?.devices,
      },
      async list(options) {
        if (options?.discovery) {
          if (!cloudApi.resources) throw new Error('Cloud agent directory is unavailable')
          return cloudApi.resources.list(options)
        }
        if (options?.projectId && cloudApi.resources) return cloudApi.resources.list(options)
        const [local, cloud] = await Promise.allSettled([
          localApi.resources?.list(options) ??
            Promise.resolve({ agents: [], execution_environments: [] }),
          cloudApi.resources?.list(options),
        ])
        if (options?.market) {
          if (local.status === 'rejected') {
            if (cloud.status === 'fulfilled' && cloud.value)
              return { ...cloud.value, unavailableSource: 'local' }
            throw local.reason
          }
          if (cloud.status === 'rejected') return { ...local.value, unavailableSource: 'cloud' }
        }
        if (local.status === 'rejected') throw local.reason
        const localResources = local.value
        if (cloud.status === 'rejected' || !cloud.value) return localResources
        const cloudResources = cloud.value
        return {
          agents: [
            ...localResources.agents.map(agent => ({ ...agent, location: 'local' as const })),
            ...cloudResources.agents.map(agent => ({ ...agent, location: 'cloud' as const })),
          ],
          execution_environments: mergeExecutionEnvironmentResources(
            localResources.execution_environments,
            cloudResources.execution_environments
          ),
        }
      },
      async removeAgent(agent) {
        const target =
          (agent.location ?? 'cloud') === 'local' ? localApi.resources : cloudApi.resources
        if (!target?.removeAgent) {
          throw new Error('Agent deletion is unavailable')
        }
        await target.removeAgent(agent)
      },
    },
  })
}
