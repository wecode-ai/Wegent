import type { PersonalAssistantAccount } from '@/api/personalAssistantAccount'
import { newStandInRole, type PersonalStandInSettings } from '@/api/personalStandIn'
import type { StandInExecutorApi, StandInProposal } from '@/api/standIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { DeviceInfo } from '@/types/api'
import { describe, expect, it, vi } from 'vitest'
import { personalAssistantDeviceSettings } from './personalAssistantDeviceSettings'
import { standInProfile } from './personalStandInSettings.testFixtures'
import {
  canResumeStandInProposal,
  hasUnrevertedTransferWork,
  resolveStandInProposal,
} from './resolveStandInProposal'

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
        model?: NonNullable<PersonalStandInSettings['primary']>['model'] | null
        taskPermissions?: PersonalAssistantAccount['definitions'][number]['taskPermissions']
        settings?: PersonalAssistantAccount['definitions'][number]['settings']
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
            spec: {
              execution_policy: { mode: 'fixed', environment_id: item.executionDeviceId },
              ...(item.model && { model_policy: { mode: 'fixed', model: item.model } }),
            },
          },
          ghost: { spec: { systemPrompt: item.prompt } },
          ...(item.taskPermissions !== undefined ? { taskPermissions: item.taskPermissions } : {}),
          ...(item.settings !== undefined ? { settings: item.settings } : {}),
        })),
      }
      return account
    }
  )
  const rawResolveProposal = vi.fn<StandInExecutorApi['resolveProposal']>(
    async (_userId, deviceId, proposalId, accept, _undoVersion, options) => {
      const current = profiles.get(deviceId)!
      if (pendingProposal?.id !== proposalId) {
        throw Object.assign(new Error('Proposal not found'), { code: 'stand_in_settings' })
      }
      const activeLease = pendingProposal.transferLease
      if (!accept) {
        if (
          activeLease &&
          activeLease.expiresAt > Date.now() &&
          options?.leaseId !== activeLease.leaseId
        ) {
          throw Object.assign(new Error('Proposal is currently being applied'), {
            code: 'stand_in_settings',
          })
        }
        if (
          hasUnrevertedTransferWork(pendingProposal.transferRecovery) &&
          !options?.discardPartialTransfer
        ) {
          throw Object.assign(
            new Error(
              'Proposal has partially applied cross-device changes; resume it or explicitly dismiss while keeping applied changes'
            ),
            { code: 'stand_in_settings' }
          )
        }
        pendingProposal = null
        return current
      }
      if (options?.skipSettingsSave) {
        if (
          activeLease &&
          activeLease.expiresAt > Date.now() &&
          options.leaseId !== activeLease.leaseId
        ) {
          throw Object.assign(new Error('Proposal is currently being applied by another request'), {
            code: 'stand_in_settings',
          })
        }
        pendingProposal = null
        return current
      }
      throw new Error(
        'Cross-device proposal changes must be applied through Wework device transfer'
      )
    }
  )
  const proposalTransfer = vi.fn<StandInExecutorApi['proposalTransfer']>(
    async (_userId, _deviceId, proposalId, action, leaseId, recovery) => {
      if (pendingProposal?.id !== proposalId || pendingProposal.status !== 'pending') {
        throw Object.assign(new Error('Proposal is no longer pending'), {
          code: 'stand_in_settings',
        })
      }
      const nowMs = Date.now()
      const activeLease =
        pendingProposal.transferLease && pendingProposal.transferLease.expiresAt > nowMs
          ? pendingProposal.transferLease
          : null
      if (action === 'claim') {
        if (activeLease && activeLease.leaseId !== leaseId) {
          throw Object.assign(new Error('Proposal is currently being applied'), {
            code: 'stand_in_settings',
          })
        }
        pendingProposal = {
          ...pendingProposal,
          transferLease: { leaseId, claimedAt: nowMs, expiresAt: nowMs + 120_000 },
        }
        return structuredClone(pendingProposal)
      }
      if (action === 'checkpoint') {
        if (pendingProposal.transferLease?.leaseId !== leaseId) {
          throw Object.assign(new Error('Proposal transfer lease is no longer held'), {
            code: 'stand_in_settings',
          })
        }
        pendingProposal = {
          ...pendingProposal,
          transferRecovery: recovery ? structuredClone(recovery) : pendingProposal.transferRecovery,
          transferLease: {
            leaseId,
            claimedAt: pendingProposal.transferLease.claimedAt,
            expiresAt: nowMs + 120_000,
          },
        }
        return structuredClone(pendingProposal)
      }
      if (pendingProposal.transferLease?.leaseId === leaseId) {
        const nextProposal: StandInProposal = {
          ...pendingProposal,
          transferLease: null,
          ...(recovery ? { transferRecovery: structuredClone(recovery) } : {}),
        }
        if (recovery === null) delete nextProposal.transferRecovery
        pendingProposal = nextProposal
      }
      return structuredClone(pendingProposal)
    }
  )
  const rawSave = vi.fn<StandInExecutorApi['personalSave']>(async (_userId, settings, deviceId) => {
    const previous = profiles.get(deviceId)
    const previousRoles = new Map((previous?.roles ?? []).map(row => [row.id, row]))
    const next: PersonalStandInSettings = {
      ...settings,
      version: (previous?.version ?? 0) + 1,
      roles: settings.roles.map(row => ({
        ...row,
        version: (previousRoles.get(row.id)?.version ?? 0) + 1,
      })),
    }
    profiles.set(deviceId, next)
    return structuredClone(next)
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
    proposal: vi.fn(async () => (pendingProposal ? structuredClone(pendingProposal) : null)),
    resolveProposal: rawResolveProposal,
    proposalTransfer,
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
    setPendingProposal: (proposal: StandInProposal | null) => {
      pendingProposal = proposal ? structuredClone(proposal) : null
    },
    getPendingProposal: () => (pendingProposal ? structuredClone(pendingProposal) : null),
    rawResolveProposal,
    proposalTransfer,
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
      expect.objectContaining({ skipSettingsSave: true, leaseId: expect.any(String) })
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
      expect.objectContaining({ skipSettingsSave: true, leaseId: expect.any(String) })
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
      proposal: harness.getPendingProposal()!,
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
      expect.objectContaining({ skipSettingsSave: true, leaseId: expect.any(String) })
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
      expect.objectContaining({ skipSettingsSave: true, leaseId: expect.any(String) })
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

  it('merges nested collaboration sub-fields and preserves newer remote filters when moving a remote role', async () => {
    const harness = createMultiDeviceHarness(makeAccount('cloud-1'))
    const dingtalkConnection = {
      providerId: '@wegent/dsh-connection-dingtalk/dingtalk',
      id: 'group-new',
      profile: 'work-acct',
      name: 'Ops Group',
      kind: 'group',
      policy: { automatic: true, askBeforeAct: false, immediate: true },
    }
    const stubRole = {
      ...newStandInRole('cloud-1', 'knowledge'),
      name: '个人知识助理',
      prompt: '整理个人知识',
      enabled: true,
      connections: [],
      collaboration: {
        enabled: false,
        allProjects: false,
        projects: [],
        excludedProjects: [],
        tags: [],
        policy: { automatic: false, askBeforeAct: true, immediate: false },
      },
    }
    const remoteRole = {
      ...newStandInRole('cloud-1', 'knowledge'),
      name: '个人知识助理',
      prompt: '整理个人知识',
      enabled: true,
      selfLearningEnabled: true,
      migrationSource: 'orig-source',
      model: { runtime: 'codex' as const, provider: 'openai', model_id: 'gpt-5' },
      workspace: { projectKey: 'cloud-1-notes', executionMode: 'current_workspace' as const },
      connections: [],
      collaboration: {
        enabled: false,
        allProjects: true,
        projects: [{ id: 'proj-remote', store: 'cloud' as const }],
        excludedProjects: [],
        tags: ['remote-filter-tag'],
        policy: { automatic: true, askBeforeAct: true, immediate: false },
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
    const nextCalendar = {
      policy: { automatic: true, askBeforeAct: true, immediate: false },
    }
    // Proposal only toggles collaboration.enabled and policy.immediate, plus adds connection & calendar.
    // Unmodified remote collaboration fields (allProjects, projects, tags, policy.automatic) must stay intact.
    const proposal: StandInProposal = {
      id: 'prop-remote-edit-and-move',
      roleId: null,
      summary: '将远端助理迁到 cloud-2 并开启协作与日历',
      status: 'pending',
      settings: {
        ...source,
        roles: [
          {
            ...stubRole,
            executionDeviceId: 'cloud-2',
            prompt: '整理个人知识并关注紧急单',
            connections: [dingtalkConnection],
            collaboration: {
              ...stubRole.collaboration,
              enabled: true,
              policy: { ...stubRole.collaboration.policy, immediate: true },
            },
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
      collaboration: {
        enabled: true,
        allProjects: true,
        projects: [{ id: 'proj-remote', store: 'cloud' }],
        excludedProjects: [],
        tags: ['remote-filter-tag'],
        policy: { automatic: true, askBeforeAct: true, immediate: true },
      },
      calendar: nextCalendar,
    })
    expect(moved?.connections).toEqual([expect.objectContaining({ id: 'group-new' })])
    expect(moved?.model).toBeUndefined()
    expect(moved?.workspace).toBeUndefined()
  })

  it('rejects same-field nested collaboration conflicts when moving a remote role', async () => {
    const harness = createMultiDeviceHarness(makeAccount('cloud-1'))
    const stubRole = {
      ...newStandInRole('cloud-1', 'knowledge'),
      name: '个人知识助理',
      prompt: '整理个人知识',
      enabled: true,
      collaboration: {
        enabled: false,
        allProjects: false,
        projects: [],
        excludedProjects: [],
        tags: [],
      },
    }
    const remoteRole = {
      ...stubRole,
      collaboration: {
        ...stubRole.collaboration,
        tags: ['remote-newer-tag'],
      },
    }
    harness.profiles.set('mac', { ...harness.profiles.get('mac')!, roles: [stubRole] })
    harness.profiles.set('cloud-1', {
      ...harness.profiles.get('cloud-1')!,
      version: 2,
      roles: [remoteRole],
    })
    const source = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-nested-conflict',
      roleId: null,
      summary: '冲突修改协作标签并迁移',
      status: 'pending',
      settings: {
        ...source,
        roles: [
          {
            ...stubRole,
            executionDeviceId: 'cloud-2',
            collaboration: { ...stubRole.collaboration, tags: ['proposal-tag'] },
          },
        ],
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
    ).rejects.toMatchObject({ code: 'version_conflict' })

    expect(harness.rawSave).not.toHaveBeenCalled()
    expect(harness.proposalTransfer).not.toHaveBeenCalled()
    expect(harness.profiles.get('cloud-2')!.roles).toHaveLength(0)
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
    const reloadedProposal = harness.getPendingProposal()!
    expect(reloadedProposal.id).toBe('prop-partial-multi-role')
    expect(canResumeStandInProposal(reloadedProposal, 'mac', afterFailureVersion)).toBe(true)
    expect(canResumeStandInProposal(reloadedProposal, 'mac', afterFailureVersion + 1)).toBe(false)

    // Plain rejection is blocked while partially applied changes remain.
    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal: reloadedProposal,
        accept: false,
        devices: harness.devices,
      })
    ).rejects.toMatchObject({ code: 'stand_in_proposal_partial_transfer' })
    expect(
      canResumeStandInProposal(harness.getPendingProposal()!, 'mac', afterFailureVersion)
    ).toBe(true)

    // Even an explicit keep-changes dismissal must not discard recovery if its IPC fails.
    const originalResolve = harness.rawResolveProposal.getMockImplementation()!
    harness.rawResolveProposal.mockImplementationOnce(async () => {
      throw Object.assign(new Error('Reject IPC failed'), { code: 'unavailable' })
    })
    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal: reloadedProposal,
        accept: false,
        discardPartialTransfer: true,
        devices: harness.devices,
      })
    ).rejects.toMatchObject({ code: 'unavailable' })
    const afterFailedReject = harness.getPendingProposal()!
    expect(canResumeStandInProposal(afterFailedReject, 'mac', afterFailureVersion)).toBe(true)
    harness.rawResolveProposal.mockImplementation(originalResolve)

    // Retry with the reloaded proposal resumes from the second role without re-moving the first role.
    const savesBeforeRetry = harness.rawSave.mock.calls.length
    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal: afterFailedReject,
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
    const retrySaveRoleIds = harness.rawSave.mock.calls
      .slice(savesBeforeRetry)
      .map(call => call[3])
      .filter(Boolean)
    expect(retrySaveRoleIds).not.toContain('knowledge')
  })

  it('persists reconciled version after first-role compensated rollback so retry succeeds', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-first-role-compensated',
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

    const originalSave = harness.rawSave.getMockImplementation()!
    let failFirstActivation = true
    harness.rawSave.mockImplementation(
      async (userId, settings, deviceId, transferRoleId, definitionChange, portableTeam) => {
        if (failFirstActivation && deviceId === 'cloud-1' && definitionChange) {
          failFirstActivation = false
          throw Object.assign(new Error('Target activation failed'), { code: 'unavailable' })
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

    // Source was redirected (v3 -> v4) then compensated back (v4 -> v5) with writer-bumped role.version.
    const compensatedProfile = harness.profiles.get('mac')!
    const compensatedVersion = compensatedProfile.version
    expect(compensatedVersion).toBe(source.version + 2)
    expect(compensatedProfile.roles[0].version).toBe((source.roles[0].version ?? 0) + 2)
    const reloaded = harness.getPendingProposal()!
    expect(reloaded.transferRecovery?.expectedDeviceVersions.mac).toBe(compensatedVersion)
    expect(canResumeStandInProposal(reloaded, 'mac', compensatedVersion)).toBe(true)

    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal: reloaded,
      accept: true,
      devices: harness.devices,
    })

    expect(outcome.movedRoles).toHaveLength(1)
    expect(harness.profiles.get('cloud-1')!.roles[0]).toMatchObject({
      id: 'knowledge',
      executionDeviceId: 'cloud-1',
      enabled: true,
    })
    expect(harness.getPendingProposal()).toBeNull()
  })

  it('allows plain dismissal of compensated-only recovery, and requires explicit dismissal for partial commits', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const secondRole = {
      ...newStandInRole('mac', 'second'),
      name: '第二助理',
      prompt: '处理第二类任务',
      enabled: true,
    }
    harness.profiles.set('mac', { ...source, roles: [...source.roles, secondRole] })
    const multiSource = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-explicit-dismiss',
      roleId: null,
      summary: '迁移两个助理到云端',
      status: 'pending',
      baseSettings: structuredClone(multiSource),
      settings: {
        ...multiSource,
        roles: multiSource.roles.map(row => ({ ...row, executionDeviceId: 'cloud-1' })),
      },
    }
    harness.setPendingProposal(proposal)

    const originalSave = harness.rawSave.getMockImplementation()!
    let failSecond = true
    harness.rawSave.mockImplementation(
      async (userId, settings, deviceId, transferRoleId, definitionChange, portableTeam) => {
        if (failSecond && deviceId === 'cloud-1' && transferRoleId === 'second') {
          failSecond = false
          throw Object.assign(new Error('Target failure'), { code: 'unavailable' })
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

    const partial = harness.getPendingProposal()!
    expect(hasUnrevertedTransferWork(partial.transferRecovery)).toBe(true)
    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal: partial,
        accept: false,
        devices: harness.devices,
      })
    ).rejects.toMatchObject({ code: 'stand_in_proposal_partial_transfer' })

    // Explicit keep-changes dismissal clears the proposal while keeping the migrated role.
    await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal: partial,
      accept: false,
      discardPartialTransfer: true,
      devices: harness.devices,
    })
    expect(harness.getPendingProposal()).toBeNull()
    expect(harness.profiles.get('cloud-1')!.roles.some(row => row.id === 'knowledge')).toBe(true)

    // Compensated-only recovery has no unreverted changes, so plain dismissal succeeds.
    const compHarness = createMultiDeviceHarness()
    const compSource = compHarness.profiles.get('mac')!
    const compProposal: StandInProposal = {
      id: 'prop-comp-dismiss',
      roleId: 'knowledge',
      summary: '迁移知识助理到云端',
      status: 'pending',
      baseSettings: structuredClone(compSource),
      settings: {
        ...compSource,
        roles: compSource.roles.map(row => ({ ...row, executionDeviceId: 'cloud-1' })),
      },
    }
    compHarness.setPendingProposal(compProposal)
    const compOriginalSave = compHarness.rawSave.getMockImplementation()!
    let failCompActivation = true
    compHarness.rawSave.mockImplementation(
      async (userId, settings, deviceId, transferRoleId, definitionChange, portableTeam) => {
        if (failCompActivation && deviceId === 'cloud-1' && definitionChange) {
          failCompActivation = false
          throw Object.assign(new Error('Target activation failed'), { code: 'unavailable' })
        }
        return compOriginalSave(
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
        api: compHarness.api,
        userId: 7,
        deviceId: 'mac',
        proposal: compProposal,
        accept: true,
        devices: compHarness.devices,
      })
    ).rejects.toMatchObject({ code: 'unavailable' })
    const compReloaded = compHarness.getPendingProposal()!
    expect(hasUnrevertedTransferWork(compReloaded.transferRecovery)).toBe(false)
    await resolveStandInProposal({
      api: compHarness.api,
      userId: 7,
      deviceId: 'mac',
      proposal: compReloaded,
      accept: false,
      devices: compHarness.devices,
    })
    expect(compHarness.getPendingProposal()).toBeNull()
  })

  it('recovers from a crash between committed role transfer and post-commit checkpoint via pre-persisted intent', async () => {
    const harness = createMultiDeviceHarness()
    const baseSource = harness.profiles.get('mac')!
    const secondRole = {
      ...newStandInRole('mac', 'second'),
      name: '第二助理',
      prompt: '处理第二类任务',
      enabled: true,
    }
    harness.profiles.set('mac', { ...baseSource, roles: [...baseSource.roles, secondRole] })
    const source = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-crash-after-move',
      roleId: null,
      summary: '迁移两个助理到云端',
      status: 'pending',
      baseSettings: structuredClone(source),
      settings: {
        ...source,
        roles: source.roles.map(row => ({ ...row, executionDeviceId: 'cloud-1' })),
      },
    }
    harness.setPendingProposal(proposal)

    // Simulate a hard crash right after the first role transfer commits and before its post-commit checkpoint.
    const originalTransfer = harness.proposalTransfer.getMockImplementation()!
    let crashAfterFirstMove = true
    harness.proposalTransfer.mockImplementation(
      async (userId, deviceId, proposalId, action, leaseId, recovery) => {
        if (
          crashAfterFirstMove &&
          action === 'checkpoint' &&
          recovery &&
          !recovery.inFlight &&
          recovery.movedRoles.knowledge
        ) {
          crashAfterFirstMove = false
          throw Object.assign(new Error('Renderer crashed before checkpoint'), { code: 'crash' })
        }
        // Also simulate an ungraceful crash where the finally release never ran (lease later expires).
        if (!crashAfterFirstMove && action === 'release') {
          throw new Error('Process exited before release')
        }
        return originalTransfer(userId, deviceId, proposalId, action, leaseId, recovery)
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
    ).rejects.toMatchObject({ code: 'crash' })

    // Simulate lease expiry after restart while transferRecovery holds only the pre-commit inFlight intent.
    harness.proposalTransfer.mockImplementation(originalTransfer)
    const crashed = harness.getPendingProposal()!
    expect(crashed.transferRecovery?.inFlight?.kind).toBe('move_role')
    expect(crashed.transferRecovery?.movedRoles).toEqual({})
    harness.setPendingProposal({
      ...crashed,
      transferLease: crashed.transferLease
        ? { ...crashed.transferLease, expiresAt: Date.now() - 1000 }
        : null,
    })

    const reloaded = harness.getPendingProposal()!
    expect(harness.profiles.get('mac')!.version).toBe(source.version + 1)
    expect(canResumeStandInProposal(reloaded, 'mac', harness.profiles.get('mac')!.version)).toBe(
      true
    )

    const savesBeforeResume = harness.rawSave.mock.calls.length
    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal: reloaded,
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
    const resumedStageRoleIds = harness.rawSave.mock.calls
      .slice(savesBeforeResume)
      .map(call => call[3])
      .filter(Boolean)
    expect(resumedStageRoleIds).not.toContain('knowledge')
  })

  it('completes target activation on retry if a crash occurs after source redirect and before target activation', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-crash-mid-move',
      roleId: 'knowledge',
      summary: '迁移知识助理到云端',
      status: 'pending',
      baseSettings: structuredClone(source),
      settings: {
        ...source,
        roles: source.roles.map(row => ({ ...row, executionDeviceId: 'cloud-1' })),
      },
    }
    harness.setPendingProposal(proposal)

    const originalSave = harness.rawSave.getMockImplementation()!
    const originalTransfer = harness.proposalTransfer.getMockImplementation()!
    let crashAtActivation = true
    let blockCompensationSave = false
    harness.rawSave.mockImplementation(
      async (userId, settings, deviceId, transferRoleId, definitionChange, portableTeam) => {
        if (crashAtActivation && deviceId === 'cloud-1' && definitionChange) {
          crashAtActivation = false
          blockCompensationSave = true
          throw Object.assign(new Error('Target activation interrupted'), { code: 'unavailable' })
        }
        if (blockCompensationSave && deviceId === 'mac') {
          blockCompensationSave = false
          throw Object.assign(new Error('Compensation unavailable after partition'), {
            code: 'unavailable',
          })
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
    ).rejects.toMatchObject({ code: 'stand_in_role_device_incomplete' })

    // Source is redirected (v4), target has staged disabled copy (v2), and inFlight intent is preserved.
    expect(harness.profiles.get('mac')!.version).toBe(source.version + 1)
    expect(harness.profiles.get('cloud-1')!.roles[0]).toMatchObject({
      id: 'knowledge',
      enabled: false,
    })
    const reloaded = harness.getPendingProposal()!
    expect(reloaded.transferRecovery?.inFlight?.kind).toBe('move_role')
    expect(canResumeStandInProposal(reloaded, 'mac', harness.profiles.get('mac')!.version)).toBe(
      true
    )

    harness.rawSave.mockImplementation(originalSave)
    harness.proposalTransfer.mockImplementation(originalTransfer)
    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal: reloaded,
      accept: true,
      devices: harness.devices,
    })

    expect(outcome.movedRoles).toHaveLength(1)
    expect(harness.profiles.get('cloud-1')!.roles[0]).toMatchObject({
      id: 'knowledge',
      executionDeviceId: 'cloud-1',
      enabled: true,
    })
    expect(
      harness.getAccount().definitions.find(entry => entry.roleId === 'knowledge')?.bot.spec
        ?.execution_policy?.environment_id
    ).toBe('cloud-1')
    expect(harness.getPendingProposal()).toBeNull()
  })

  it('rejects crash recovery when a concurrent edit mutated the source profile differently than the in-flight intent', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-crash-concurrent-edit',
      roleId: 'knowledge',
      summary: '迁移知识助理到云端',
      status: 'pending',
      baseSettings: structuredClone(source),
      settings: {
        ...source,
        roles: source.roles.map(row => ({ ...row, executionDeviceId: 'cloud-1' })),
      },
    }
    harness.setPendingProposal({
      ...proposal,
      transferRecovery: {
        originalBefore: structuredClone(source),
        expectedDeviceVersions: { mac: source.version },
        movedRoles: {},
        appliedPrimary: false,
        appliedLocalRoleIds: [],
        removedLocalRoleIds: [],
        primaryBound: false,
        inFlight: {
          kind: 'move_role',
          roleId: 'knowledge',
          sourceDeviceId: 'mac',
          sourceVersion: source.version,
          sourceSnapshot: structuredClone(source),
          sourceDeviceSnapshot: structuredClone(source),
          targetDeviceId: 'cloud-1',
          targetVersion: 1,
          migrationSource: JSON.stringify(['mac', 7, 'knowledge']),
          hadPreviousOnSource: true,
          role: { ...source.roles[0], executionDeviceId: 'cloud-1' },
        },
      },
    })
    // Advance mac to source.version + 1 with an unrelated user edit instead of the move redirect.
    harness.profiles.set('mac', {
      ...source,
      version: source.version + 1,
      roles: source.roles.map(row => ({ ...row, prompt: 'User edited concurrently' })),
    })

    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal: harness.getPendingProposal()!,
        accept: true,
        devices: harness.devices,
      })
    ).rejects.toMatchObject({ code: 'version_conflict' })
  })

  it('preserves concurrent cloud prompt edits on moved and untouched roles without bumping device version', async () => {
    const baseAccount = makeAccount('mac')
    const accountWithTwoRoles: PersonalAssistantAccount = {
      ...baseAccount,
      definitions: [
        ...baseAccount.definitions,
        {
          roleId: 'writer',
          team: {
            metadata: {
              name: 'writer',
              namespace: 'personal-assistant',
              displayName: '写作助理',
            },
            spec: { collaborationModel: 'solo' },
          },
          bot: {
            metadata: { name: 'writer', namespace: 'personal-assistant' },
            spec: { execution_policy: { mode: 'fixed', environment_id: 'mac' } },
          },
          ghost: { spec: { systemPrompt: '写作原始提示词' } },
        },
      ],
    }
    const harness = createMultiDeviceHarness(accountWithTwoRoles)
    const macBefore = harness.profiles.get('mac')!
    const writerRole = {
      ...newStandInRole('mac', 'writer'),
      name: '写作助理',
      prompt: '写作原始提示词',
      enabled: true,
    }
    harness.profiles.set('mac', { ...macBefore, roles: [...macBefore.roles, writerRole] })
    const rawMac = harness.profiles.get('mac')!
    const rawProposal: StandInProposal = {
      id: 'prop-cloud-concurrent-preserve',
      roleId: null,
      summary: '仅将个人知识助理切换到云设备',
      status: 'pending',
      baseSettings: structuredClone(rawMac),
      settings: {
        ...rawMac,
        roles: rawMac.roles.map(row =>
          row.id === 'knowledge' ? { ...row, executionDeviceId: 'cloud-1' } : row
        ),
      },
    }
    harness.setPendingProposal(rawProposal)

    // Proposal is loaded for user review while cloud is still at rev-1.
    const displayedProposal = (await harness.api.proposal(7, 'mac'))!
    expect(displayedProposal.baseSettings?.cloudDefinitionRevision).toBe('rev-1')

    // Concurrently, cloud updates BOTH Role A (knowledge) and Role B (writer) prompts to rev-2
    // without touching mac's local profile version.
    await harness.updateDefinitions('rev-1', [
      {
        roleId: '@primary',
        name: '默认助理',
        prompt: 'Primary duties updated in cloud',
        executionDeviceId: 'mac',
      },
      {
        roleId: 'knowledge',
        name: '个人知识助理',
        prompt: '云端最新知识提示词',
        executionDeviceId: 'mac',
      },
      {
        roleId: 'writer',
        name: '写作助理',
        prompt: '云端最新写作提示词',
        executionDeviceId: 'mac',
      },
    ])
    expect(harness.getAccount().revision).toBe('rev-2')
    expect(harness.profiles.get('mac')!.version).toBe(rawMac.version)

    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal: displayedProposal,
      accept: true,
      devices: harness.devices,
    })

    expect(outcome.movedRoles).toHaveLength(1)
    expect(harness.profiles.get('cloud-1')!.roles[0]).toMatchObject({
      id: 'knowledge',
      executionDeviceId: 'cloud-1',
      prompt: '云端最新知识提示词',
    })
    const finalAccount = harness.getAccount()
    expect(
      finalAccount.definitions.find(entry => entry.roleId === 'knowledge')?.ghost.spec.systemPrompt
    ).toBe('云端最新知识提示词')
    expect(
      finalAccount.definitions.find(entry => entry.roleId === 'knowledge')?.bot.spec
        ?.execution_policy?.environment_id
    ).toBe('cloud-1')
    expect(
      finalAccount.definitions.find(entry => entry.roleId === 'writer')?.ghost.spec.systemPrompt
    ).toBe('云端最新写作提示词')
    expect(
      finalAccount.definitions.find(entry => entry.roleId === '@primary')?.ghost.spec.systemPrompt
    ).toBe('Primary duties updated in cloud')
  })

  it('rejects same-field cloud prompt conflicts on moved or untouched local roles before moving anything', async () => {
    const baseAccount = makeAccount('mac')
    const accountWithTwoRoles: PersonalAssistantAccount = {
      ...baseAccount,
      definitions: [
        ...baseAccount.definitions,
        {
          roleId: 'writer',
          team: {
            metadata: {
              name: 'writer',
              namespace: 'personal-assistant',
              displayName: '写作助理',
            },
            spec: { collaborationModel: 'solo' },
          },
          bot: {
            metadata: { name: 'writer', namespace: 'personal-assistant' },
            spec: { execution_policy: { mode: 'fixed', environment_id: 'mac' } },
          },
          ghost: { spec: { systemPrompt: '写作原始提示词' } },
        },
      ],
    }

    // Conflict on the moved role's own prompt (even if proposal is re-fetched after cloud updated!).
    const harnessA = createMultiDeviceHarness(structuredClone(accountWithTwoRoles))
    const rawMacA = harnessA.profiles.get('mac')!
    const rawProposalA: StandInProposal = {
      id: 'prop-cloud-conflict-a',
      roleId: 'knowledge',
      summary: '迁移知识助理并更新提示词',
      status: 'pending',
      baseSettings: structuredClone(rawMacA),
      settings: {
        ...rawMacA,
        roles: rawMacA.roles.map(row =>
          row.id === 'knowledge'
            ? { ...row, executionDeviceId: 'cloud-1', prompt: '提案中的新知识提示词' }
            : row
        ),
      },
    }
    harnessA.setPendingProposal(rawProposalA)
    await harnessA.updateDefinitions('rev-1', [
      { roleId: '@primary', name: '默认助理', prompt: 'Primary duties', executionDeviceId: 'mac' },
      {
        roleId: 'knowledge',
        name: '个人知识助理',
        prompt: '云端并发修改的知识提示词',
        executionDeviceId: 'mac',
      },
      { roleId: 'writer', name: '写作助理', prompt: '写作原始提示词', executionDeviceId: 'mac' },
    ])
    const fetchedAfterCloudEdit = (await harnessA.api.proposal(7, 'mac'))!
    await expect(
      resolveStandInProposal({
        api: harnessA.api,
        userId: 7,
        deviceId: 'mac',
        proposal: fetchedAfterCloudEdit,
        accept: true,
        devices: harnessA.devices,
      })
    ).rejects.toMatchObject({ code: 'version_conflict' })
    expect(harnessA.rawSave).not.toHaveBeenCalled()

    // Conflict on a separate local role's prompt fails in preflight before moving Role A.
    const harnessB = createMultiDeviceHarness(structuredClone(accountWithTwoRoles))
    const macB = harnessB.profiles.get('mac')!
    const writerRole = {
      ...newStandInRole('mac', 'writer'),
      name: '写作助理',
      prompt: '写作原始提示词',
      enabled: true,
    }
    harnessB.profiles.set('mac', { ...macB, roles: [...macB.roles, writerRole] })
    const rawMacB = harnessB.profiles.get('mac')!
    harnessB.setPendingProposal({
      id: 'prop-cloud-conflict-b',
      roleId: null,
      summary: '迁移知识助理并更新写作提示词',
      status: 'pending',
      baseSettings: structuredClone(rawMacB),
      settings: {
        ...rawMacB,
        roles: rawMacB.roles.map(row =>
          row.id === 'knowledge'
            ? { ...row, executionDeviceId: 'cloud-1' }
            : { ...row, prompt: '提案中的新写作提示词' }
        ),
      },
    })
    const displayedB = (await harnessB.api.proposal(7, 'mac'))!
    await harnessB.updateDefinitions('rev-1', [
      { roleId: '@primary', name: '默认助理', prompt: 'Primary duties', executionDeviceId: 'mac' },
      {
        roleId: 'knowledge',
        name: '个人知识助理',
        prompt: '整理个人知识',
        executionDeviceId: 'mac',
      },
      {
        roleId: 'writer',
        name: '写作助理',
        prompt: '云端并发修改的写作提示词',
        executionDeviceId: 'mac',
      },
    ])
    await expect(
      resolveStandInProposal({
        api: harnessB.api,
        userId: 7,
        deviceId: 'mac',
        proposal: displayedB,
        accept: true,
        devices: harnessB.devices,
      })
    ).rejects.toMatchObject({ code: 'version_conflict' })
    expect(harnessB.rawSave).not.toHaveBeenCalled()
    expect(harnessB.profiles.get('cloud-1')!.roles).toHaveLength(0)

    // A legacy proposal without baseSettings rejects when cloudDefinitionRevision drifted.
    const legacyProposal: StandInProposal = {
      id: 'prop-legacy-cloud-drift',
      roleId: 'knowledge',
      summary: '迁移知识助理到云端',
      status: 'pending',
      settings: {
        ...rawMacA,
        cloudDefinitionRevision: 'rev-1',
        roles: rawMacA.roles.map(row => ({ ...row, executionDeviceId: 'cloud-1' })),
      },
    }
    harnessA.setPendingProposal(legacyProposal)
    await expect(
      resolveStandInProposal({
        api: harnessA.api,
        userId: 7,
        deviceId: 'mac',
        proposal: legacyProposal,
        accept: true,
        devices: harnessA.devices,
      })
    ).rejects.toMatchObject({ code: 'version_conflict' })
  })

  it('returns the authoritative live route instead of stale checkpoint device when role moved again before settlement retry', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-re-routed-before-retry',
      roleId: 'knowledge',
      summary: '迁移知识助理到 cloud-1',
      status: 'pending',
      baseSettings: structuredClone(source),
      settings: {
        ...source,
        roles: source.roles.map(row => ({ ...row, executionDeviceId: 'cloud-1' })),
      },
    }
    harness.setPendingProposal(proposal)

    const originalResolve = harness.rawResolveProposal.getMockImplementation()!
    let failSettleOnce = true
    harness.rawResolveProposal.mockImplementation(
      async (userId, deviceId, proposalId, accept, undoVersion, options) => {
        if (failSettleOnce) {
          failSettleOnce = false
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
      })
    ).rejects.toMatchObject({ code: 'unavailable' })

    // User manually moves knowledge from cloud-1 -> cloud-2 before retrying settlement.
    const cloud1Role = harness.profiles.get('cloud-1')!.roles[0]
    harness.profiles.set('cloud-1', {
      ...harness.profiles.get('cloud-1')!,
      version: harness.profiles.get('cloud-1')!.version + 1,
      roles: [{ ...cloud1Role, executionDeviceId: 'cloud-2' }],
    })
    harness.profiles.set('cloud-2', {
      ...harness.profiles.get('cloud-2')!,
      version: harness.profiles.get('cloud-2')!.version + 1,
      roles: [{ ...cloud1Role, executionDeviceId: 'cloud-2', prompt: '在 cloud-2 更新后的提示词' }],
    })
    await harness.updateDefinitions(harness.getAccount().revision, [
      { roleId: '@primary', name: '默认助理', prompt: 'Primary duties', executionDeviceId: 'mac' },
      {
        roleId: 'knowledge',
        name: '个人知识助理',
        prompt: '在 cloud-2 更新后的提示词',
        executionDeviceId: 'cloud-2',
      },
    ])

    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal: harness.getPendingProposal()!,
      accept: true,
      devices: harness.devices,
    })

    expect(outcome.movedRoles).toHaveLength(1)
    expect(outcome.movedRoles[0]).toMatchObject({
      id: 'knowledge',
      targetDeviceId: 'cloud-2',
      role: expect.objectContaining({
        id: 'knowledge',
        executionDeviceId: 'cloud-2',
        prompt: '在 cloud-2 更新后的提示词',
      }),
    })
    expect(outcome.saved.roles.find(row => row.id === 'knowledge')).toMatchObject({
      executionDeviceId: 'cloud-2',
      prompt: '在 cloud-2 更新后的提示词',
    })
    expect(harness.getPendingProposal()).toBeNull()
  })

  it('recovers a local primary save crash before checkpoint without re-writing', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-crash-local-primary',
      roleId: null,
      summary: '迁移知识助理并更新主助理提示词',
      status: 'pending',
      baseSettings: structuredClone(source),
      settings: {
        ...source,
        primary: { ...source.primary!, prompt: 'Updated primary prompt' },
        roles: source.roles.map(row => ({ ...row, executionDeviceId: 'cloud-1' })),
      },
    }
    harness.setPendingProposal(proposal)

    const originalTransfer = harness.proposalTransfer.getMockImplementation()!
    let crashAfterLocalPrimary = true
    harness.proposalTransfer.mockImplementation(
      async (userId, deviceId, proposalId, action, leaseId, recovery) => {
        if (
          crashAfterLocalPrimary &&
          action === 'checkpoint' &&
          recovery &&
          !recovery.inFlight &&
          recovery.appliedPrimary
        ) {
          crashAfterLocalPrimary = false
          throw Object.assign(new Error('Crash before local_primary checkpoint'), { code: 'crash' })
        }
        if (!crashAfterLocalPrimary && action === 'release') {
          throw new Error('Process exited before release')
        }
        return originalTransfer(userId, deviceId, proposalId, action, leaseId, recovery)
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
    ).rejects.toMatchObject({ code: 'crash' })

    harness.proposalTransfer.mockImplementation(originalTransfer)
    const crashed = harness.getPendingProposal()!
    expect(crashed.transferRecovery?.inFlight?.kind).toBe('local_primary')
    expect(crashed.transferRecovery?.appliedPrimary).toBe(false)
    harness.setPendingProposal({
      ...crashed,
      transferLease: crashed.transferLease
        ? { ...crashed.transferLease, expiresAt: Date.now() - 1000 }
        : null,
    })

    const reloaded = harness.getPendingProposal()!
    const savesBeforeResume = harness.rawSave.mock.calls.length
    expect(canResumeStandInProposal(reloaded, 'mac', harness.profiles.get('mac')!.version)).toBe(
      true
    )

    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal: reloaded,
      accept: true,
      devices: harness.devices,
    })

    expect(outcome.saved.primary?.prompt).toBe('Updated primary prompt')
    expect(harness.rawSave).toHaveBeenCalledTimes(savesBeforeResume)
    expect(harness.getPendingProposal()).toBeNull()
  })

  it('does not reconcile compensation when source config actually changed alongside the version bump', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-comp-config-changed',
      roleId: 'knowledge',
      summary: '迁移知识助理到云端',
      status: 'pending',
      baseSettings: structuredClone(source),
      settings: {
        ...source,
        roles: source.roles.map(row => ({ ...row, executionDeviceId: 'cloud-1' })),
      },
    }
    harness.setPendingProposal(proposal)

    const originalSave = harness.rawSave.getMockImplementation()!
    let failFirstActivation = true
    harness.rawSave.mockImplementation(
      async (userId, settings, deviceId, transferRoleId, definitionChange, portableTeam) => {
        if (failFirstActivation && deviceId === 'cloud-1' && definitionChange) {
          failFirstActivation = false
          throw Object.assign(new Error('Target activation failed'), { code: 'unavailable' })
        }
        const saved = await originalSave(
          userId,
          settings,
          deviceId,
          transferRoleId,
          definitionChange,
          portableTeam
        )
        // Mutate a real config field on the compensated save (not just version/role.version).
        if (!failFirstActivation && deviceId === 'mac' && saved.version === source.version + 2) {
          const mutated = {
            ...saved,
            roles: saved.roles.map(row => ({ ...row, enabled: false })),
          }
          harness.profiles.set('mac', mutated)
          return structuredClone(mutated)
        }
        return saved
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

    const reloaded = harness.getPendingProposal()!
    expect(reloaded.transferRecovery?.expectedDeviceVersions.mac).toBe(source.version)
    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal: reloaded,
        accept: true,
        devices: harness.devices,
      })
    ).rejects.toMatchObject({ code: 'version_conflict' })
  })

  it('activates a still-disabled staged target role even if another role bumped target profile version past +2', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-staged-target-bumped-by-other-role',
      roleId: 'knowledge',
      summary: '迁移知识助理到 cloud-1',
      status: 'pending',
      baseSettings: structuredClone(source),
      settings: {
        ...source,
        roles: source.roles.map(row => ({ ...row, executionDeviceId: 'cloud-1' })),
      },
    }
    harness.setPendingProposal(proposal)

    const originalSave = harness.rawSave.getMockImplementation()!
    let interruptAtActivation = true
    let blockCompensation = false
    harness.rawSave.mockImplementation(
      async (userId, settings, deviceId, transferRoleId, definitionChange, portableTeam) => {
        if (interruptAtActivation && deviceId === 'cloud-1' && definitionChange) {
          interruptAtActivation = false
          blockCompensation = true
          throw Object.assign(new Error('Target activation interrupted'), { code: 'unavailable' })
        }
        if (blockCompensation && deviceId === 'mac') {
          blockCompensation = false
          throw Object.assign(new Error('Compensation unavailable'), { code: 'unavailable' })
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
    ).rejects.toMatchObject({ code: 'stand_in_role_device_incomplete' })

    // Another unrelated role is saved on cloud-1, bumping target version to targetVersion + 2
    // while `knowledge` is STILL staged as enabled: false.
    const cloud1Staged = harness.profiles.get('cloud-1')!
    expect(cloud1Staged.version).toBe(2)
    expect(cloud1Staged.roles.find(row => row.id === 'knowledge')?.enabled).toBe(false)
    const otherRoleOnCloud = {
      ...newStandInRole('cloud-1', 'other-cloud-role'),
      name: '其他云端助理',
      prompt: '独立处理其他任务',
      enabled: true,
    }
    harness.profiles.set('cloud-1', {
      ...cloud1Staged,
      version: cloud1Staged.version + 1,
      roles: [...cloud1Staged.roles, otherRoleOnCloud],
    })
    expect(harness.profiles.get('cloud-1')!.version).toBe(3)

    harness.rawSave.mockImplementation(originalSave)
    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal: harness.getPendingProposal()!,
      accept: true,
      devices: harness.devices,
    })

    expect(outcome.movedRoles).toHaveLength(1)
    expect(
      harness.profiles.get('cloud-1')!.roles.find(row => row.id === 'knowledge')
    ).toMatchObject({
      id: 'knowledge',
      executionDeviceId: 'cloud-1',
      enabled: true,
    })
    expect(
      harness.profiles.get('cloud-1')!.roles.find(row => row.id === 'other-cloud-role')
    ).toMatchObject({
      id: 'other-cloud-role',
      prompt: '独立处理其他任务',
      enabled: true,
    })
    expect(
      harness.getAccount().definitions.find(entry => entry.roleId === 'knowledge')?.bot.spec
        ?.execution_policy?.environment_id
    ).toBe('cloud-1')
    expect(harness.getPendingProposal()).toBeNull()
  })

  it('repairs missing local-step cloud sync across unrelated cloud revisions without bumping device version and stays retryable after repeated crash', async () => {
    const baseAccount = makeAccount('mac')
    const accountWithPeerRole: PersonalAssistantAccount = {
      ...baseAccount,
      definitions: [
        ...baseAccount.definitions,
        {
          roleId: 'peer',
          team: {
            metadata: { name: 'peer', namespace: 'personal-assistant', displayName: '同伴助理' },
            spec: { collaborationModel: 'solo' },
          },
          bot: {
            metadata: { name: 'peer', namespace: 'personal-assistant' },
            spec: { execution_policy: { mode: 'fixed', environment_id: 'mac' } },
          },
          ghost: { spec: { systemPrompt: 'Peer v1' } },
        },
      ],
    }
    const harness = createMultiDeviceHarness(accountWithPeerRole)
    const macInitial = harness.profiles.get('mac')!
    const peerRole = {
      ...newStandInRole('mac', 'peer'),
      name: '同伴助理',
      prompt: 'Peer v1',
      enabled: true,
    }
    harness.profiles.set('mac', { ...macInitial, roles: [...macInitial.roles, peerRole] })
    const rawMac = harness.profiles.get('mac')!
    const nativeModel = {
      runtime: 'acp',
      provider: 'opencode',
      model_id: 'opencode-test',
      source: 'native',
    } as const
    harness.setPendingProposal({
      id: 'prop-local-cloud-sync-repair',
      roleId: null,
      summary: '迁移知识助理并更新主助理提示词',
      status: 'pending',
      baseSettings: structuredClone(rawMac),
      settings: {
        ...rawMac,
        primary: { ...rawMac.primary!, prompt: 'Primary v2 from proposal', model: nativeModel },
        roles: rawMac.roles.map(row =>
          row.id === 'knowledge' ? { ...row, executionDeviceId: 'cloud-1' } : row
        ),
      },
    })
    const proposal = (await harness.api.proposal(7, 'mac'))!

    // Let knowledge move succeed, let local primary device save succeed, then fail cloud updateDefinitions.
    const originalUpdateDefs = harness.updateDefinitions.getMockImplementation()!
    let failPrimaryCloudSync = true
    harness.updateDefinitions.mockImplementation(async (revision, definitions) => {
      if (
        failPrimaryCloudSync &&
        definitions.find(entry => entry.roleId === '@primary')?.prompt ===
          'Primary v2 from proposal'
      ) {
        failPrimaryCloudSync = false
        throw Object.assign(new Error('Cloud sync 503'), { status: 503 })
      }
      return originalUpdateDefs(revision, definitions)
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
    ).rejects.toMatchObject({ code: 'cloud_definition_save_unconfirmed' })

    harness.updateDefinitions.mockImplementation(originalUpdateDefs)
    const versionAfterLocalPrimary = harness.profiles.get('mac')!.version
    expect(harness.profiles.get('mac')!.primary?.prompt).toBe('Primary v2 from proposal')
    expect(
      harness.getAccount().definitions.find(entry => entry.roleId === '@primary')?.ghost.spec
        .systemPrompt
    ).toBe('Primary duties')

    // Another client makes an UNRELATED cloud edit on `peer`, advancing cloudDefinitionRevision!
    const currentAccount = harness.getAccount()
    await harness.updateDefinitions(currentAccount.revision, [
      { roleId: '@primary', name: '默认助理', prompt: 'Primary duties', executionDeviceId: 'mac' },
      {
        roleId: 'knowledge',
        name: '个人知识助理',
        prompt: '整理个人知识',
        executionDeviceId: 'cloud-1',
      },
      {
        roleId: 'peer',
        name: '同伴助理',
        prompt: 'Peer v2 from another client',
        executionDeviceId: 'mac',
      },
    ])

    // On Retry 1: cloud-only repair succeeds, then simulate ANOTHER crash right before checkpoint!
    const originalTransfer = harness.proposalTransfer.getMockImplementation()!
    let crashAfterCloudRepair = true
    harness.proposalTransfer.mockImplementation(
      async (userId, deviceId, proposalId, action, leaseId, recovery) => {
        if (
          crashAfterCloudRepair &&
          action === 'checkpoint' &&
          recovery &&
          !recovery.inFlight &&
          recovery.appliedPrimary
        ) {
          crashAfterCloudRepair = false
          throw Object.assign(new Error('Crash after cloud-only repair'), { code: 'crash' })
        }
        if (!crashAfterCloudRepair && action === 'release') {
          throw new Error('Process exited before release')
        }
        return originalTransfer(userId, deviceId, proposalId, action, leaseId, recovery)
      }
    )

    const rawSavesBeforeRepair = harness.rawSave.mock.calls.length
    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal: harness.getPendingProposal()!,
        accept: true,
        devices: harness.devices,
      })
    ).rejects.toMatchObject({ code: 'crash' })

    // Device SQLite version MUST NOT have bumped to N+2, and cloud MUST have BOTH primary v2 AND peer v2!
    expect(harness.rawSave).toHaveBeenCalledTimes(rawSavesBeforeRepair)
    expect(harness.profiles.get('mac')!.version).toBe(versionAfterLocalPrimary)
    expect(
      harness.getAccount().definitions.find(entry => entry.roleId === '@primary')?.bot.spec
        ?.model_policy
    ).toEqual({ mode: 'fixed', model: nativeModel })

    expect(
      harness.getAccount().definitions.find(entry => entry.roleId === '@primary')?.ghost.spec
        .systemPrompt
    ).toBe('Primary v2 from proposal')
    expect(
      harness.getAccount().definitions.find(entry => entry.roleId === 'peer')?.ghost.spec
        .systemPrompt
    ).toBe('Peer v2 from another client')

    // Expire lease after the second crash; Retry 2 must still recover cleanly (no permanent version_conflict!).
    harness.proposalTransfer.mockImplementation(originalTransfer)
    const crashedTwice = harness.getPendingProposal()!
    harness.setPendingProposal({
      ...crashedTwice,
      transferLease: crashedTwice.transferLease
        ? { ...crashedTwice.transferLease, expiresAt: Date.now() - 1000 }
        : null,
    })
    const reloaded = harness.getPendingProposal()!
    expect(canResumeStandInProposal(reloaded, 'mac', versionAfterLocalPrimary)).toBe(true)

    const cloudCallsBeforeRetry2 = harness.updateDefinitions.mock.calls.length
    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal: reloaded,
      accept: true,
      devices: harness.devices,
    })

    expect(outcome.saved.primary?.prompt).toBe('Primary v2 from proposal')
    expect(harness.rawSave).toHaveBeenCalledTimes(rawSavesBeforeRepair)
    expect(harness.updateDefinitions).toHaveBeenCalledTimes(cloudCallsBeforeRetry2)
    expect(harness.getPendingProposal()).toBeNull()
  })

  it('rejects local-step cloud recovery when a concurrent same-field cloud edit or device-only workspace edit occurred', async () => {
    const harness = createMultiDeviceHarness()
    const rawMac = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-local-cloud-conflict',
      roleId: null,
      summary: '更新主助理提示词',
      status: 'pending',
      baseSettings: structuredClone(rawMac),
      settings: {
        ...rawMac,
        primary: { ...rawMac.primary!, prompt: 'Primary v2 from proposal' },
        roles: rawMac.roles.map(row => ({ ...row, executionDeviceId: 'cloud-1' })),
      },
    }
    const localPrimaryAfterSave: PersonalStandInSettings = {
      ...rawMac,
      version: rawMac.version + 1,
      primary: { ...rawMac.primary!, prompt: 'Primary v2 from proposal' },
    }
    harness.profiles.set('mac', structuredClone(localPrimaryAfterSave))
    harness.setPendingProposal({
      ...proposal,
      transferRecovery: {
        originalBefore: structuredClone(rawMac),
        expectedDeviceVersions: { mac: rawMac.version },
        movedRoles: { knowledge: { ...rawMac.roles[0], executionDeviceId: 'cloud-1' } },
        appliedPrimary: false,
        appliedLocalRoleIds: [],
        removedLocalRoleIds: [],
        primaryBound: false,
        inFlight: {
          kind: 'local_primary',
          deviceId: 'mac',
          sourceVersion: rawMac.version,
          sourceSnapshot: { ...structuredClone(rawMac), cloudDefinitionRevision: 'rev-1' },
          sourceDeviceSnapshot: structuredClone(rawMac),
          primary: { ...rawMac.primary!, prompt: 'Primary v2 from proposal' },
        },
      },
    })

    // Case 1: Concurrent same-field cloud edit on @primary.prompt -> version_conflict.
    await harness.updateDefinitions('rev-1', [
      {
        roleId: '@primary',
        name: '默认助理',
        prompt: 'Primary v2 from peer client',
        executionDeviceId: 'mac',
      },
      {
        roleId: 'knowledge',
        name: '个人知识助理',
        prompt: '整理个人知识',
        executionDeviceId: 'cloud-1',
      },
    ])
    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal: harness.getPendingProposal()!,
        accept: true,
        devices: harness.devices,
      })
    ).rejects.toMatchObject({ code: 'version_conflict' })

    // Case 2: Device-only workspace edit races between deviceSettingsOnly read (N+1) and full read (N+2) ->
    // single-snapshot check rejects with version_conflict and NEVER overwrites workspace.
    await harness.updateDefinitions('rev-2', [
      { roleId: '@primary', name: '默认助理', prompt: 'Primary duties', executionDeviceId: 'mac' },
      {
        roleId: 'knowledge',
        name: '个人知识助理',
        prompt: '整理个人知识',
        executionDeviceId: 'cloud-1',
      },
    ])
    const originalGet = vi.mocked(harness.rawApi.personalGet).getMockImplementation()!
    let injectWorkspaceEdit = true
    vi.mocked(harness.rawApi.personalGet).mockImplementation(async (userId, deviceId, options) => {
      const result = await originalGet(userId, deviceId, options)
      if (
        injectWorkspaceEdit &&
        deviceId === 'mac' &&
        options?.deviceSettingsOnly &&
        result.version === rawMac.version + 1
      ) {
        injectWorkspaceEdit = false
        harness.profiles.set('mac', {
          ...result,
          version: result.version + 1,
          primary: {
            ...result.primary!,
            workspace: { projectKey: 'fresh-user-workspace', executionMode: 'current_workspace' },
          },
        })
      }
      return result
    })

    const rawSavesBeforeRace = harness.rawSave.mock.calls.length
    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal: harness.getPendingProposal()!,
        accept: true,
        devices: harness.devices,
      })
    ).rejects.toMatchObject({ code: 'version_conflict' })
    expect(harness.rawSave).toHaveBeenCalledTimes(rawSavesBeforeRace)
    expect(harness.profiles.get('mac')!.primary?.workspace).toEqual({
      projectKey: 'fresh-user-workspace',
      executionMode: 'current_workspace',
    })
  })

  it('aborts before any write if the proposal is replaced or rejected during preflight', async () => {
    for (const raceMode of ['replaced', 'rejected'] as const) {
      const harness = createMultiDeviceHarness()
      const source = harness.profiles.get('mac')!
      const proposal: StandInProposal = {
        id: `prop-race-${raceMode}`,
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
      vi.mocked(harness.rawApi.personalGet).mockImplementation(
        async (userId, deviceId, options) => {
          const result = await originalGet(userId, deviceId, options)
          if (!raced && deviceId === 'cloud-1' && options?.deviceSettingsOnly) {
            raced = true
            if (raceMode === 'replaced') {
              harness.setPendingProposal({ ...proposal, id: 'prop-replacement-q' })
            } else {
              harness.setPendingProposal(null)
            }
          }
          return result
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
      ).rejects.toMatchObject({ code: 'stand_in_settings' })

      expect(harness.rawSave).not.toHaveBeenCalled()
      expect(harness.profiles.get('cloud-1')!.roles).toHaveLength(0)
      expect(harness.profiles.get('mac')!.roles[0].executionDeviceId).toBe('mac')
    }
  })

  it('blocks concurrent rejection while an active transfer lease is held', async () => {
    const harness = createMultiDeviceHarness()
    const source = harness.profiles.get('mac')!
    const proposal: StandInProposal = {
      id: 'prop-active-lease-reject',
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

    let concurrentRejectError: unknown
    const originalSave = harness.rawSave.getMockImplementation()!
    let attemptedReject = false
    harness.rawSave.mockImplementation(
      async (userId, settings, deviceId, transferRoleId, definitionChange, portableTeam) => {
        if (!attemptedReject && deviceId === 'cloud-1') {
          attemptedReject = true
          try {
            await resolveStandInProposal({
              api: harness.api,
              userId: 7,
              deviceId: 'mac',
              proposal,
              accept: false,
              devices: harness.devices,
            })
          } catch (error) {
            concurrentRejectError = error
          }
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

    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal,
      accept: true,
      devices: harness.devices,
    })

    expect(concurrentRejectError).toMatchObject({ code: 'stand_in_settings' })
    expect(outcome.movedRoles).toHaveLength(1)
    expect(harness.getPendingProposal()).toBeNull()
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
        proposal: harness.getPendingProposal()!,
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
      proposal: harness.getPendingProposal()!,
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

  it('resumes an interrupted transfer cleanly when cloud definitions include unrelated cloud-only or peer-created roles', async () => {
    const baseAccount = makeAccount('mac')
    const accountWithCloudRole: PersonalAssistantAccount = {
      ...baseAccount,
      definitions: [
        ...baseAccount.definitions,
        {
          roleId: 'welcome-dingtalk-support',
          team: {
            metadata: {
              name: 'welcome-dingtalk-support',
              namespace: 'personal-assistant',
              displayName: '钉钉客服助理',
            },
            spec: { collaborationModel: 'solo' },
          },
          bot: {
            metadata: { name: 'welcome-dingtalk-support', namespace: 'personal-assistant' },
            spec: { execution_policy: { mode: 'fixed', environment_id: 'cloud-1' } },
          },
          ghost: { spec: { systemPrompt: 'Cloud support prompt' } },
        },
      ],
    }
    const harness = createMultiDeviceHarness(accountWithCloudRole)
    const rawMac = harness.profiles.get('mac')!
    const rawCloud = harness.profiles.get('cloud-1')!
    const migrationSource = JSON.stringify(['mac', 7, 'knowledge'])
    const movedKnowledge: StandInRole = {
      ...rawMac.roles[0],
      executionDeviceId: 'cloud-1',
      enabled: true,
    }
    const rawProposal: StandInProposal = {
      id: 'prop-resume-cloud-only-sibling',
      roleId: 'knowledge',
      summary: '迁移知识助理到云端',
      status: 'pending',
      baseSettings: structuredClone(rawMac),
      settings: {
        ...rawMac,
        roles: [movedKnowledge],
      },
      transferRecovery: {
        // Deliberately lacks cloud-only 'welcome-dingtalk-support' and later peer-created roles.
        originalBefore: structuredClone(rawMac),
        expectedDeviceVersions: { mac: rawMac.version },
        movedRoles: {},
        appliedPrimary: false,
        appliedLocalRoleIds: [],
        removedLocalRoleIds: [],
        primaryBound: false,
        inFlight: {
          kind: 'move_role',
          roleId: 'knowledge',
          sourceDeviceId: 'mac',
          sourceVersion: rawMac.version,
          sourceSnapshot: { ...structuredClone(rawMac), cloudDefinitionRevision: 'rev-1' },
          sourceDeviceSnapshot: structuredClone(rawMac),
          targetDeviceId: 'cloud-1',
          targetVersion: rawCloud.version,
          migrationSource,
          hadPreviousOnSource: true,
          sameBackendDevice: false,
          role: movedKnowledge,
          definitionChange: { kind: 'update', roleId: 'knowledge' },
        },
      },
    }
    harness.setPendingProposal(rawProposal)

    // Stage disabled on cloud-1, redirect mac, and add a peer-created role on cloud before resume.
    harness.profiles.set('cloud-1', {
      ...rawCloud,
      version: rawCloud.version + 1,
      roles: [
        {
          ...movedKnowledge,
          migrationSource,
          previousExecutionDevices: ['mac'],
          enabled: false,
        },
      ],
    })
    harness.profiles.set('mac', {
      ...rawMac,
      version: rawMac.version + 1,
      roles: [{ ...rawMac.roles[0], executionDeviceId: 'cloud-1', migrationSource }],
    })
    await harness.updateDefinitions('rev-1', [
      { roleId: '@primary', name: '默认助理', prompt: 'Primary duties', executionDeviceId: 'mac' },
      {
        roleId: 'knowledge',
        name: '个人知识助理',
        prompt: '整理个人知识',
        executionDeviceId: 'mac',
      },
      {
        roleId: 'welcome-dingtalk-support',
        name: '钉钉客服助理',
        prompt: 'Cloud support prompt',
        executionDeviceId: 'cloud-1',
      },
      {
        roleId: 'peer-created-role',
        name: '远端新建助理',
        prompt: 'Peer prompt',
        executionDeviceId: 'cloud-1',
      },
    ])

    const reloadedProposal = (await harness.api.proposal(7, 'mac', 'knowledge'))!
    const outcome = await resolveStandInProposal({
      api: harness.api,
      userId: 7,
      deviceId: 'mac',
      proposal: reloadedProposal,
      accept: true,
      devices: harness.devices,
    })

    expect(outcome.movedRoles).toHaveLength(1)
    expect(outcome.movedRoles[0]).toMatchObject({ id: 'knowledge', targetDeviceId: 'cloud-1' })
    expect(
      harness.profiles.get('cloud-1')!.roles.find(row => row.id === 'knowledge')
    ).toMatchObject({
      executionDeviceId: 'cloud-1',
      enabled: true,
    })
    expect(
      harness.getAccount().definitions.find(entry => entry.roleId === 'knowledge')?.bot.spec
        ?.execution_policy?.environment_id
    ).toBe('cloud-1')
    expect(
      harness.getAccount().definitions.some(entry => entry.roleId === 'peer-created-role')
    ).toBe(true)
    expect(harness.getPendingProposal()).toBeNull()
  })

  it('rejects remote App registrations in preflight before claiming or saving anything', async () => {
    const harness = createMultiDeviceHarness()
    const rawMac = harness.profiles.get('mac')!
    const devicesWithRemoteApp: DeviceInfo[] = [
      ...harness.devices,
      {
        id: 99,
        device_id: 'remote-app-target',
        name: 'Peer Laptop App',
        device_type: 'app',
        status: 'online',
        bind_shell: 'claudecode',
        execution_target_id: 'remote-app-target',
        runtime_features: { remoteTaskAccess: { version: 1, enabled: true } },
      } as DeviceInfo,
    ]
    const roleProposal: StandInProposal = {
      id: 'prop-remote-app-role',
      roleId: 'knowledge',
      summary: '迁移到远端桌面 App',
      status: 'pending',
      baseSettings: structuredClone(rawMac),
      settings: {
        ...rawMac,
        roles: rawMac.roles.map(row =>
          row.id === 'knowledge' ? { ...row, executionDeviceId: 'remote-app-target' } : row
        ),
      },
    }
    harness.setPendingProposal(roleProposal)

    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal: roleProposal,
        accept: true,
        devices: devicesWithRemoteApp,
      })
    ).rejects.toMatchObject({ code: 'remote_control_disabled' })

    const primaryProposal: StandInProposal = {
      id: 'prop-remote-app-primary',
      roleId: null,
      summary: '切换主设备到远端桌面 App',
      status: 'pending',
      baseSettings: structuredClone(rawMac),
      settings: structuredClone(rawMac),
      targetPrimaryDeviceId: 'remote-app-target',
    }
    harness.setPendingProposal(primaryProposal)
    const onBindPrimaryDevice = vi.fn(async () => {})

    await expect(
      resolveStandInProposal({
        api: harness.api,
        userId: 7,
        deviceId: 'mac',
        proposal: primaryProposal,
        accept: true,
        devices: devicesWithRemoteApp,
        onBindPrimaryDevice,
      })
    ).rejects.toMatchObject({ code: 'remote_control_disabled' })

    expect(harness.rawSave).not.toHaveBeenCalled()
    expect(harness.proposalTransfer).not.toHaveBeenCalled()
    expect(onBindPrimaryDevice).not.toHaveBeenCalled()
  })
})
