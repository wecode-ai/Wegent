import { beforeEach, describe, expect, test, vi } from 'vitest'
import { requestLocalExecutor } from '@/desktop/localExecutor'
import {
  listStandaloneSkills,
  canRemoveSkill,
  isPluginSkill,
  type StandaloneSkill,
} from './capabilities'
vi.mock('@/desktop/localExecutor', () => ({
  ensureLocalExecutorStarted: vi.fn(),
  requestLocalExecutor: vi.fn(),
}))
vi.mock('@/features/plugins/pluginTrial', () => ({ notifyLocalPluginSkillsChanged: vi.fn() }))
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(requestLocalExecutor).mockReset()
})
describe('native capability management', () => {
  test('retains disabled and same-name skills by path', async () => {
    vi.mocked(requestLocalExecutor).mockResolvedValue({
      data: [
        {
          skills: [
            { name: 'report', path: '/a/SKILL.md', enabled: false },
            { name: 'report', path: '/b/SKILL.md', enabled: true },
          ],
          errors: [{ message: 'invalid frontmatter' }],
        },
      ],
    })
    const result = await listStandaloneSkills('/project')
    expect(result.skills).toHaveLength(2)
    expect(result.skills[0].enabled).toBe(false)
    expect(result.errors).toHaveLength(1)
    expect(requestLocalExecutor).toHaveBeenCalledWith('codex.app_server_request', {
      method: 'skills/list',
      params: { cwds: ['/project'], forceReload: false },
    })
  })
  test('plugin-owned and built-in skills cannot be independently removed', () => {
    const skill: StandaloneSkill = {
      name: 'report',
      description: '',
      scope: 'user',
      enabled: true,
      path: '/home/skills/report/SKILL.md',
    }
    expect(canRemoveSkill(skill, '/home')).toBe(true)
    expect(canRemoveSkill({ ...skill, pluginId: 'plugin' }, '/home')).toBe(false)
    expect(isPluginSkill({ ...skill, pluginId: 'plugin' })).toBe(true)
    expect(
      canRemoveSkill({ ...skill, path: '/home/skills/.system/report/SKILL.md' }, '/home')
    ).toBe(false)
  })
})
