import { getClientRequestCache } from '@wegent/chat-core/request-cache'
import type { UnifiedAgentDefinition as UnifiedAgentSpec } from './types'
import type { AgentCapabilitySkill } from './AgentCapabilitiesSelector'

export interface AgentResourceSkill extends AgentCapabilitySkill {
  visible?: boolean
  is_public: boolean
}

export interface CreatedAgentResource {
  id: number
  name: string
  displayName?: string | null
  namespace?: string | null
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

export function botCapabilityPayload(spec: UnifiedAgentSpec, rebindModel = false): Record<string, unknown> {
  return {
    ...(rebindModel ? { rebind_model: true } : {}),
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

export function createAgentResourceWriter(client: {
  getCacheScope?(): unknown
  post<T>(path: string, body: unknown): Promise<T>
}) {
  const cache = getClientRequestCache(client)
  return {
    async createAgent(spec: UnifiedAgentSpec): Promise<CreatedAgentResource> {
      const bot = await client.post<{ id: number }>('/bots', {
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
  }
}
