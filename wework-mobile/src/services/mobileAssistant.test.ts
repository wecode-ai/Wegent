import { describe, expect, it, vi } from 'vitest'
import type { DeviceInfo } from '@/types/runtime'
import type { PersonalAssistantAccount, PersonalStandInSettings } from '@/domain/mobileAssistant'
import type { RuntimeApi } from './runtimeApi'
import { loadAssistants, rebindMobileAssistant, saveMobileAssistant } from './mobileAssistant'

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

it('keeps the listed project of an inbox task outside the assistant identity chats', async () => {
  const deviceId = 'target-1'
  const task = {
    taskId: 'inbox-task',
    runtime: 'codex',
    workspacePath: '/checkout',
    runtimeHandle: { origin: { type: 'connection_work', userId: 7, deviceId } },
  }
  const api = {
    assistantAccount: async () => account,
    assistantSettings: async () => ({ userId: 7, executionDeviceId: deviceId, roles: [] }),
    assistantWork: async () => ({
      work: {
        projects: [
          {
            project: { key: 'known', name: 'Known', stateDeviceId: deviceId },
            deviceWorkspaces: [{ deviceId, workspacePath: '/source', tasks: [task] }],
          },
        ],
        chats: [],
        totalTasks: 1,
      },
      inbox: { items: [{ taskId: task.taskId, roleId: '@primary', title: 'Inbox', task }] },
    }),
  }
  const directory = await loadAssistants(api as unknown as RuntimeApi, 7, [
    { ...app, device_type: 'remote' },
  ])
  expect(directory.failures).toEqual([])
  expect(directory.conversations[0]?.item).toMatchObject({
    projectKey: 'known',
    projectStateDeviceId: deviceId,
    sourceWorkspacePath: '/source',
    address: { workspacePath: '/checkout' },
  })
})

describe('mobile assistant writes', () => {
  it('rebinds an offline assistant through its account definition without writing device settings', async () => {
    const assistant = {
      id: '@primary',
      ownerId: 7,
      deviceId: 'target-1',
      name: '原有助理',
      definitionPrompt: '原有指令',
    }
    const saved = {
      ...account,
      revision: 'revision-2',
      definitions: account.definitions.map(entry => ({
        ...entry,
        bot: {
          ...entry.bot,
          spec: { execution_policy: { environment_id: 'replacement' } },
        },
      })),
    }
    const api = {
      assistantAccount: vi.fn().mockResolvedValueOnce(account).mockResolvedValue(saved),
      saveAssistantDefinitions: vi.fn().mockRejectedValueOnce(new Error('Connection closed')),
      saveAssistantSettings: vi.fn(),
    }
    const edits = { name: assistant.name, prompt: assistant.definitionPrompt }
    await expect(
      rebindMobileAssistant(api as unknown as RuntimeApi, assistant, 'replacement', edits)
    ).resolves.toEqual({ ...assistant, deviceId: 'replacement' })
    await expect(
      rebindMobileAssistant(api as unknown as RuntimeApi, assistant, 'replacement', edits)
    ).resolves.toEqual({ ...assistant, deviceId: 'replacement' })
    expect(api.saveAssistantDefinitions).toHaveBeenCalledExactlyOnceWith(
      [{ roleId: '@primary', ...edits, executionDeviceId: 'replacement' }],
      'revision-1'
    )
    expect(api.saveAssistantSettings).not.toHaveBeenCalled()
  })

  it('clears a desktop learning model on the same device while preserving other assistant settings', async () => {
    const model = { runtime: 'codex' as const, provider: 'test', model_id: 'learning' }
    const primary = {
      enabled: false,
      prompt: '',
      selfLearningEnabled: true,
      selfLearningModel: { model },
      reviewModel: { model },
    }
    const current = {
      userId: 7,
      executionDeviceId: 'target-1',
      version: 9,
      primary,
      roles: [
        { ...primary, id: 'reviewer', name: 'Reviewer', version: 1, executionDeviceId: 'target-1' },
      ],
    }
    let written: PersonalStandInSettings | undefined
    const api = {
      assistantAccount: async () => account,
      assistantSettings: async () => current,
      saveAssistantSettings: async (value: PersonalStandInSettings) => {
        written = JSON.parse(JSON.stringify(value))
      },
      saveAssistantDefinitions: async () => account,
    }
    await saveMobileAssistant(
      api as unknown as RuntimeApi,
      7,
      { ...app, device_type: 'remote' },
      'target-1',
      {
        id: '@primary',
        creating: false,
        name: 'Assistant',
        prompt: '',
        settings: { selfLearningModel: undefined },
      }
    )
    expect(written?.primary).toEqual({
      enabled: false,
      prompt: '',
      selfLearningEnabled: true,
      reviewModel: { model },
    })
    expect(written?.roles).toEqual(current.roles)
  })

  it.each([
    { label: 'fresh primary', primary: undefined, creating: true, expected: 'full-access' },
    { label: 'legacy primary', primary: { enabled: true, prompt: '' }, creating: true },
    { label: 'implicit edit', primary: undefined, creating: false },
  ])('preserves permission semantics for the $label', async ({ primary, creating, expected }) => {
    let saved: PersonalStandInSettings | undefined
    const api = {
      assistantAccount: async () => null,
      assistantSettings: async () => ({
        userId: 7,
        executionDeviceId: 'target-1',
        version: 0,
        primary,
        roles: [],
      }),
      saveAssistantSettings: async (settings: PersonalStandInSettings) => {
        saved = settings
      },
      saveAssistantDefinitions: vi.fn(),
    }
    await expect(
      saveMobileAssistant(
        api as unknown as RuntimeApi,
        7,
        { ...app, device_type: 'remote' },
        'target-1',
        { id: 'draft', creating, name: 'Assistant', prompt: 'Review changes' }
      )
    ).resolves.toBe('@primary')
    expect(saved?.primary).toMatchObject({ enabled: true, prompt: 'Review changes' })
    expect(saved?.primary?.taskPermissions?.permissionMode).toBe(expected)
  })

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
        creating: true,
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
        creating: false,
        name: '审阅助理',
        prompt: '审阅文档',
        settings: { enabled: false },
      })
    ).rejects.toThrow('所属的执行设备')
    expect(api.saveAssistantSettings).not.toHaveBeenCalled()
    expect(api.saveAssistantDefinitions).toHaveBeenCalledTimes(1)
  })
})
