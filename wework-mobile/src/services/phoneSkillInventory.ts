import { decodeCodexSkillInventory } from '../../../packages/chat-core/src/codex-composer-catalog'
import type { LocalRuntime } from './localRuntime'

export type Skill = ReturnType<typeof decodeCodexSkillInventory>[number] & { enabled: boolean }

export async function listSkills(runtime: Pick<LocalRuntime, 'request'>, forceReload = false) {
  const response = await runtime.request<{ data: unknown }>('codex.app_server_request', {
    method: 'skills/list',
    params: { cwds: [], forceReload },
  })
  return decodeCodexSkillInventory(response.data)
}

export async function toggleSkill(
  runtime: Pick<LocalRuntime, 'request'>,
  skill: Skill,
  enabled: boolean
) {
  const result = await runtime.request<{ effectiveEnabled: boolean }>('codex.app_server_request', {
    method: 'skills/config/write',
    params: { path: skill.path, name: null, enabled },
  })
  if (result.effectiveEnabled !== enabled) throw new Error('技能状态未生效，请检查本机策略。')
}
