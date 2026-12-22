// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { CreateBotRequest, KnowledgeBaseDefaultRef, SkillRefMeta } from '@/apis/bots'
import type { ModelTypeEnum } from '@/apis/models'
import type { UnifiedSkill } from '@/apis/skills'
import type { CreateTeamRequest } from '@/apis/team'
import type { TaskType, TeamInputPlaceholder, TeamKnowledgeRerankPolicy } from '@/types/api'
import { createPredefinedModelConfig } from '@/features/settings/services/bots'
import { buildSkillRefsFromSelection } from '@/features/settings/utils/skillRefResolver'
import { normalizeInputPlaceholder } from './InputPlaceholderEditor'

export interface SimpleBotFormValue {
  name: string
  shellName: string
  modelName: string
  modelId?: number | null
  modelType?: ModelTypeEnum
  modelNamespace?: string
  prompt: string
  inheritBaseCapabilities: boolean
  selectedSkills: string[]
  selectedSkillRefs: Record<string, SkillRefMeta>
  preloadSkills?: string[]
  availableSkills: UnifiedSkill[]
  defaultKnowledgeBaseRefs: KnowledgeBaseDefaultRef[]
  mcpServers?: Record<string, unknown>
}

export interface SimpleTeamFormValue {
  name: string
  displayName: string
  description: string
  bindMode: TaskType[]
  quickPhrases: string[]
  inputPlaceholder?: TeamInputPlaceholder
  icon?: string | null
  requiresWorkspace?: boolean | null
  namespace?: string
  knowledgeRerank?: TeamKnowledgeRerankPolicy | null
}

type ResourceScope = 'personal' | 'group' | 'all' | 'public'

export function getSimpleBotName(botName: string, teamName: string): string {
  const trimmedBotName = botName.trim()
  if (trimmedBotName) {
    return trimmedBotName
  }

  const trimmedTeamName = teamName.trim()
  return trimmedTeamName ? `${trimmedTeamName}-bot` : 'agent-bot'
}

export function buildSimpleBotRequest(
  form: SimpleBotFormValue,
  teamName: string,
  scope?: ResourceScope,
  groupName?: string
): CreateBotRequest {
  const agentConfig =
    createPredefinedModelConfig(form.modelName, form.modelType, form.modelNamespace, undefined) ??
    {}
  const preloadSkills = (form.preloadSkills || []).filter(skillName =>
    form.selectedSkills.includes(skillName)
  )
  const hasFixedCapabilities =
    form.inheritBaseCapabilities ||
    form.selectedSkills.length > 0 ||
    Object.keys(form.mcpServers || {}).length > 0

  return {
    name: getSimpleBotName(form.name, teamName),
    shell_name: form.shellName,
    agent_config: agentConfig,
    model_id: form.modelId ?? null,
    system_prompt: form.prompt.trim(),
    inherit_base_capabilities: form.inheritBaseCapabilities,
    capability_mode: hasFixedCapabilities ? 'manual' : 'follow_device',
    mcp_servers: form.mcpServers || {},
    default_knowledge_base_refs: form.defaultKnowledgeBaseRefs,
    skills: form.selectedSkills,
    skill_refs: buildSkillRefsFromSelection(
      form.selectedSkills,
      form.selectedSkillRefs,
      form.availableSkills,
      scope,
      groupName
    ),
    preload_skills: preloadSkills,
    preload_skill_refs: buildSkillRefsFromSelection(
      preloadSkills,
      form.selectedSkillRefs,
      form.availableSkills,
      scope,
      groupName
    ),
  }
}

export function buildSimpleTeamRequest(
  form: SimpleTeamFormValue,
  botId: number
): CreateTeamRequest {
  const trimmedDisplayName = form.displayName.trim()
  const trimmedDescription = form.description.trim()
  const quickPhrases = form.quickPhrases.map(phrase => phrase.trim()).filter(Boolean)

  return {
    name: form.name.trim(),
    displayName: trimmedDisplayName || undefined,
    description: trimmedDescription || undefined,
    workflow: {
      mode: 'solo',
      leader_bot_id: botId,
    },
    bind_mode: form.bindMode,
    bots: [
      {
        bot_id: botId,
        bot_prompt: '',
        role: 'leader',
      },
    ],
    quick_phrases: quickPhrases,
    inputPlaceholder: normalizeInputPlaceholder(form.inputPlaceholder || {}),
    namespace: form.namespace,
    icon: form.icon || undefined,
    requires_workspace: form.requiresWorkspace ?? undefined,
    ...(form.knowledgeRerank ? { knowledge_rerank: form.knowledgeRerank } : {}),
  }
}
