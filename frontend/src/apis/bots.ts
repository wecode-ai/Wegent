// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { apiClient } from './client'
import { Bot, PaginationParams, SuccessMessage } from '../types/api'
import type { CheckRunningTasksResponse } from './common'
import type { UnifiedAgentPluginRef } from '@wegent/collaboration'

export interface SkillRefMeta {
  skill_id: number
  namespace: string
  is_public: boolean
}

export interface KnowledgeBaseDefaultRef {
  id: number
  name: string
}

// Bot Request/Response Types
export interface CreateBotRequest {
  name: string
  shell_name: string // Shell name (e.g., 'ClaudeCode', 'Agno', 'my-custom-shell')
  agent_config: Record<string, unknown>
  model_id?: number | null
  system_prompt: string
  mcp_servers: Record<string, unknown>
  plugins?: UnifiedAgentPluginRef[]
  capability_mode?: 'follow_device' | 'manual'
  inherit_base_capabilities?: boolean
  default_knowledge_base_refs?: KnowledgeBaseDefaultRef[]
  skills?: string[]
  skill_refs?: Record<string, SkillRefMeta>
  preload_skills?: string[] // Skills to preload into system prompt
  preload_skill_refs?: Record<string, SkillRefMeta>
  target_group_names?: string[] // Transient context for validating team-scoped Skills
  namespace?: string // Group namespace, defaults to 'default' for personal bots
  secondary_model_name?: string | null
  secondary_model_namespace?: string
  secondary_model_id?: number | null
}

export interface UpdateBotRequest {
  rebind_model?: boolean
  execution_policy?: import('@wegent/collaboration').AgentExecutionPolicy | null
  model_policy?: import('@wegent/collaboration').AgentModelPolicy | null
  name?: string
  shell_name?: string // Shell name (e.g., 'ClaudeCode', 'Agno', 'my-custom-shell')
  agent_config?: Record<string, unknown>
  model_id?: number | null
  system_prompt?: string
  mcp_servers?: Record<string, unknown>
  plugins?: UnifiedAgentPluginRef[]
  capability_mode?: 'follow_device' | 'manual'
  inherit_base_capabilities?: boolean
  default_knowledge_base_refs?: KnowledgeBaseDefaultRef[]
  skills?: string[]
  skill_refs?: Record<string, SkillRefMeta>
  preload_skills?: string[] // Skills to preload into system prompt
  preload_skill_refs?: Record<string, SkillRefMeta>
  target_group_names?: string[] // Transient context for validating team-scoped Skills
  is_active?: boolean
  namespace?: string // Group namespace
  team_id?: number // Team context for updating a Bot referenced by that Team
  secondary_model_name?: string | null
  secondary_model_namespace?: string
  secondary_model_id?: number | null
}
export interface BotListResponse {
  total: number
  items: Bot[]
}

// Bot Services
export const botApis = {
  async getBots(
    params?: PaginationParams,
    scope?: 'personal' | 'group' | 'all',
    groupName?: string
  ): Promise<BotListResponse> {
    const queryParams = new URLSearchParams()
    queryParams.append('page', String(params?.page || 1))
    queryParams.append('limit', String(params?.limit || 100))
    if (scope) {
      queryParams.append('scope', scope)
    }
    if (groupName) {
      queryParams.append('group_name', groupName)
    }
    return apiClient.get(`/bots?${queryParams.toString()}`)
  },
  async getBot(id: number): Promise<Bot> {
    return apiClient.get(`/bots/${id}`)
  },

  async createBot(data: CreateBotRequest): Promise<Bot> {
    return apiClient.post('/bots', data)
  },

  async updateBot(id: number, data: UpdateBotRequest): Promise<Bot> {
    return apiClient.put(`/bots/${id}`, data)
  },

  async deleteBot(id: number, force: boolean = false): Promise<SuccessMessage> {
    const queryParams = force ? '?force=true' : ''
    return apiClient.delete(`/bots/${id}${queryParams}`)
  },

  async checkRunningTasks(id: number): Promise<CheckRunningTasksResponse> {
    return apiClient.get(`/bots/${id}/running-tasks`)
  },
}
