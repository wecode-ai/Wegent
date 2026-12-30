import { beforeEach, describe, expect, test, vi } from 'vitest'
import { createRemoteProjectDevicePluginApi } from '@/providers/codex/plugins/projectDevicePlugins'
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
  test('binds skill changes to the selected executor and rejects plugin or expired rows', async () => {
    const skill = {
      name: 'report',
      path: '/remote/skills/report/SKILL.md',
      enabled: false,
      scope: 'user',
      description: 'daily report',
    }
    const plugin = { ...skill, path: '/remote/plugin/report/SKILL.md', pluginId: 'reports' }
    const writes: unknown[] = []
    const device = createRemoteProjectDevicePluginApi(
      'remote',
      async <T>(method: string, payload: Record<string, unknown>) => {
        if (method !== 'runtime.codex.app_server.request') throw Error('unknown request')
        if (payload.method === 'skills/list')
          return { data: [{ skills: [skill, plugin], errors: [] }] } as T
        if (payload.method !== 'skills/config/write') throw Error('unknown write')
        writes.push(payload.params)
        return { effectiveEnabled: true } as T
      }
    )
    const inventory = await device.readRemoteSkills!()
    expect(inventory.skills[0].enabled).toBe(false)
    await expect(inventory.setEnabled({ ...skill }, true)).rejects.toThrow()
    await expect(inventory.setEnabled(inventory.skills[1], true)).rejects.toThrow()
    await inventory.setEnabled(inventory.skills[0], true)
    device.invalidate!()
    await expect(inventory.setEnabled(inventory.skills[0], false)).rejects.toThrow()
    expect(writes).toEqual([{ path: skill.path, enabled: true }])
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
