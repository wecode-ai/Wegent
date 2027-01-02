import type { RuntimeSkillInventory, StandaloneSkill } from '../../pluginContracts'
import { ensureLocalExecutorStarted, requestLocalExecutor } from '@/desktop/localExecutor'
import { codexAppServerRequest } from './localPluginApi'

export function createSkillInventory(
  request: <T>(method: string, params: Record<string, unknown>) => Promise<T>
): Pick<RuntimeSkillInventory, 'list' | 'setEnabled'> {
  return {
    async list(projectPath, forceReload = false) {
      const response = await request<{
        data: Array<{ skills: StandaloneSkill[]; errors: Array<{ message: string }> }>
      }>('skills/list', { cwds: projectPath ? [projectPath] : [], forceReload })
      const skills = new Map<string, StandaloneSkill>()
      for (const entry of response.data)
        for (const skill of entry.skills) skills.set(skill.path, skill)
      return {
        skills: [...skills.values()],
        errors: response.data.flatMap(entry => entry.errors ?? []),
      }
    },
    async setEnabled(path, enabled) {
      const result = await request<{ effectiveEnabled: boolean }>('skills/config/write', {
        path,
        enabled,
      })
      if (result.effectiveEnabled !== enabled) throw new Error('skill_setting_rejected')
    },
  }
}

export const skillInventory: RuntimeSkillInventory = {
  ...createSkillInventory(codexAppServerRequest),
  async readHome() {
    await ensureLocalExecutorStarted()
    const response = await requestLocalExecutor<{ weworkCodexHome: string }>(
      'executor.codex_home.status'
    )
    return response.weworkCodexHome
  },
}
