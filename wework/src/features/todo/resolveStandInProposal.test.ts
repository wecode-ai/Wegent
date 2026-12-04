import type { PersonalAssistantAccount } from '@/api/personalAssistantAccount'
import { newStandInRole, type PersonalStandInSettings } from '@/api/personalStandIn'
import type { StandInExecutorApi, StandInProposal } from '@/api/standIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { DeviceInfo } from '@/types/api'
import { describe, expect, it, vi } from 'vitest'
import { personalAssistantDeviceSettings } from './personalAssistantDeviceSettings'
import { standInProfile } from './personalStandInSettings.testFixtures'
import { canResumeStandInProposal, resolveStandInProposal } from './resolveStandInProposal'

function makeAccount(roleDeviceId: string, primaryDeviceId = 'mac'): PersonalAssistantAccount {
  return {
    revision: 'rev-1',
    defaultTeamRef: { name: 'primary', namespace: 'personal-assistant' },
    retiredRoleIds: [],
    definitions: [
      {
        roleId: '@primary',
        team: {
          metadata: { name: 'primary', namespace: 'personal-assistant', displayName: '默认助理' },
          spec: { collaborationModel: 'solo' },
        },
        bot: {
          metadata: { name: 'primary', namespace: 'personal-assistant' },
          spec: { execution_policy: { mode: 'fixed', environment_id: primaryDeviceId } },
        },
        ghost: { spec: { systemPrompt: 'Primary duties' } },
      },
      {
        roleId: 'knowledge',
        team: {
          metadata: {
            name: 'knowledge',
            namespace: 'personal-assistant',
            displayName: '个人知识助理',
          },
          spec: { collaborationModel: 'solo' },
        },
        bot: {
          metadata: { name: 'knowledge', namespace: 'personal-assistant' },
          spec: { execution_policy: { mode: 'fixed', environment_id: roleDeviceId } },
        },
        ghost: { spec: { systemPrompt: '整理个人知识' } },
      },
    ],
  }
}

function createMultiDeviceHarness(initialAccount = makeAccount('mac')) {
  const role = {
    ...newStandInRole('mac', 'knowledge'),
    name: '个人知识助理',
    prompt: '整理个人知识',
    enabled: true,
    workspace: { projectKey: 'mac-notes', executionMode: 'current_workspace' as const },
    model: { runtime: 'codex' as const, provider: 'openai', model_id: 'gpt-5' },
  }
  const profiles = new Map<string, PersonalStandInSettings>([
    [
      'mac',
      {
        ...standInProfile('mac', [role]),
        version: 3,
        primary: { enabled: true, prompt: 'Primary duties', preferences: '' },
      },
    ],
    ['cloud-1', { ...standInProfile('cloud-1', []), version: 1 }],
    ['cloud-2', { ...standInProfile('cloud-2', []), version: 1 }],
  ])
  let account = initialAccount
  let pendingProposal: StandInProposal | null = null
  const updateDefinitions = vi.fn(
    async (
      _revision: string,
      definitions: Array<{
        roleId: string
        name: string
        prompt: string
        executionDeviceId?: string
      }>
    ) => {
      account = {
        ...account,
        revision: `rev-${Number(account.revision.split('-')[1]) + 1}`,
        definitions: definitions.map(item => ({
          roleId: item.roleId,
          team: {
            metadata: {
              name: item.roleId,
              namespace: 'personal-assistant',
              displayName: item.name,
            },
            spec: { collaborationModel: 'solo' },
          },
          bot: {
            metadata: { name: item.roleId, namespace: 'personal-assistant' },
            spec: { execution_policy: { mode: 'fixed', environment_id: item.executionDeviceId } },
          },
          ghost: { spec: { systemPrompt: item.prompt } },
        })),
      }
      return account
    }
  )
  const rawResolveProposal = vi.fn<StandInExecutorApi['resolveProposal']>(
    async (_userId, deviceId, proposalId, accept, _undoVersion, options) => {
      const current = profiles.get(deviceId)!
      if (pendingProposal?.id !== proposalId) throw new Error('Proposal not found')
      if (!accept || options?.skipSettingsSave) {
        pendingProposal = null
        return current
      }
      throw new Error(
        'Cross-device proposal changes must be applied through Wework device transfer'
      )
    }
  )
  const rawSave = vi.fn<StandInExecutorApi['personalSave']>(async (_userId, settings, deviceId) => {
    const next = { ...settings, version: (profiles.get(deviceId)?.version ?? 0) + 1 }
    profiles.set(deviceId, next)
    return next
  })
  const saveDelegationRoute = vi.fn<StandInExecutorApi['saveDelegationRoute']>(
    async (_userId, deviceId, _expectedVersion, roleId, route) => {
      const current = profiles.get(deviceId)!
      const routes = (current.delegationRoutes ?? []).filter(item => item.id !== roleId)
      if (route) routes.push(route)
      const next = { ...current, version: current.version + 1, delegationRoutes: routes }
      profiles.set(deviceId, next)
      return next
    }
  )
  const rawApi = {
    personalGet: vi.fn(async (_userId: number, deviceId: string) => {
      const found = profiles.get(deviceId)
      if (!found) throw new Error(`Unknown device ${deviceId}`)
      return structuredClone(found)
    }),
    personalSave: rawSave,
    saveDelegationRoute,
    deviceIdentity: vi.fn(async (deviceId: string) => ({
      deviceId,
      backendDeviceId: deviceId,
    })),
    connectionProviders: vi.fn(async () => ({ items: [] })),
    resolveProposal: rawResolveProposal,
  } as unknown as StandInExecutorApi

  const wrapped = personalAssistantDeviceSettings(
    {
      personalAssistantAccountApi: {
        get: async () => account,
        updateDefinitions,
      },
      standInApi: rawApi,
    } as unknown as WorkbenchServices,
    () => account,
    next => {
      account = next
    }
  ).standInApi!

  const devices: DeviceInfo[] = [
    {
      device_id: 'mac',
      name: 'Local Executor',
      device_type: 'local',
      status: 'online',
    } as DeviceInfo,
    {
      device_id: 'cloud-1',
      name: 'yunpeng7-executor-bcb6dd8ee1b7',
      device_type: 'cloud',
      status: 'online',
    } as DeviceInfo,
    {
      device_id: 'cloud-2',
      name: 'yunpeng7-executor-second',
      device_type: 'cloud',
      status: 'online',
    } as DeviceInfo,
    {
      device_id: 'cloud-offline',
      name: 'Offline Cloud',
      device_type: 'cloud',
      status: 'offline',
    } as DeviceInfo,
  ]

  return {
    api: wrapped,
    rawApi,
    profiles,
    devices,
    getAccount: () => account,
    setPendingProposal: (proposal: StandInProposal) => {
      pendingProposal = proposal
    },
    getPendingProposal: () => pendingProposal,
    rawResolveProposal,
    rawSave,
    saveDelegationRoute,
    updateDefinitions,
  }
}

describe('resolveStandInProposal cross-device transfers', () => {
  it('migrates an existing role to the target device, updates the cloud definition, and settles the proposal', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-move-role',
      roleId: 'knowledge',
      summary: '个人知识助理切换到云设备',
      status: 'pending',
      settings: {
        ...source,
        roles: source.roles.map(row =>
          row.id === 'knowledge' ? { ...row, executionDeviceId: 'cloud-1' } : row
        ),
      },
    }
    harness.setPendingProposal(proposal)

    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal,
      accept: true,
      devices: harness.devices,
    })

    expect(outcome.movedRoles).toHaveLength(1)
    expect(outcome.movedRoles[0]).toMatchObject({
      id: 'knowledge',
      targetDeviceId: 'cloud-1',
    })
    const cloudRole = harness.profiles.get('cloud-1')!.roles.find(row => row.id === 'knowledge')
    expect(cloudRole).toMatchObject({
      id: 'knowledge',
      name: '个人知识助理',
      enabled: true,
      executionDeviceId: 'cloud-1',
    })
    expect(cloudRole?.workspace).toBeUndefined()
    expect(cloudRole?.model).toBeUndefined()
    expect(harness.profiles.get('mac')!.roles[0].executionDeviceId).toBe('cloud-1')
    expect(
      harness.getAccount().definitions.find(entry => entry.roleId === 'knowledge')?.bot.spec
        ?.execution_policy?.environment_id
    ).toBe('cloud-1')
    expect(harness.rawResolveProposal).toHaveBeenCalledWith(
      7,
      'mac',
      'prop-move-role',
      true,
      undefined,
      { skipSettingsSave: true }
    )
    expect(harness.getPendingProposal()).toBeNull()
  })

  it('refuses an offline target device without writing to source or settling the proposal', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-offline',
      roleId: 'knowledge',
      summary: '切换到离线云设备',
      status: 'pending',
      settings: {
        ...source,
        roles: source.roles.map(row =>
          row.id === 'knowledge' ? { ...row, executionDeviceId: 'cloud-offline' } : row
        ),
      },
    }
    harness.setPendingProposal(proposal)

    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal,
        accept: true,
        devices: harness.devices,
      })
    ).rejects.toMatchObject({ code: 'device_offline' })

    expect(harness.rawSave).not.toHaveBeenCalled()
    expect(harness.rawResolveProposal).not.toHaveBeenCalled()
    expect(harness.getPendingProposal()?.id).toBe('prop-offline')
    expect(harness.profiles.get('mac')!.roles[0].executionDeviceId).toBe('mac')
  })

  it('creates a brand-new role on a remote device and records a delegation route on the source', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const newCloudRole = {
      ...newStandInRole('cloud-1', 'cloud-ops'),
      name: '云端运维助理',
      prompt: '监控云端服务',
      enabled: true,
    }
    const proposal: StandInProposal = {
      id: 'prop-create-remote',
      roleId: null,
      summary: '新增云端运维助理',
      status: 'pending',
      settings: {
        ...source,
        roles: [...source.roles, newCloudRole],
      },
    }
    harness.setPendingProposal(proposal)

    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal,
      accept: true,
      devices: harness.devices,
    })

    expect(outcome.movedRoles).toHaveLength(1)
    expect(harness.saveDelegationRoute).toHaveBeenCalledWith(
      7,
      'mac',
      source.version,
      'cloud-ops',
      expect.objectContaining({ id: 'cloud-ops', executionDeviceId: 'cloud-1' })
    )
    expect(
      harness.profiles.get('cloud-1')!.roles.find(row => row.id === 'cloud-ops')
    ).toMatchObject({
      id: 'cloud-ops',
      enabled: true,
      executionDeviceId: 'cloud-1',
    })
    expect(
      harness.getAccount().definitions.find(entry => entry.roleId === 'cloud-ops')?.bot.spec
        ?.execution_policy?.environment_id
    ).toBe('cloud-1')
    expect(harness.rawResolveProposal).toHaveBeenCalledWith(
      7,
      'mac',
      'prop-create-remote',
      true,
      undefined,
      { skipSettingsSave: true }
    )
  })

  it('switches the primary assistant execution device after preflight and settling', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const onBindPrimaryDevice = vi.fn(async () => {})
    const proposal: StandInProposal = {
      id: 'prop-primary-device',
      roleId: null,
      targetPrimaryDeviceId: 'cloud-1',
      summary: '默认助理切换到云设备',
      status: 'pending',
      settings: source,
    }
    harness.setPendingProposal(proposal)

    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal,
      accept: true,
      devices: harness.devices,
      onBindPrimaryDevice,
    })

    expect(outcome.targetPrimaryDeviceId).toBe('cloud-1')
    expect(onBindPrimaryDevice).toHaveBeenCalledExactlyOnceWith('cloud-1')
    expect(harness.rawResolveProposal).toHaveBeenCalledWith(
      7,
      'mac',
      'prop-primary-device',
      true,
      undefined,
      { skipSettingsSave: true }
    )
  })

  it('applies remaining same-device primary edits alongside a cross-device role move', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-move-and-primary',
      roleId: null,
      summary: '迁移知识助理并更新主助理职责',
      status: 'pending',
      settings: {
        ...source,
        primary: { enabled: true, prompt: 'Updated primary duties', preferences: '' },
        roles: source.roles.map(row =>
          row.id === 'knowledge' ? { ...row, executionDeviceId: 'cloud-1' } : row
        ),
      },
    }
    harness.setPendingProposal(proposal)

    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal,
      accept: true,
      devices: harness.devices,
    })

    expect(outcome.movedRoles).toHaveLength(1)
    expect(
      harness.profiles.get('cloud-1')!.roles.find(row => row.id === 'knowledge')
    ).toMatchObject({ executionDeviceId: 'cloud-1', enabled: true })
    expect(harness.profiles.get('mac')!.primary?.prompt).toBe('Updated primary duties')
    expect(
      harness.getAccount().definitions.find(entry => entry.roleId === '@primary')?.ghost.spec
        .systemPrompt
    ).toBe('Updated primary duties')
    expect(
      harness.getAccount().definitions.find(entry => entry.roleId === 'knowledge')?.bot.spec
        ?.execution_policy?.environment_id
    ).toBe('cloud-1')
    expect(harness.rawResolveProposal).toHaveBeenCalledWith(
      7,
      'mac',
      'prop-move-and-primary',
      true,
      undefined,
      { skipSettingsSave: true }
    )
  })

  it('keeps the proposal pending when switching the primary execution device fails', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const onBindPrimaryDevice = vi.fn(async () => {
      throw Object.assign(new Error('Cloud primary bind failed'), { code: 'version_conflict' })
    })
    const proposal: StandInProposal = {
      id: 'prop-primary-fail',
      roleId: null,
      targetPrimaryDeviceId: 'cloud-1',
      summary: '默认助理切换到云设备',
      status: 'pending',
      settings: source,
    }
    harness.setPendingProposal(proposal)

    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal,
        accept: true,
        devices: harness.devices,
        onBindPrimaryDevice,
      })
    ).rejects.toMatchObject({ code: 'version_conflict' })

    expect(harness.rawResolveProposal).not.toHaveBeenCalled()
    expect(harness.getPendingProposal()?.id).toBe('prop-primary-fail')
  })

  it('preflights all target devices before mutating any role in a multi-role proposal', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const secondRole = {
      ...newStandInRole('mac', 'second'),
      name: 'Second',
      prompt: 'Second duties',
      enabled: true,
      connections: [
        {
          providerId: '@wegent/dsh-connection-dingtalk/dingtalk',
          id: 'group-1',
          profile: 'acct',
          name: 'Group 1',
          kind: 'group',
          policy: { automatic: true, askBeforeAct: true, immediate: true },
        },
      ],
    }
    harness.profiles.set('mac', { ...source, roles: [...source.roles, secondRole] })
    const latestSource = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-multi-preflight',
      roleId: null,
      summary: '同时迁移两个助理',
      status: 'pending',
      settings: {
        ...latestSource,
        roles: latestSource.roles.map(row => ({ ...row, executionDeviceId: 'cloud-1' })),
      },
    }
    harness.setPendingProposal(proposal)

    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal,
        accept: true,
        devices: harness.devices,
      })
    ).rejects.toMatchObject({ code: 'stand_in_target_connection_unavailable' })

    expect(harness.rawSave).not.toHaveBeenCalled()
    expect(harness.rawResolveProposal).not.toHaveBeenCalled()
    expect(harness.getPendingProposal()?.id).toBe('prop-multi-preflight')
  })

  it('preserves proposal-modified connections, collaboration, and calendar when moving a remote role', async () => {
    const harness = createMultiDeviceHarness(makeAccount('cloud-1'))
    const dingtalkConnection = {
      providerId: '@wegent/dsh-connection-dingtalk/dingtalk',
      id: 'group-new',
      profile: 'work-acct',
      name: 'Ops Group',
      kind: 'group',
      policy: { automatic: true, askBeforeAct: false, immediate: true },
    }
    const oldConnection = {
      providerId: '@wegent/dsh-connection-dingtalk/dingtalk',
      id: 'group-old',
      profile: 'work-acct',
      name: 'Old Group',
      kind: 'group',
      policy: { automatic: false, askBeforeAct: true, immediate: false },
    }
    const stubRole = {
      ...newStandInRole('cloud-1', 'knowledge'),
      name: '个人知识助理',
      prompt: '整理个人知识',
      enabled: true,
      connections: [],
    }
    const remoteRole = {
      ...newStandInRole('cloud-1', 'knowledge'),
      name: '个人知识助理',
      prompt: '整理个人知识',
      enabled: true,
      selfLearningEnabled: true,
      migrationSource: 'orig-source',
      routineIssueDelegationRoles: ['review'],
      model: { runtime: 'codex' as const, provider: 'openai', model_id: 'gpt-5' },
      workspace: { projectKey: 'cloud-1-notes', executionMode: 'current_workspace' as const },
      connections: [oldConnection],
      collaboration: {
        enabled: false,
        allProjects: false,
        projects: [],
        excludedProjects: [],
        tags: ['old-tag'],
      },
    }
    harness.profiles.set('mac', {
      ...harness.profiles.get('mac')!,
      roles: [stubRole],
    })
    harness.profiles.set('cloud-1', {
      ...harness.profiles.get('cloud-1')!,
      version: 2,
      roles: [remoteRole],
    })
    vi.mocked(harness.rawApi.connectionProviders).mockResolvedValue({
      items: [
        {
          id: '@wegent/dsh-connection-dingtalk/dingtalk',
          name: 'DingTalk',
          availability: { ready: true, status: 'ready' },
        },
      ],
    } as never)

    const source = harness.profiles.get('mac')!
    const nextCollaboration = {
      enabled: true,
      allProjects: true,
      projects: [{ id: 'proj-1', store: 'cloud' as const }],
      excludedProjects: [],
      tags: ['urgent'],
    }
    const nextCalendar = {
      policy: { automatic: true, askBeforeAct: true, immediate: false },
    }
    const proposal: StandInProposal = {
      id: 'prop-remote-edit-and-move',
      roleId: null,
      summary: '将远端助理迁到 cloud-2 并更新连接与协作配置',
      status: 'pending',
      settings: {
        ...source,
        roles: [
          {
            ...stubRole,
            executionDeviceId: 'cloud-2',
            prompt: '整理个人知识并关注紧急单',
            connections: [dingtalkConnection],
            collaboration: nextCollaboration,
            calendar: nextCalendar,
          },
        ],
      },
    }
    harness.setPendingProposal(proposal)

    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal,
      accept: true,
      devices: harness.devices,
    })

    expect(outcome.movedRoles).toHaveLength(1)
    const moved = harness.profiles.get('cloud-2')!.roles.find(row => row.id === 'knowledge')
    expect(moved).toMatchObject({
      id: 'knowledge',
      executionDeviceId: 'cloud-2',
      name: '个人知识助理',
      prompt: '整理个人知识并关注紧急单',
      enabled: true,
      selfLearningEnabled: true,
      migrationSource: 'orig-source',
      collaboration: nextCollaboration,
      calendar: nextCalendar,
    })
    expect(moved?.connections).toEqual([expect.objectContaining({ id: 'group-new' })])
    expect(moved?.model).toBeUndefined()
    expect(moved?.workspace).toBeUndefined()
    expect(moved?.routineIssueDelegationRoles).toBeUndefined()
  })

  it('rejects a concurrent local edit made during preflight without overwriting it', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-preflight-race',
      roleId: 'knowledge',
      summary: '迁移知识助理到云端',
      status: 'pending',
      settings: {
        ...source,
        roles: source.roles.map(row =>
          row.id === 'knowledge' ? { ...row, executionDeviceId: 'cloud-1' } : row
        ),
      },
    }
    harness.setPendingProposal(proposal)

    const originalGet = vi.mocked(harness.rawApi.personalGet).getMockImplementation()!
    let raced = false
    vi.mocked(harness.rawApi.personalGet).mockImplementation(async (userId, deviceId, options) => {
      const result = await originalGet(userId, deviceId, options)
      if (!raced && deviceId === 'cloud-1' && options?.deviceSettingsOnly) {
        raced = true
        const liveMac = harness.profiles.get('mac')!
        harness.profiles.set('mac', {
          ...liveMac,
          version: liveMac.version + 1,
          roles: liveMac.roles.map(row =>
            row.id === 'knowledge' ? { ...row, prompt: '并发编辑后的最新提示词' } : row
          ),
        })
      }
      return result
    })

    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal,
        accept: true,
        devices: harness.devices,
      })
    ).rejects.toMatchObject({ code: 'version_conflict' })

    expect(harness.rawSave).not.toHaveBeenCalled()
    expect(harness.rawResolveProposal).not.toHaveBeenCalled()
    expect(harness.getPendingProposal()?.id).toBe('prop-preflight-race')
    expect(harness.profiles.get('mac')!.roles[0].prompt).toBe('并发编辑后的最新提示词')
    expect(harness.profiles.get('cloud-1')!.roles).toHaveLength(0)
  })

  it('resumes a multi-role transfer after partial failure and still rejects external edits', async () => {
    const harness = createMultiDeviceHarness()
    const baseSource = harness.profiles.get('mac')!
    const secondRole = {
      ...newStandInRole('mac', 'second'),
      name: '第二助理',
      prompt: '处理第二类任务',
      enabled: true,
    }
    harness.profiles.set('mac', {
      ...baseSource,
      roles: [...baseSource.roles, secondRole],
    })
    const source = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-partial-multi-role',
      roleId: null,
      summary: '迁移两个助理到云端',
      status: 'pending',
      settings: {
        ...source,
        roles: source.roles.map(row => ({ ...row, executionDeviceId: 'cloud-1' })),
      },
    }
    harness.setPendingProposal(proposal)

    const originalSave = harness.rawSave.getMockImplementation()!
    let failSecondTarget = true
    harness.rawSave.mockImplementation(
      async (userId, settings, deviceId, transferRoleId, definitionChange, portableTeam) => {
        if (failSecondTarget && deviceId === 'cloud-1' && transferRoleId === 'second') {
          failSecondTarget = false
          throw Object.assign(new Error('Transient target failure'), { code: 'unavailable' })
        }
        return originalSave(
          userId,
          settings,
          deviceId,
          transferRoleId,
          definitionChange,
          portableTeam
        )
      }
    )

    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal,
        accept: true,
        devices: harness.devices,
      })
    ).rejects.toMatchObject({ code: 'unavailable' })

    const afterFailureVersion = harness.profiles.get('mac')!.version
    expect(afterFailureVersion).toBe(source.version + 1)
    expect(harness.getPendingProposal()?.id).toBe('prop-partial-multi-role')
    expect(canResumeStandInProposal('prop-partial-multi-role', 7, 'mac', afterFailureVersion)).toBe(
      true
    )
    expect(
      canResumeStandInProposal('prop-partial-multi-role', 7, 'mac', afterFailureVersion + 1)
    ).toBe(false)

    // Retry resumes from the second role without re-moving the first role.
    const savesBeforeRetry = harness.rawSave.mock.calls.length
    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal,
      accept: true,
      devices: harness.devices,
    })

    expect(outcome.movedRoles.map(item => item.id)).toEqual(['knowledge', 'second'])
    expect(
      harness.profiles
        .get('cloud-1')!
        .roles.map(row => row.id)
        .sort()
    ).toEqual(['knowledge', 'second'])
    expect(harness.getPendingProposal()).toBeNull()
    expect(
      canResumeStandInProposal(
        'prop-partial-multi-role',
        7,
        'mac',
        harness.profiles.get('mac')!.version
      )
    ).toBe(false)
    const retrySaveRoleIds = harness.rawSave.mock.calls
      .slice(savesBeforeRetry)
      .map(call => call[3])
      .filter(Boolean)
    expect(retrySaveRoleIds).not.toContain('knowledge')
  })

  it('blocks retry after partial commit if an external edit advances the source version', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const onBindPrimaryDevice = vi.fn(async () => {
      throw Object.assign(new Error('Primary bind timeout'), { code: 'timeout' })
    })
    const proposal: StandInProposal = {
      id: 'prop-partial-external-edit',
      roleId: null,
      targetPrimaryDeviceId: 'cloud-1',
      summary: '迁移知识助理并切换主设备',
      status: 'pending',
      settings: {
        ...source,
        roles: source.roles.map(row =>
          row.id === 'knowledge' ? { ...row, executionDeviceId: 'cloud-1' } : row
        ),
      },
    }
    harness.setPendingProposal(proposal)

    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal,
        accept: true,
        devices: harness.devices,
        onBindPrimaryDevice,
      })
    ).rejects.toMatchObject({ code: 'timeout' })

    const afterPartial = harness.profiles.get('mac')!
    harness.profiles.set('mac', { ...afterPartial, version: afterPartial.version + 1 })

    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal,
        accept: true,
        devices: harness.devices,
        onBindPrimaryDevice,
      })
    ).rejects.toMatchObject({ code: 'version_conflict' })
  })

  it('recovers when final proposal settlement fails after transfers and primary bind succeed', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const onBindPrimaryDevice = vi.fn(async () => {})
    const proposal: StandInProposal = {
      id: 'prop-settle-retry',
      roleId: null,
      targetPrimaryDeviceId: 'cloud-1',
      summary: '迁移知识助理并切换主设备',
      status: 'pending',
      settings: {
        ...source,
        roles: source.roles.map(row =>
          row.id === 'knowledge' ? { ...row, executionDeviceId: 'cloud-1' } : row
        ),
      },
    }
    harness.setPendingProposal(proposal)

    const originalResolve = harness.rawResolveProposal.getMockImplementation()!
    let failOnce = true
    harness.rawResolveProposal.mockImplementation(
      async (userId, deviceId, proposalId, accept, undoVersion, options) => {
        if (failOnce) {
          failOnce = false
          throw Object.assign(new Error('Settle IPC failed'), { code: 'unavailable' })
        }
        return originalResolve(userId, deviceId, proposalId, accept, undoVersion, options)
      }
    )

    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal,
        accept: true,
        devices: harness.devices,
        onBindPrimaryDevice,
      })
    ).rejects.toMatchObject({ code: 'unavailable' })

    expect(harness.getPendingProposal()?.id).toBe('prop-settle-retry')
    expect(onBindPrimaryDevice).toHaveBeenCalledTimes(1)
    const savesAfterFirstAttempt = harness.rawSave.mock.calls.length

    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal,
      accept: true,
      devices: harness.devices,
      onBindPrimaryDevice,
    })

    expect(outcome.movedRoles).toHaveLength(1)
    expect(outcome.targetPrimaryDeviceId).toBe('cloud-1')
    expect(onBindPrimaryDevice).toHaveBeenCalledTimes(1)
    expect(harness.rawSave).toHaveBeenCalledTimes(savesAfterFirstAttempt)
    expect(harness.getPendingProposal()).toBeNull()
  })
})
