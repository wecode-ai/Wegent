import { describe, expect, it, vi } from 'vitest'
import type { DeviceInfo } from '@/types/runtime'
import type { PersonalAssistantAccount } from '@/domain/mobileAssistant'
import type { RuntimeApi } from './runtimeApi'
import { saveMobileAssistant } from './mobileAssistant'

const app: DeviceInfo = {
  id: 1,
  device_id: 'app-1',
  execution_target_id: 'target-1',
  device_type: 'app',
  bind_shell: 'claudecode',
  status: 'online',
  name: 'PC',
}

const account: PersonalAssistantAccount = {
  revision: 'revision-1',
  retiredRoleIds: ['retired-role'],
  definitions: [
    {
      roleId: '@primary',
      bot: {
        metadata: { displayName: '原有助理' },
        spec: { execution_policy: { environment_id: 'target-1' } },
      },
      ghost: { spec: { systemPrompt: '原有指令' } },
    },
  ],
}

describe('mobile assistant writes', () => {
  it('uses the existing account revision when an App device cannot accept runtime settings writes', async () => {
    const api = {
      assistantAccount: vi.fn(async () => account),
      assistantSettings: vi.fn(),
      saveAssistantSettings: vi.fn(),
      saveAssistantDefinitions: vi.fn(),
    }
    await expect(
      saveMobileAssistant(api as unknown as RuntimeApi, 7, app, 'target-1', {
        id: 'reviewer',
        name: '审阅助理',
        prompt: '审阅文档',
      })
    ).resolves.toBe('reviewer')
    expect(api.saveAssistantSettings).not.toHaveBeenCalled()
    expect(api.saveAssistantDefinitions).toHaveBeenCalledWith(
      [
        { roleId: '@primary', name: '原有助理', prompt: '原有指令', executionDeviceId: 'target-1' },
        { roleId: 'reviewer', name: '审阅助理', prompt: '审阅文档', executionDeviceId: 'target-1' },
      ],
      'revision-1'
    )
    await expect(
      saveMobileAssistant(api as unknown as RuntimeApi, 7, app, 'target-1', {
        id: 'reviewer',
        name: '审阅助理',
        prompt: '审阅文档',
        settings: { enabled: false },
      })
    ).rejects.toThrow('所属的执行设备')
    expect(api.saveAssistantSettings).not.toHaveBeenCalled()
    expect(api.saveAssistantDefinitions).toHaveBeenCalledTimes(1)
  })
})
