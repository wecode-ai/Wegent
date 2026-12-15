import { getRuntimeProviderByShell, listRuntimeProviders } from '@/providers'
import type { HttpClient } from './http'
import { createModelApi } from '@wegent/chat-core/model-api'
import { getClientRequestCache } from '@wegent/chat-core/request-cache'
import { createAgentRoutingCatalog } from './agentRoutingCatalog'
import type { ModelType, UnifiedModel, UnifiedSkill } from '@/types/api'
import type {
  UnifiedAgentCapabilityMode,
  UnifiedAgentDefinition,
  UnifiedAgentPluginRef,
  UnifiedAgentRuntime,
  UnifiedAgentSkillRef,
} from './agentDefinition'
import {
  parseAgentCapabilityMode,
  type AgentExecutionPolicy,
  type AgentModelPolicy,
  type RunnerModelIdentity,
} from '@wegent/collaboration'

export type {
  UnifiedAgentCapabilityMode,
  UnifiedAgentDefinition,
  UnifiedAgentPluginRef,
  UnifiedAgentRuntime,
  UnifiedAgentSkillRef,
} from './agentDefinition'
export type UnifiedAgentSpec = UnifiedAgentDefinition

interface CreatedBot {
  id: number
}

export interface CreatedAgentResource {
  id: number
  name: string
  displayName?: string | null
  namespace?: string | null
}

/** The editable Agent resource behind a Team plus its leader Bot. */
export interface AgentResourceDetail {
  botCount?: number
  teamId: number
  botId: number
  name: string
  displayName: string
  description?: string
  category?: string
  namespace: string
  /** Null when the Bot uses a Shell this form cannot represent. */
  runtime: UnifiedAgentRuntime | null
  shellName: string
  model: {
    name: string
    type?: ModelType
    namespace?: string
  }
  systemPrompt: string
  supplementalInstructions?: string
  skills: UnifiedAgentSkillRef[]
  plugins: UnifiedAgentPluginRef[]
  mcpServers: Record<string, unknown>
  executionPolicy?: AgentExecutionPolicy
  modelPolicy?: AgentModelPolicy
  capabilityMode: UnifiedAgentCapabilityMode
}

interface BotSkillRef {
  skill_id: number
  namespace?: string | null
  is_public?: boolean | null
}

interface TeamDetailBot {
  id: number
  name: string
  namespace?: string | null
  shell_name?: string | null
  agent_config?: Record<string, unknown> | null
  system_prompt?: string | null
  mcp_servers?: Record<string, unknown> | null
  plugins?: UnifiedAgentPluginRef[] | null
  execution_policy?: AgentExecutionPolicy
  model_policy?: AgentModelPolicy
  capability_mode?: string | null
  skills?: string[] | null
  skill_refs?: Record<string, BotSkillRef> | null
}

interface TeamDetailResponse {
  description?: string | null
  collaboration_category?: string | null
  id: number
  name: string
  displayName?: string | null
  namespace?: string | null
  bots?: { bot: TeamDetailBot; role?: string | null; bot_prompt?: string | null }[] | null
}

export interface AgentResourceOwnerGroup {
  name: string
  displayName: string
  role: string
}

interface GroupListResponse {
  items?: Array<{
    name?: string | null
    display_name?: string | null
    my_role?: string | null
  }>
}

function agentConfig(spec: UnifiedAgentSpec): Record<string, unknown> {
  if (spec.modelPolicy?.mode === 'user_select') return {}
  return {
    bind_model: spec.model.name,
    ...(spec.model.type ? { bind_model_type: spec.model.type } : {}),
    ...(spec.model.namespace && spec.model.namespace !== 'default'
      ? { bind_model_namespace: spec.model.namespace }
      : {}),
  }
}

function botSkillRefs(spec: UnifiedAgentSpec): Record<string, unknown> {
  return Object.fromEntries(
    spec.skills
      .filter(skill => skill.skillId > 0)
      .map(skill => [
        skill.name,
        {
          skill_id: skill.skillId,
          namespace: skill.namespace,
          is_public: skill.isPublic,
        },
      ])
  )
}

function botCapabilityPayload(spec: UnifiedAgentSpec): Record<string, unknown> {
  return {
    shell_name: spec.runtime,
    capability_mode: spec.capabilityMode,
    execution_policy: spec.executionPolicy,
    model_policy: spec.modelPolicy,
    agent_config: agentConfig(spec),
    system_prompt: spec.systemPrompt.trim(),
    mcp_servers: spec.mcpServers,
    plugins: spec.plugins,
    skills: spec.skills.map(skill => skill.name),
    skill_refs: botSkillRefs(spec),
  }
}

function leaderMember(team: TeamDetailResponse) {
  const entries = team.bots ?? []
  const leader = entries.find(entry => entry.role === 'leader') ?? entries[0]
  if (!leader?.bot) {
    throw new Error(`Agent ${team.name} has no bot to edit`)
  }
  return leader
}

export const agentRuntimeByShell = Object.fromEntries(
  listRuntimeProviders().map(provider => [provider.shellType, provider.id])
) as Record<UnifiedAgentRuntime, RunnerModelIdentity['runtime']>

export const agentShellByRuntime = Object.fromEntries(
  listRuntimeProviders().map(provider => [provider.id, provider.shellType])
) as Record<RunnerModelIdentity['runtime'], UnifiedAgentRuntime>

function detailRuntime(shellName: string): UnifiedAgentRuntime | null {
  return getRuntimeProviderByShell(shellName)?.shellType ?? null
}

const MODEL_TYPES: ModelType[] = ['public', 'user', 'group', 'runtime']

function detailModelType(value: unknown): ModelType | undefined {
  return MODEL_TYPES.find(candidate => candidate === value)
}

function detailSkills(bot: TeamDetailBot): UnifiedAgentSkillRef[] {
  const refs = bot.skill_refs ?? {}
  return (bot.skills ?? []).map(name => {
    const ref = Object.hasOwn(refs, name) ? refs[name] : undefined
    return {
      skillId: ref?.skill_id ?? 0,
      name,
      namespace: ref?.namespace || 'default',
      isPublic: Boolean(ref?.is_public),
      ...(!ref && { legacyNameOnly: true as const }),
    }
  })
}

function detailCapabilityMode(bot: TeamDetailBot): UnifiedAgentCapabilityMode {
  if (bot.capability_mode === 'follow_device' || bot.capability_mode === 'manual') {
    return parseAgentCapabilityMode(bot.capability_mode)
  }
  const hasManualCapabilities =
    Boolean(bot.plugins?.length) ||
    Boolean(bot.skills?.length) ||
    Boolean(Object.keys(bot.mcp_servers ?? {}).length)
  return hasManualCapabilities ? 'manual' : 'follow_device'
}

export type ExternalAgentRegistration = { name: string } & (
  | { type: 'worker' }
  | {
      type: 'hook'
      hook: {
        url: string
        method: string
        contentType: string
        headers: Record<string, string>
        template: string
      }
    }
)

export interface ExternalAgentRegistrationResult {
  id: string
  workerToken?: string | null
  workerEndpoint?: string
}

export interface IssueAgentOffer {
  grant_id: string
  name: string
}

export interface IssueAgentOffers {
  offered_device?: IssueAgentOffer
  offered_model?: IssueAgentOffer
}

export interface AgentRun {
  run_id: string
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  output?: string
}

export interface AgentRunInput {
  message: string
  device_grant_id?: string
  model_grant_id?: string
  device_id?: string
  model?: NonNullable<RunnerModelIdentity['cloud_model']>
}

function agentRunsPath(issue: string, team: number) {
  return `/v1/personal-issues/${encodeURIComponent(issue)}/agents/${team}/runs`
}

export function createAgentResourceApi(
  client: HttpClient,
  readCatalog?: Parameters<typeof createAgentRoutingCatalog>[1],
  workerEndpoint?: string
) {
  const models = createModelApi(client)
  const cache = getClientRequestCache(client)
  return {
    ...createAgentRoutingCatalog(client, readCatalog),
    async createExternalAgent(projectId: string, input: ExternalAgentRegistration) {
      const projectPath = `/v1/cloud-projects/${encodeURIComponent(projectId)}`
      const result = await client.post<ExternalAgentRegistrationResult>(
        `${projectPath}/external-agents`,
        input
      )
      cache.invalidate(`${projectPath}/chat-agents`)
      cache.invalidate(`${projectPath}/board-snapshot`)
      return { ...result, workerEndpoint }
    },
    checkExternalAgentConnection(projectId: string, agentId: string) {
      return client.get<{ connected: boolean }>(
        `/v1/cloud-projects/${encodeURIComponent(projectId)}/external-agents/${encodeURIComponent(agentId)}/connection`,
        { cache: 'no-store' }
      )
    },
    listModels(): Promise<UnifiedModel[]> {
      return models.listModels().then(response => response.data)
    },
    listSkills(): Promise<UnifiedSkill[]> {
      const query = new URLSearchParams()
      query.set('scope', 'all')
      const endpoint = `/v1/kinds/skills/unified?${query.toString()}`
      return cache.get(endpoint, () => client.get(endpoint))
    },
    async listOwnerGroups(): Promise<AgentResourceOwnerGroup[]> {
      const response = await client.get<GroupListResponse>('/groups?page=1&limit=100')
      return (response.items ?? []).flatMap(group => {
        if (!group.name || !['Owner', 'Maintainer', 'Developer'].includes(group.my_role ?? '')) {
          return []
        }
        return [
          {
            name: group.name,
            displayName: group.display_name || group.name,
            role: group.my_role || '',
          },
        ]
      })
    },
    async createAgent(spec: UnifiedAgentSpec): Promise<CreatedAgentResource> {
      const bot = await client.post<CreatedBot>('/bots', {
        name: `${spec.name}-bot`,
        ...botCapabilityPayload(spec),
        preload_skills: [],
        preload_skill_refs: {},
        target_group_names: spec.namespace === 'default' ? [] : [spec.namespace],
        namespace: spec.namespace,
      })

      const saved = await client.post<CreatedAgentResource>('/teams', {
        name: spec.name,
        displayName: spec.displayName.trim() || undefined,
        description: spec.description?.trim() ?? '',
        collaboration_category: spec.category,
        workflow: {
          mode: 'solo',
          leader_bot_id: bot.id,
        },
        bind_mode: ['code', 'task'],
        bots: [
          {
            bot_id: bot.id,
            bot_prompt: '',
            role: 'leader',
          },
        ],
        namespace: spec.namespace,
        requires_workspace: true,
      })
      cache.invalidate('/v1/resources')
      cache.invalidate('/v1/workspaces/')
      return saved
    },
    async getTeamIdentity(teamId: number) {
      const { id, name, namespace, user_id } = await client.get<{
        id: number
        name: string
        namespace: string
        user_id: number
      }>(`/teams/${teamId}`)
      return { id, name, namespace, userId: user_id }
    },
    async getIssueAgentRouting(teamId: number) {
      const { execution_policy, model_policy, offered_device, offered_model } = await client.get<
        Pick<TeamDetailBot, 'execution_policy' | 'model_policy'> & IssueAgentOffers
      >(`/v1/collaboration-agents/${teamId}/routing`, { cache: 'no-store' })
      return {
        executionPolicy: execution_policy,
        modelPolicy: model_policy,
        offers: offered_device || offered_model ? { offered_device, offered_model } : undefined,
      }
    },
    startIssueAgentRun(issue: string, team: number, input: AgentRunInput) {
      return client.post<AgentRun>(agentRunsPath(issue, team), input)
    },
    latestIssueAgentRun(issue: string, team: number, signal: AbortSignal) {
      return client.get<AgentRun | null>(agentRunsPath(issue, team), { cache: 'no-store', signal })
    },
    getIssueAgentRun(issue: string, team: number, run: string, signal: AbortSignal) {
      return client.get<AgentRun>(agentRunsPath(issue, team) + '/' + encodeURIComponent(run), {
        cache: 'no-store',
        signal,
      })
    },
    async getAgent(teamId: number): Promise<AgentResourceDetail> {
      const team = await client.get<TeamDetailResponse>(`/teams/${teamId}`)
      const { bot, bot_prompt } = leaderMember(team)
      const config = bot.agent_config ?? {}
      const shellName = bot.shell_name ?? ''
      return {
        botCount: team.bots?.length ?? 0,
        teamId: team.id,
        botId: bot.id,
        name: team.name,
        displayName: team.displayName ?? '',
        description: team.description ?? '',
        category: team.collaboration_category ?? undefined,
        namespace: team.namespace || bot.namespace || 'default',
        runtime: detailRuntime(shellName),
        shellName,
        model: {
          name: typeof config.bind_model === 'string' ? config.bind_model : '',
          type: detailModelType(config.bind_model_type),
          namespace:
            typeof config.bind_model_namespace === 'string'
              ? config.bind_model_namespace
              : 'default',
        },
        systemPrompt: bot.system_prompt ?? '',
        supplementalInstructions: bot_prompt || undefined,
        skills: detailSkills(bot),
        plugins: bot.plugins ?? [],
        mcpServers: bot.mcp_servers ?? {},
        capabilityMode: detailCapabilityMode(bot),
        executionPolicy: bot.execution_policy,
        modelPolicy: bot.model_policy,
      }
    },
    /**
     * Updates the Agent resource in place. The technical name and namespace are
     * identity fields and stay untouched so existing bindings keep resolving.
     */
    async updateAgent(
      target: { teamId: number; botId: number },
      spec: UnifiedAgentSpec
    ): Promise<CreatedAgentResource> {
      await client.put(`/bots/${target.botId}`, botCapabilityPayload(spec))
      const saved = await client.put<CreatedAgentResource>(`/teams/${target.teamId}`, {
        displayName: spec.displayName.trim(),
        description: spec.description?.trim(),
        collaboration_category: spec.category,
      })
      cache.invalidate('/v1/resources')
      cache.invalidate('/v1/workspaces/')
      cache.invalidate('/v1/cloud-projects/')
      return saved
    },
  }
}
