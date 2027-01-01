import { getRuntimeProviderByShell, listRuntimeProviders } from '@/providers'
import type { HttpClient } from './http'
import { fetchAllPages } from '@wegent/chat-core'
import { createModelApi } from '@wegent/chat-core/model-api'
import { createExternalAgentApi } from '@wegent/collaboration'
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
  botCapabilityPayload,
  createAgentResourceWriter,
  createIssueAgentRuns,
  type CreatedAgentResource,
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

/** The editable Agent resource behind a Team plus its leader Bot. */
export interface AgentResourceDetail {
  ownerUserId?: number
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
  user_id?: number
  description?: string | null
  collaboration_category?: string | null
  id: number
  name: string
  displayName?: string | null
  namespace?: string | null
  bots?: { bot: TeamDetailBot; role?: string | null; bot_prompt?: string | null }[] | null
}

export interface AgentResourceOwnerGroup {
  id: number
  name: string
  displayName: string
  role: string
}

interface GroupListResponse {
  total: number
  items: Array<{
    id: number
    name?: string | null
    display_name?: string | null
    my_role?: string | null
  }>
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

export type { IssueAgentOffer, IssueAgentOffers } from '@wegent/collaboration/platform'
import type { IssueAgentOffers } from '@wegent/collaboration/platform'

export type { AgentRun, AgentRunInput } from '@wegent/collaboration/platform'

export function createAgentResourceApi(
  client: HttpClient,
  readCatalog?: Parameters<typeof createAgentRoutingCatalog>[1],
  workerEndpoint?: string
) {
  const models = createModelApi(client)
  const cache = getClientRequestCache(client)
  return {
    ...createAgentRoutingCatalog(client, readCatalog),
    ...createExternalAgentApi(client, workerEndpoint),
    listModels(): Promise<UnifiedModel[]> {
      return models.listModels().then(response => response.data)
    },
    async listBindingSkills(namespace: string, signal?: AbortSignal): Promise<UnifiedSkill[]> {
      type Row = {
        metadata: { name: string; namespace: string; labels: { id: string; user_id: string } }
        spec: Pick<UnifiedSkill, 'description' | 'displayName' | 'visible'>
      }
      const skills: UnifiedSkill[] = []
      const limit = 100
      const query = new URLSearchParams({ binding_namespace: namespace, limit: String(limit) })
      if (namespace !== 'default') query.set('target_group_names', namespace)
      for (let skip = 0; ; skip += limit) {
        query.set('skip', String(skip))
        const { items } = await client.get<{ items: Row[] }>('/v1/kinds/skills?' + query, {
          signal,
          cache: 'no-store',
        })
        for (const { metadata, spec } of items) {
          if (spec.visible === false) continue
          const user_id = Number(metadata.labels.user_id)
          skills.push({
            name: metadata.name,
            namespace: metadata.namespace,
            id: Number(metadata.labels.id),
            user_id,
            is_active: true,
            is_public: user_id === 0,
            displayName: spec.displayName,
            description: spec.description,
            visible: spec.visible,
          })
        }
        if (items.length < limit) return skills
      }
    },
    listSkills(): Promise<UnifiedSkill[]> {
      const query = new URLSearchParams()
      query.set('scope', 'all')
      const endpoint = `/v1/kinds/skills/unified?${query.toString()}`
      return cache.get(endpoint, () => client.get(endpoint))
    },
    async listOwnerGroups(name?: string, signal?: AbortSignal): Promise<AgentResourceOwnerGroup[]> {
      const search = name ? '&q=' + encodeURIComponent(name) : ''
      const response = await fetchAllPages((page, limit) =>
        client.get<GroupListResponse>(
          `/groups/search?page=${page}&limit=${limit}&include_organization=true&include_member_counts=false${search}`,
          { cache: 'no-store', signal }
        )
      )
      return response.items.flatMap(group => {
        if (
          !group.name ||
          (name && name !== group.name) ||
          !['Owner', 'Maintainer', 'Developer'].includes(group.my_role ?? '')
        ) {
          return []
        }
        return [
          {
            id: group.id,
            name: group.name,
            displayName: group.display_name || group.name,
            role: group.my_role || '',
          },
        ]
      })
    },
    ...createAgentResourceWriter(client),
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
    ...createIssueAgentRuns(client),
    async getAgent(teamId: number): Promise<AgentResourceDetail> {
      const team = await client.get<TeamDetailResponse>(`/teams/${teamId}`)
      const { bot, bot_prompt } = leaderMember(team)
      const config = bot.agent_config ?? {}
      const shellName = bot.shell_name ?? ''
      return {
        ownerUserId: team.user_id,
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
      spec: UnifiedAgentSpec,
      rebindModel = false
    ): Promise<CreatedAgentResource> {
      await client.put(`/bots/${target.botId}`, botCapabilityPayload(spec, rebindModel))
      try {
        return await client.put<CreatedAgentResource>(`/teams/${target.teamId}`, {
          displayName: spec.displayName.trim(),
          description: spec.description?.trim(),
          collaboration_category: spec.category,
        })
      } finally {
        cache.invalidate('/v1/resources')
        cache.invalidate('/v1/workspaces/')
        cache.invalidate('/v1/cloud-projects/')
      }
    },
  }
}

export type { CreatedAgentResource } from '@wegent/collaboration'
