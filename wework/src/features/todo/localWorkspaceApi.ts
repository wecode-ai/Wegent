import { groupAgentModels, resolveRunnerSelection, runnerModelKey } from '@wegent/collaboration'
import { createAssignmentCatalogLoader } from '@/api/local/assignmentRouting'
import { isKnownRuntimeProviderId } from '@/providers'
import { requestRunnerSelection } from '@wegent/collaboration/runner-selection'
import {
  mapAutomationExecutionCatalog,
  type CollaborationExecutionEnvironmentConfig,
  type CollaborationMember,
  type CollaborationGroup,
  type CollaborationProject,
  type CollaborationWorkspace,
  type SharedWorkspaceApi,
  type WorkspaceAutomationRule,
} from '@wegent/collaboration'
import {
  DEFAULT_WORK_ITEM_PROJECT_ID,
  isDefaultWorkItemProject,
  type CloudProject,
} from '@/api/deliveries'
import {
  createWeworkAutomationSharedWorkspaceApi,
  createWeworkDeliverySharedWorkspaceApi,
} from '@/features/collaboration'
import type {
  ProjectSpaceApis,
  ProjectSpaceDetailServices,
} from '@/features/workbench/workbenchServices'
import type {
  LocalProjectChatAgent,
  LocalProjectChatAgentCreateInput,
} from '@/api/local/localDelivery'
import {
  ensureDefaultLocalAgent,
  isDefaultLocalAgent,
  isDefaultLocalAgentName,
} from '@/features/collaboration/defaultLocalAgent'
import { sha256Hex } from '@/api/fileHash'
import { loadWorkspaceCatalog } from './localWorkspaceCatalog'
import { createProjectChatComments } from '@/features/collaboration/projectChatComments'
export const LOCAL_WORKSPACE_ID = 'wework-local-workspace'

function assertValidCollaborationGroup(
  leader: CollaborationGroup['leader'],
  members: CollaborationGroup['members'],
  stages: CollaborationGroup['stages']
) {
  const identity = (member: CollaborationGroup['leader']) => `${member.kind}:${member.id}`
  const leaderIdentity = identity(leader)
  const memberIdentities = members.map(identity)
  const uniqueMemberIdentities = new Set(memberIdentities)
  if (uniqueMemberIdentities.size !== memberIdentities.length) {
    throw new Error('Collaboration group members must be unique')
  }
  if (!uniqueMemberIdentities.has(leaderIdentity)) {
    throw new Error('Leader must be a member of the collaboration group')
  }
  stages.forEach(stage => {
    if (!stage.assignee) return
    const assigneeIdentity = identity(stage.assignee)
    if (!uniqueMemberIdentities.has(assigneeIdentity)) {
      throw new Error('Collaboration group stage assignee must be a group member')
    }
    if (assigneeIdentity === leaderIdentity) {
      throw new Error('Collaboration group leader cannot execute a stage')
    }
  })
}

export function createLocalWorkspaceApi(
  deliveryApi: ProjectSpaceApis['local'] | undefined,
  userId: number,
  userName: string,
  userEmail: string | null,
  detailServices?: ProjectSpaceDetailServices,
  locale: 'zh-CN' | 'en' = 'zh-CN'
): SharedWorkspaceApi | null {
  if (!deliveryApi) return null
  const coordinationApi = deliveryApi.issueCoordination
  const delivery = createWeworkDeliverySharedWorkspaceApi(deliveryApi)
  const automation = createWeworkAutomationSharedWorkspaceApi(
    deliveryApi,
    detailServices?.projectAutomationApi,
    detailServices?.projectIncomingHookApi
  )
  const decorateProject = (project: CollaborationProject): CollaborationProject => ({
    ...project,
    workspace_id: LOCAL_WORKSPACE_ID,
    current_user_id: userId,
    current_user_name: userName,
  })
  const projects = async () =>
    (await delivery.projects.list())
      .filter(project => !isDefaultWorkItemProject(project as CloudProject))
      .map(decorateProject)
  const projectAgentApi = detailServices?.localProjectChatAgentApi
  const localExecutionDevices = async () => {
    const devices = await detailServices?.deviceApi.listDevices()
    return (devices ?? []).filter(
      device => device.device_type === 'local' || device.device_type === 'app'
    )
  }
  const executionEnvironments = async () => {
    const [devices, inventory] = await Promise.all([
      localExecutionDevices(),
      projectAgentApi?.listEnvironments().catch(() => []),
    ])
    const runtimesByDevice = new Map(
      inventory?.map(environment => [environment.device_key, environment.runtimes])
    )
    const now = new Date().toISOString()
    return devices.map(device => ({
      id: `device:${device.device_id}`,
      device_id: device.id,
      device_key: device.device_id,
      ...(device.app_device_id ? { app_device_id: device.app_device_id } : {}),
      ...(device.runtime_instance_id ? { runtime_instance_id: device.runtime_instance_id } : {}),
      ...(device.local_identity_unresolved ? { local_identity_unresolved: true } : {}),
      is_current_device: true,
      name: device.name,
      kind: 'local_device' as const,
      coding_tools: runtimesByDevice.get(device.device_id) ?? [],
      owner_type: 'user' as const,
      owner_id: String(userId),
      owner_name: userName,
      status:
        device.status === 'online' || device.status === 'busy'
          ? ('online' as const)
          : ('offline' as const),
      updated_at: now,
    }))
  }
  const executionEnvironmentFingerprint = async (
    configuration: CollaborationExecutionEnvironmentConfig
  ) =>
    sha256Hex(
      new Blob([
        JSON.stringify({
          repositories: configuration.repositories.map(repository => ({
            name: repository.name.trim(),
            url: repository.url.trim(),
            ref: repository.ref.trim(),
            path: repository.path.trim(),
            primary: repository.primary,
          })),
          setup_steps: configuration.setup_steps
            .filter(step => step.command.trim())
            .map(step => ({
              command: step.command.trim(),
              working_directory: step.working_directory.trim(),
            })),
        }),
      ])
    )
  const commandOutputRecord = (value: unknown): Record<string, unknown> => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>
    }
    if (typeof value !== 'string') return {}
    try {
      const parsed = JSON.parse(value) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    } catch {
      return {}
    }
  }
  const initializeProjectExecutionEnvironment = async (
    projectId: string,
    input: { deviceId: number; version: number }
  ): Promise<CollaborationProject> => {
    const deviceApi = detailServices?.deviceApi
    if (!deviceApi) {
      throw new Error(
        locale === 'zh-CN' ? '当前设备执行服务不可用' : 'The current device executor is unavailable'
      )
    }
    const [project, environments] = await Promise.all([
      delivery.projects.get(projectId),
      localExecutionDevices(),
    ])
    const environment = environments.find(candidate => candidate.id === input.deviceId)
    const deviceKey = environment?.device_id?.trim()
    if (!environment || !deviceKey) {
      throw new Error(locale === 'zh-CN' ? '未找到执行设备' : 'Execution device was not found')
    }
    if (environment.status !== 'online' && environment.status !== 'busy') {
      throw new Error(locale === 'zh-CN' ? '执行设备当前不在线' : 'Execution device is offline')
    }
    const configuration: CollaborationExecutionEnvironmentConfig =
      project.execution_environment ?? {
        repositories: [],
        setup_steps: [],
      }
    const fingerprint = await executionEnvironmentFingerprint(configuration)
    const baseConfiguration: CollaborationExecutionEnvironmentConfig = {
      workspace_policy: configuration.workspace_policy ?? 'git_worktree',
      repositories: configuration.repositories,
      setup_steps: configuration.setup_steps,
      fingerprint,
      devices:
        configuration.fingerprint === fingerprint ? { ...(configuration.devices ?? {}) } : {},
    }
    const persistDeviceState = async (
      state: NonNullable<CollaborationExecutionEnvironmentConfig['devices']>[string]
    ) =>
      decorateProject(
        await deliveryApi.updateCloudProject(projectId, {
          version: project.version,
          execution_environment: {
            ...baseConfiguration,
            devices: {
              ...baseConfiguration.devices,
              [deviceKey]: state,
            },
          } as CollaborationExecutionEnvironmentConfig,
        })
      )
    try {
      const response = await deviceApi.executeCommand(deviceKey, {
        command_key: 'environment_prepare',
        args: [
          JSON.stringify({
            environmentId: `${projectId}-${fingerprint.slice(0, 12)}`,
            repositories: baseConfiguration.repositories,
            setupSteps: baseConfiguration.setup_steps.map(step => ({
              command: step.command,
              workingDirectory: step.working_directory,
            })),
            fingerprint,
          }),
        ],
        timeout_seconds: 1800,
        max_output_bytes: 65536,
      })
      const workspacePath = String(commandOutputRecord(response.stdout).workspacePath ?? '').trim()
      if (!response.success || !workspacePath) {
        return persistDeviceState({
          status: 'error',
          workspace_path: '',
          prepared_at: null,
          error:
            response.error ||
            response.stderr ||
            (locale === 'zh-CN'
              ? '执行环境初始化失败'
              : 'Execution environment initialization failed'),
        })
      }
      return persistDeviceState({
        status: 'ready',
        workspace_path: workspacePath,
        prepared_at: new Date().toISOString(),
        error: '',
      })
    } catch (error) {
      return persistDeviceState({
        status: 'error',
        workspace_path: '',
        prepared_at: null,
        error:
          error instanceof Error
            ? error.message
            : locale === 'zh-CN'
              ? '执行环境初始化失败'
              : 'Execution environment initialization failed',
      })
    }
  }
  const workspace = async (): Promise<CollaborationWorkspace> => {
    const [items, environments, agents, backingProject] = await Promise.all([
      loadWorkspaceCatalog('projects', projects),
      loadWorkspaceCatalog('execution-environments', executionEnvironments),
      loadWorkspaceCatalog('agents-summary', localAgentResources),
      loadWorkspaceCatalog('workspace-settings', () =>
        delivery.projects.get(DEFAULT_WORK_ITEM_PROJECT_ID)
      ),
    ])
    const now = new Date().toISOString()
    return {
      id: LOCAL_WORKSPACE_ID,
      location: 'local',
      name: locale === 'zh-CN' ? '个人分组' : 'Personal group',
      namespace: 'default',
      description:
        locale === 'zh-CN'
          ? '你的个人项目、Issue 与执行资源。'
          : 'Your personal projects, issues, and execution resources.',
      access_role: 'Owner',
      member_count: 1,
      agent_count: agents.length,
      execution_environment_count: environments.length,
      project_count: items.length,
      created_by_user_id: userId,
      version: backingProject.version,
      execution_environment: backingProject.execution_environment,
      created_at: now,
      updated_at: now,
    }
  }
  const unavailable = async (): Promise<never> => {
    throw new Error(
      locale === 'zh-CN' ? '当前分组不支持此操作' : 'This operation is not available in this group'
    )
  }
  const currentMember = async (): Promise<CollaborationMember[]> => [
    {
      id: userId,
      user_id: userId,
      user_name: userName,
      email: userEmail,
      role: 'Owner',
    },
  ]
  const isProjectBinding = (agent: LocalProjectChatAgent) =>
    Boolean(agent.sourceProjectId && agent.sourceProjectId !== agent.projectId)
  const toProjectAgent = (agent: LocalProjectChatAgent) => ({
    ...agent,
    agent_id: agent.name,
    deletable: isProjectBinding(agent) || !isDefaultLocalAgent(agent),
    can_edit: !isProjectBinding(agent),
    name: agent.displayName || agent.name,
  })
  const listProjectAgents = async (
    projectId: string,
    options?: { forceRefresh?: boolean; includeArchived?: boolean }
  ) => (await projectAgentApi?.list(projectId, options))?.map(toProjectAgent) ?? []
  const projectChatClient = detailServices?.projectChatClient
  const localAgentResources = async (
    _workspaceId?: string,
    options?: { forceRefresh?: boolean; market?: boolean }
  ) => {
    const listedAgents = projectAgentApi
      ? await loadWorkspaceCatalog('agents', () =>
          options?.forceRefresh
            ? projectAgentApi.list(DEFAULT_WORK_ITEM_PROJECT_ID, { forceRefresh: true })
            : projectAgentApi.list(DEFAULT_WORK_ITEM_PROJECT_ID)
        ).catch(error => {
          // The market distinguishes an unavailable source from an empty directory.
          if (options?.market) throw error
          return []
        })
      : []
    const defaultAgent = projectAgentApi
      ? await loadWorkspaceCatalog('default-agent', () =>
          ensureDefaultLocalAgent(
            projectAgentApi,
            DEFAULT_WORK_ITEM_PROJECT_ID,
            locale,
            listedAgents
          )
        ).catch(() => null)
      : null
    const agents =
      defaultAgent && !listedAgents.some(agent => agent.id === defaultAgent.id)
        ? [...listedAgents, defaultAgent]
        : listedAgents
    const ownerName = locale === 'zh-CN' ? '个人分组' : 'Personal group'
    return agents.map(agent => ({
      id: agent.id,
      agent_id: agent.name,
      name: agent.displayName || agent.name,
      location: 'local' as const,
      version: agent.version,
      capability_description: agent.capabilityDescription,
      hasFixedDevice: agent.executionPolicy
        ? agent.executionPolicy.mode === 'fixed'
        : Boolean(agent.executionDeviceId?.trim()),
      hasFixedModel: agent.modelPolicy?.mode === 'fixed',
      system_prompt: agent.systemPrompt,
      systemPrompt: agent.systemPrompt,
      capabilityDescription: agent.capabilityDescription,
      category: agent.category,
      runtime: agent.runtime,
      owner_type: 'workspace' as const,
      owner_id: LOCAL_WORKSPACE_ID,
      owner_name: ownerName,
      deletable: !isDefaultLocalAgent(agent),
      can_edit: true,
      status: agent.status === 'active' ? ('available' as const) : ('unavailable' as const),
      execution_environment_ids: agent.executionDeviceId
        ? [`device:${agent.executionDeviceId}`]
        : [],
      project_binding_input: { team_ref: agent.teamRef ?? agent.id },
    }))
  }
  const projectCollaborationGroups = async (projectId: string): Promise<CollaborationGroup[]> => {
    const project = await delivery.projects.get(projectId)
    return project.collaboration_groups ?? []
  }
  const persistProjectCollaborationGroups = async (
    project: CollaborationProject,
    groups: CollaborationGroup[]
  ) => {
    await delivery.projects.update(project.id, {
      version: project.version,
      collaborationGroups: groups,
    })
  }
  const issueProjectId = async (issueId: string) =>
    String((await delivery.issues.get(issueId)).cloud_project_id)
  const projectAutomaticProcessingRules = async (
    projectId: string
  ): Promise<WorkspaceAutomationRule[]> => {
    const project = await delivery.projects.get(projectId)
    return project.automatic_processing_rules ?? []
  }
  const validateRunnerSelections = async (
    project: CollaborationProject,
    rules: WorkspaceAutomationRule[],
    previous?: WorkspaceAutomationRule
  ) => {
    if (!projectAgentApi) return
    const projectId = project.id
    const agents = new Map(
      (await projectAgentApi.list(projectId, { forceRefresh: true })).map(agent => [
        agent.id,
        agent,
      ])
    )
    const groups = new Map((project.collaboration_groups ?? []).map(group => [group.id, group]))
    const loadCatalog = createAssignmentCatalogLoader(() => projectAgentApi.listModels())
    let catalog: Awaited<ReturnType<typeof loadCatalog>> | undefined
    const environments = await projectAgentApi.listRunnerEnvironments(projectId)
    for (const rule of rules) {
      if (!rule.enabled || rule.targetKind === 'human') continue
      const group =
        rule.targetKind === 'collaboration_group' ? groups.get(rule.targetId) : undefined
      const ids = group ? groupAgentModels(group) : new Map([[rule.targetId, undefined]])
      const members = Array.from(ids, ([id, model]) => {
        const agent = agents.get(id)
        if (!agent) throw new Error(`Automation agent '${id}' is unavailable`)
        return model ? { ...agent, modelPolicy: { mode: 'fixed' as const, model } } : agent
      })
      for (const agent of members) {
        if (!agent.executionPolicy || !agent.modelPolicy) continue
        const selection = () => ({
          ...(agent.executionPolicy?.mode === 'user_select'
            ? { execution_policy: rule.runnerSelection?.execution_policy }
            : {}),
          ...(agent.modelPolicy?.mode === 'user_select'
            ? { model: rule.runnerSelection?.model }
            : {}),
        })
        const model = agent.modelPolicy.model ?? rule.runnerSelection?.model
        if (model?.source === 'cloud') catalog ??= await loadCatalog()
        const input = {
          environments,
          cloudModels: catalog?.byKey,
          executionPolicy: agent.executionPolicy,
          modelPolicy: agent.modelPolicy,
          runtime: agent.runtime,
          automatic: true,
        }
        try {
          resolveRunnerSelection({ ...input, selection: selection() })
        } catch (error) {
          if (!(error instanceof Error)) throw error
          const staleModel =
            error.message.startsWith('RUNNER_MODEL_UNAVAILABLE:') &&
            agent.modelPolicy.mode === 'user_select' &&
            previous?.id === rule.id &&
            previous.runnerSelection?.model &&
            rule.runnerSelection?.model &&
            runnerModelKey(previous.runnerSelection.model) ===
              runnerModelKey(rule.runnerSelection.model)
          if (
            !staleModel &&
            !/^(AUTOMATION_RUNNER_REQUIRED|RUNNER_MODEL_REQUIRED):/.test(error.message)
          )
            throw error
          const cloudModels =
            agent.modelPolicy.mode === 'user_select' && !catalog
              ? async () => {
                  catalog ??= await loadCatalog()
                  return catalog.models
                }
              : (catalog?.models ?? [])
          rule.runnerSelection = {
            ...rule.runnerSelection,
            ...(await requestRunnerSelection({
              environments,
              cloud_models: cloudModels,
              cloud_only: agent.executionPolicy.mode === 'project_pool',
              runtime: agent.runtime,
              execution_policy: agent.executionPolicy,
              model_policy: agent.modelPolicy,
              automatic: true,
            })),
          }
          resolveRunnerSelection({ ...input, cloudModels: catalog?.byKey, selection: selection() })
        }
      }
      // Recheck the entire group after the last choice: one deferred selection
      // must satisfy every member that delegates that choice to the operator.
      for (const agent of members) {
        if (!agent.executionPolicy || !agent.modelPolicy) continue
        resolveRunnerSelection({
          environments,
          cloudModels: catalog?.byKey,
          executionPolicy: agent.executionPolicy,
          modelPolicy: agent.modelPolicy,
          runtime: agent.runtime,
          automatic: true,
          selection: {
            ...(agent.executionPolicy.mode === 'user_select'
              ? { execution_policy: rule.runnerSelection?.execution_policy }
              : {}),
            ...(agent.modelPolicy.mode === 'user_select'
              ? { model: rule.runnerSelection?.model }
              : {}),
          },
        })
      }
    }
  }
  const persistProjectAutomaticProcessingRules = async (
    project: CollaborationProject,
    rules: WorkspaceAutomationRule[],
    previous?: WorkspaceAutomationRule
  ) => {
    const projectId = project.id
    await validateRunnerSelections(project, rules, previous)
    const updated = await delivery.projects.update(projectId, {
      version: project.version,
      automaticProcessingRules: rules,
    })
    return updated.version
  }
  const automationTargetName = async (
    projectId: string,
    targetKind: WorkspaceAutomationRule['targetKind'],
    targetId: string
  ) => {
    if (targetKind === 'human') {
      return (
        (await currentMember()).find(member => String(member.user_id) === targetId)?.user_name ??
        targetId
      )
    }
    if (targetKind === 'agent') {
      return (
        (await listProjectAgents(projectId)).find(agent => agent.id === targetId)?.name ?? targetId
      )
    }
    return (
      (await projectCollaborationGroups(projectId)).find(group => group.id === targetId)?.name ??
      targetId
    )
  }
  const localAutomations: NonNullable<SharedWorkspaceApi['automations']> = {
    list: projectAutomaticProcessingRules,
    async create(projectId, input) {
      const now = new Date().toISOString()
      const rule: WorkspaceAutomationRule = {
        ...input,
        id: crypto.randomUUID(),
        projectId,
        name: String(input.name ?? ''),
        enabled: input.enabled !== false,
        targetName: await automationTargetName(projectId, input.targetKind, input.targetId),
        nextRunAt: null,
        lastRunAt: null,
        lastRunStatus: null,
        version: 1,
        createdAt: now,
        updatedAt: now,
      }
      const project = await delivery.projects.get(projectId)
      const rules = project.automatic_processing_rules ?? []
      await persistProjectAutomaticProcessingRules(project, [...rules, rule])
      return rule
    },
    migrateWorkflow: unavailable,
    async update(projectId, automationId, input) {
      const project = await delivery.projects.get(projectId)
      const rules = project.automatic_processing_rules ?? []
      const current = rules.find(rule => rule.id === automationId)
      if (!current) {
        throw new Error(
          locale === 'zh-CN' ? '未找到自动处理规则' : 'Automatic processing rule was not found'
        )
      }
      if (current.version !== input.version) {
        throw new Error(
          locale === 'zh-CN'
            ? '自动处理规则已被更新，请刷新后重试'
            : 'The automatic processing rule changed. Refresh and try again.'
        )
      }
      const updated: WorkspaceAutomationRule = {
        ...current,
        ...input,
        id: current.id,
        projectId,
        name: String(input.name ?? current.name),
        enabled: input.enabled === undefined ? current.enabled : input.enabled !== false,
        version: current.version + 1,
        updatedAt: new Date().toISOString(),
      }
      await persistProjectAutomaticProcessingRules(
        project,
        rules.map(rule => (rule.id === automationId ? updated : rule)),
        current
      )
      return updated
    },
    async remove(projectId, automationId) {
      const project = await delivery.projects.get(projectId)
      const rules = project.automatic_processing_rules ?? []
      const nextRules = rules.filter(rule => rule.id !== automationId)
      if (nextRules.length === rules.length) {
        throw new Error(
          locale === 'zh-CN' ? '未找到自动处理规则' : 'Automatic processing rule was not found'
        )
      }
      const projectVersion = await persistProjectAutomaticProcessingRules(project, nextRules)
      return { projectVersion, workflowAutomationId: null }
    },
    async runNow(projectId, automationId) {
      if (!detailServices?.localProjectAutomationApi) return unavailable()
      const runs = await detailServices.localProjectAutomationApi.run(projectId, automationId)
      if (!runs.length)
        throw new Error(locale === 'zh-CN' ? '没有可处理的 Issue' : 'No open Issues to process')
      return runs[0]
    },
    listRuns: (projectId, automationId) =>
      detailServices?.localProjectAutomationApi?.listRuns(projectId, automationId) ?? unavailable(),
    cancelRun: (projectId, runId) =>
      detailServices?.localProjectAutomationApi?.cancelRun(projectId, runId) ?? unavailable(),
    retryRun: (projectId, runId) =>
      detailServices?.localProjectAutomationApi?.retryRun(projectId, runId) ?? unavailable(),
  }

  return {
    ...(delivery as unknown as SharedWorkspaceApi),
    automationExecutionCatalog: {
      async load() {
        const [devices, models, runtimeProfiles] = await Promise.all([
          detailServices?.deviceApi.listDevices() ?? [],
          detailServices?.modelApi.listModels() ?? { data: [] },
          detailServices?.runtimeProfileApi?.list() ?? [],
        ])
        return mapAutomationExecutionCatalog({ items: devices }, models, runtimeProfiles)
      },
      loadPlugins: async () => [],
    },
    automations: localAutomations,
    ...(automation.incomingHooks
      ? {
          incomingHooks: {
            ...automation.incomingHooks,
            listEvents: unavailable,
          },
        }
      : {}),
    workspaces: {
      list: () => loadWorkspaceCatalog('navigation-workspaces', async () => [await workspace()]),
      get: workspace,
      create: unavailable,
      async update(_workspaceId, input) {
        const updated = await delivery.projects.update(DEFAULT_WORK_ITEM_PROJECT_ID, {
          version: input.version,
          executionEnvironment: input.executionEnvironment,
        })
        return {
          ...(await workspace()),
          version: updated.version,
          execution_environment: updated.execution_environment,
        }
      },
      archive: unavailable,
      listMembers: currentMember,
      addMember: unavailable,
      updateMember: unavailable,
      removeMember: unavailable,
      createTemplateAgent: async (_workspaceId, agent, routing) => {
        if (!projectAgentApi) return unavailable()
        return toProjectAgent(
          await projectAgentApi.create(DEFAULT_WORK_ITEM_PROJECT_ID, {
            ...routing,
            name: agent.name,
            runtime: agent.runtime,
            systemPrompt: agent.systemPrompt,
            capabilityDescription: agent.capabilityDescription,
            capabilityMode: 'follow_device',
            workspacePolicy: agent.workspacePolicy ?? 'project',
            executionMode: agent.executionMode,
            maxConcurrentExecutions: agent.maxConcurrentExecutions,
          })
        )
      },
      listAgents: localAgentResources,
      addAgent: unavailable,
      removeAgent: unavailable,
      listCollaborationGroups: () => projectCollaborationGroups(DEFAULT_WORK_ITEM_PROJECT_ID),
      createCollaborationGroup: (_workspaceId, input) =>
        createCollaborationGroup(DEFAULT_WORK_ITEM_PROJECT_ID, input),
      updateCollaborationGroup: (_workspaceId, groupId, input) =>
        updateCollaborationGroup(DEFAULT_WORK_ITEM_PROJECT_ID, groupId, input),
      removeCollaborationGroup: (_workspaceId, groupId) =>
        removeCollaborationGroup(DEFAULT_WORK_ITEM_PROJECT_ID, groupId),
      listExecutionEnvironments: executionEnvironments,
      addExecutionEnvironment: unavailable,
      removeExecutionEnvironment: unavailable,
      async initializeExecutionEnvironment(_workspaceId, input) {
        const project = await initializeProjectExecutionEnvironment(
          DEFAULT_WORK_ITEM_PROJECT_ID,
          input
        )
        const current = await workspace()
        return {
          ...current,
          version: project.version,
          execution_environment: project.execution_environment,
        }
      },
    },
    resources: {
      devices: { local: executionEnvironments },
      list: async options => ({
        agents: await localAgentResources(undefined, { market: options?.market }),
        execution_environments: options?.market ? [] : await executionEnvironments(),
      }),
      async removeAgent(agent) {
        if (!projectAgentApi || agent.version == null) {
          throw new Error(
            locale === 'zh-CN' ? '无法删除这个本地智能体' : 'This local agent cannot be deleted'
          )
        }
        if (
          agent.deletable === false ||
          isDefaultLocalAgentName(agent.agent_id) ||
          isDefaultLocalAgentName(agent.name)
        ) {
          throw new Error(
            locale === 'zh-CN'
              ? '默认本地智能体不能删除'
              : 'The default local Agent cannot be deleted'
          )
        }
        await projectAgentApi.archive(DEFAULT_WORK_ITEM_PROJECT_ID, agent.id, agent.version)
      },
    },
    comments: projectChatClient
      ? createProjectChatComments(projectChatClient, issueProjectId)
      : {
          list: async () => [],
          create: unavailable,
        },
    agents: projectAgentApi
      ? {
          remove: (projectId, agentId, version) =>
            projectAgentApi.remove(projectId, agentId, version),
          list: listProjectAgents,
          create: async (projectId, input) =>
            toProjectAgent(await projectAgentApi.create(projectId, toLocalAgentCreateInput(input))),
          update: async (projectId, agentId, input) => {
            if (input.status === 'archived') {
              const existing = (await projectAgentApi.list(projectId, { forceRefresh: true })).find(
                agent => agent.id === agentId
              )
              if (existing && !isProjectBinding(existing) && isDefaultLocalAgent(existing)) {
                throw new Error(
                  locale === 'zh-CN'
                    ? '默认本地智能体不能停用'
                    : 'The default local Agent cannot be archived'
                )
              }
            }
            return toProjectAgent(
              await projectAgentApi.update(
                projectId,
                agentId,
                input as Parameters<typeof projectAgentApi.update>[2]
              )
            )
          },
        }
      : {
          list: async () => [],
          create: unavailable,
          update: unavailable,
          remove: unavailable,
        },
    projects: {
      ...delivery.projects,
      location: 'local',
      list: () => loadWorkspaceCatalog('navigation-projects', projects),
      get: async (projectId, ...options) =>
        decorateProject(await delivery.projects.get(projectId, ...options)),
      create: async input => {
        const { includeDefaultAgent = false, ...projectInput } = input
        const project = decorateProject(await delivery.projects.create(projectInput))
        if (projectAgentApi && includeDefaultAgent) {
          await ensureDefaultLocalAgent(projectAgentApi, project.id, locale).catch(error => {
            console.warn(
              `[Wework] Failed to ensure the default local Agent for project ${project.id}`,
              error
            )
          })
        }
        return project
      },
      update: async (projectId, input) =>
        decorateProject(await delivery.projects.update(projectId, input)),
      listExecutionEnvironments: executionEnvironments,
      addExecutionEnvironment: unavailable,
      removeExecutionEnvironment: unavailable,
      initializeExecutionEnvironment: initializeProjectExecutionEnvironment,
      importMessages: unavailable,
      listCollaborationGroups: projectCollaborationGroups,
      ...(deliveryApi.adoptPersonalTeam && {
        adoptPersonalTeam: (
          projectId: string,
          input: import('@wegent/collaboration').PersonalTeamAdoptionInput
        ) => deliveryApi.adoptPersonalTeam!(input.sourceOwnerId ?? userId, projectId, input),
      }),
      createCollaborationGroup,
      updateCollaborationGroup,
      removeCollaborationGroup,
      async addCollaborationGroup(projectId, groupId) {
        const project = await delivery.projects.get(projectId)
        const groups = project.collaboration_groups ?? []
        const existing = groups.find(group => group.id === groupId)
        if (existing) return existing
        const source = (await projectCollaborationGroups(DEFAULT_WORK_ITEM_PROJECT_ID)).find(
          group => group.id === groupId
        )
        if (!source) throw new Error('Collaboration group was not found')
        await persistProjectCollaborationGroups(project, [...groups, source])
        return source
      },
    },
    issues: {
      ...delivery.issues,
      batchNotifications: deliveryApi.batchMyWorkChanges,
      ...(coordinationApi
        ? ({
            async get(issueId: string, ...options: [signal?: AbortSignal, projectId?: string]) {
              const issue = await delivery.issues.get(issueId, ...options)
              if (!issue.assignee_group_id) return issue
              const coordination = await coordinationApi.get(
                userId,
                String(issue.cloud_project_id),
                issueId
              )
              return { ...issue, coordination }
            },
            async submitRound(projectId, { items, ...context }) {
              await coordinationApi.write('submit', userId, projectId, {
                ...context,
                items: items.map(item => ({
                  assignment_id: item.assignmentId,
                  assignee_type: item.assigneeType,
                  assignee_id: item.assigneeId,
                  title: item.title,
                  instructions: item.instructions,
                  workflow_stage_id: item.workflowStageId,
                  model_id: item.modelId,
                })),
              })
            },
            async decideRound(projectId, input) {
              await coordinationApi.write('decide', userId, projectId, { ...input })
            },
          } satisfies Partial<SharedWorkspaceApi['issues']>)
        : {}),
      async getBoardSnapshot(projectId) {
        const [snapshot, agents] = await Promise.all([
          delivery.issues.getBoardSnapshot(projectId),
          listProjectAgents(projectId),
        ])
        return {
          ...snapshot,
          agents,
          members: await currentMember(),
        }
      },
    },
    members: {
      ...delivery.members,
      list: currentMember,
    },
  }

  async function createCollaborationGroup(
    projectId: string,
    input: Parameters<NonNullable<SharedWorkspaceApi['projects']['createCollaborationGroup']>>[1]
  ) {
    const now = new Date().toISOString()
    const project = await delivery.projects.get(projectId)
    const groups = project.collaboration_groups ?? []
    const group: CollaborationGroup = {
      id: `local-group-${crypto.randomUUID()}`,
      workspace_id: LOCAL_WORKSPACE_ID,
      owner_type: projectId === DEFAULT_WORK_ITEM_PROJECT_ID ? 'workspace' : 'project',
      owner_id: projectId === DEFAULT_WORK_ITEM_PROJECT_ID ? LOCAL_WORKSPACE_ID : projectId,
      name: input.name,
      description: input.description ?? '',
      instructions: input.instructions ?? '',
      leader: {
        ...input.leader,
        responsibility: input.leader.responsibility ?? '',
      },
      members: input.members.map(member => ({
        ...member,
        responsibility: member.responsibility ?? '',
      })),
      coordination_mode: 'manager',
      stages: (input.stages ?? []).map(stage => ({
        id: stage.id,
        name: stage.name,
        description: stage.description ?? '',
        assignee: stage.assignee
          ? {
              ...stage.assignee,
              responsibility: stage.assignee.responsibility ?? '',
            }
          : null,
      })),
      execution_requirements: {
        required_tags: input.executionRequirements?.requiredTags ?? [],
      },
      version: 1,
      created_by_user_id: userId,
      created_at: now,
      updated_at: now,
    }
    assertValidCollaborationGroup(group.leader, group.members, group.stages)
    await persistProjectCollaborationGroups(project, [...groups, group])
    return group
  }

  async function updateCollaborationGroup(
    projectId: string,
    groupId: string,
    input: Parameters<NonNullable<SharedWorkspaceApi['projects']['updateCollaborationGroup']>>[2]
  ) {
    const project = await delivery.projects.get(projectId)
    const groups = project.collaboration_groups ?? []
    const current = groups.find(group => group.id === groupId)
    if (!current) throw new Error('Collaboration group was not found')
    if (current.version !== input.version) {
      throw new Error('Collaboration group changed; reload and try again')
    }
    const updated: CollaborationGroup = {
      ...current,
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
      ...(input.leader === undefined
        ? {}
        : {
            leader: {
              ...input.leader,
              responsibility: input.leader.responsibility ?? '',
            },
          }),
      ...(input.members === undefined
        ? {}
        : {
            members: input.members.map(member => ({
              ...member,
              responsibility: member.responsibility ?? '',
            })),
          }),
      ...(input.stages === undefined
        ? {}
        : {
            stages: input.stages.map(stage => ({
              id: stage.id,
              name: stage.name,
              description: stage.description ?? '',
              assignee: stage.assignee
                ? {
                    ...stage.assignee,
                    responsibility: stage.assignee.responsibility ?? '',
                  }
                : null,
            })),
          }),
      ...(input.executionRequirements === undefined
        ? {}
        : {
            execution_requirements: {
              required_tags: input.executionRequirements.requiredTags,
            },
          }),
      version: current.version + 1,
      updated_at: new Date().toISOString(),
    }
    assertValidCollaborationGroup(updated.leader, updated.members, updated.stages)
    await persistProjectCollaborationGroups(
      project,
      groups.map(group => (group.id === groupId ? updated : group))
    )
    return updated
  }

  async function removeCollaborationGroup(projectId: string, groupId: string) {
    const project = await delivery.projects.get(projectId)
    const groups = project.collaboration_groups ?? []
    await persistProjectCollaborationGroups(
      project,
      groups.filter(group => group.id !== groupId)
    )
  }
}

function toLocalAgentCreateInput(
  input: Record<string, unknown>
): LocalProjectChatAgentCreateInput | { team_ref: string } {
  if (typeof input.team_ref === 'string') return { team_ref: input.team_ref }
  if (typeof input.name !== 'string' || !input.name.trim()) {
    throw new Error('Local Agent name is required')
  }
  if (!isKnownRuntimeProviderId(input.runtime)) {
    throw new Error('Local Agent runtime is invalid')
  }
  return {
    ...input,
    name: input.name,
    runtime: input.runtime,
  } as LocalProjectChatAgentCreateInput
}
