import { describe, expect, it } from 'vitest'
import {
  newStandInRole,
  roleIncludesProject,
  type PersonalStandInSettings,
  type StandInProjectRef,
} from '@/api/personalStandIn'
import type { PersonalAssistantAccount } from '@/api/personalAssistantAccount'
import type { DeviceInfo } from '@/types/api'
import {
  applyProjectToggleToSettings,
  buildProjectStandInAssistants,
} from './standInPopoverSettingsResource'

const cloudProject: StandInProjectRef = { id: 'proj-1', store: 'cloud' }
const localProject: StandInProjectRef = { id: 'local-1', store: 'local' }

function makeDevice(deviceId: string, status: DeviceInfo['status'] = 'online'): DeviceInfo {
  return {
    device_id: deviceId,
    name: deviceId,
    device_type: deviceId === 'local-dev' ? 'local' : 'cloud',
    status,
  } as DeviceInfo
}

function makeAccount(
  definitions: Array<{ roleId: string; name: string; prompt?: string; deviceId?: string }>,
  retiredRoleIds: string[] = []
): PersonalAssistantAccount {
  return {
    revision: 'rev-1',
    retiredRoleIds,
    defaultBotRef: { name: 'primary-bot', namespace: 'default' },
    definitions: definitions.map(item => ({
      roleId: item.roleId,
      bot: {
        metadata: { name: `bot-${item.roleId}`, namespace: 'default', displayName: item.name },
        spec: item.deviceId
          ? { execution_policy: { mode: 'device', environment_id: item.deviceId } }
          : undefined,
      },
      ghost: { spec: { systemPrompt: item.prompt ?? '' } },
    })),
  }
}

describe('project stand-in assistants model', () => {
  it('includes the default primary assistant when an account has no added roles', () => {
    const localProfile: PersonalStandInSettings = {
      userId: 7,
      executionDeviceId: 'local-dev',
      version: 1,
      primary: {
        enabled: true,
        prompt: '',
        preferences: '',
        collaboration: {
          enabled: true,
          allProjects: false,
          projects: [cloudProject],
          excludedProjects: [],
          tags: [],
        },
      },
      roles: [],
    }

    const assistants = buildProjectStandInAssistants({
      projectRef: cloudProject,
      localDeviceId: 'local-dev',
      primaryDeviceId: 'local-dev',
      account: makeAccount([{ roleId: '@primary', name: '默认助理', deviceId: 'local-dev' }]),
      profilesByDevice: new Map([['local-dev', localProfile]]),
      devices: [makeDevice('local-dev')],
      userId: 7,
    })

    expect(assistants).toHaveLength(1)
    expect(assistants[0]).toMatchObject({
      id: '@primary',
      isPrimary: true,
      deviceId: 'local-dev',
      enabledForProject: true,
      reachable: true,
    })
  })

  it('merges primary and added assistants across local and cloud devices while excluding retired roles', () => {
    const cloudRole = {
      ...newStandInRole('cloud-dev', 'reviewer'),
      name: 'Old Name',
      enabled: true,
      collaboration: {
        enabled: true,
        allProjects: false,
        projects: [cloudProject],
        excludedProjects: [],
        tags: [],
      },
    }
    const localRole = {
      ...newStandInRole('local-dev', 'docs'),
      name: 'Docs',
      enabled: false,
    }
    const retiredRole = {
      ...newStandInRole('local-dev', 'retired-1'),
      name: 'Deleted',
      enabled: true,
    }

    const assistants = buildProjectStandInAssistants({
      projectRef: cloudProject,
      localDeviceId: 'local-dev',
      primaryDeviceId: 'cloud-dev',
      account: makeAccount(
        [
          { roleId: '@primary', name: '默认助理', deviceId: 'cloud-dev' },
          {
            roleId: 'reviewer',
            name: 'Code Reviewer',
            prompt: 'Review PRs',
            deviceId: 'cloud-dev',
          },
          { roleId: 'unmaterialized', name: 'Fresh Role', deviceId: 'cloud-dev' },
        ],
        ['retired-1']
      ),
      profilesByDevice: new Map([
        [
          'cloud-dev',
          {
            userId: 7,
            executionDeviceId: 'cloud-dev',
            version: 2,
            primary: { enabled: true, prompt: '', preferences: '' },
            roles: [cloudRole],
          },
        ],
        [
          'local-dev',
          {
            userId: 7,
            executionDeviceId: 'local-dev',
            version: 1,
            roles: [localRole, retiredRole],
          },
        ],
      ]),
      devices: [makeDevice('local-dev'), makeDevice('cloud-dev')],
      userId: 7,
    })

    expect(
      assistants.map(item => [item.id, item.deviceId, item.name, item.enabledForProject])
    ).toEqual([
      ['@primary', 'cloud-dev', '', false],
      ['reviewer', 'cloud-dev', 'Code Reviewer', true],
      ['unmaterialized', 'cloud-dev', 'Fresh Role', false],
      ['docs', 'local-dev', 'Docs', false],
    ])
  })

  it('marks remote-device assistants unavailable for local projects', () => {
    const assistants = buildProjectStandInAssistants({
      projectRef: localProject,
      localDeviceId: 'local-dev',
      primaryDeviceId: 'cloud-dev',
      account: makeAccount([{ roleId: '@primary', name: '默认助理', deviceId: 'cloud-dev' }]),
      profilesByDevice: new Map([
        [
          'cloud-dev',
          {
            userId: 7,
            executionDeviceId: 'cloud-dev',
            version: 1,
            primary: {
              enabled: true,
              prompt: '',
              preferences: '',
              collaboration: {
                enabled: true,
                allProjects: true,
                projects: [],
                excludedProjects: [],
                tags: [],
              },
            },
            roles: [],
          },
        ],
      ]),
      devices: [makeDevice('local-dev'), makeDevice('cloud-dev')],
      userId: 7,
    })

    expect(assistants[0]).toMatchObject({
      id: '@primary',
      enabledForProject: false,
      localProjectUnavailable: true,
    })
  })

  it('toggles primary and individual roles without disconnecting sibling assistants or other projects', () => {
    const otherProject: StandInProjectRef = { id: 'proj-2', store: 'cloud' }
    const roleA = {
      ...newStandInRole('cloud-dev', 'role-a'),
      name: 'Role A',
      enabled: true,
      collaboration: {
        enabled: true,
        allProjects: true,
        projects: [],
        excludedProjects: [],
        tags: [],
      },
    }
    const roleB = {
      ...newStandInRole('cloud-dev', 'role-b'),
      name: 'Role B',
      enabled: true,
      collaboration: {
        enabled: true,
        allProjects: false,
        projects: [cloudProject, otherProject],
        excludedProjects: [],
        tags: [],
      },
    }
    const base: PersonalStandInSettings = {
      userId: 7,
      executionDeviceId: 'cloud-dev',
      version: 3,
      primary: { enabled: true, prompt: 'be concise', preferences: '' },
      roles: [roleA, roleB],
    }

    const withPrimary = applyProjectToggleToSettings(
      base,
      { id: '@primary', isPrimary: true, deviceId: 'cloud-dev', name: '', prompt: 'be concise' },
      cloudProject,
      true
    )
    expect(
      roleIncludesProject({ collaboration: withPrimary.primary!.collaboration! }, cloudProject)
    ).toBe(true)
    expect(withPrimary.primary?.collaboration?.allProjects).toBe(false)

    const primaryOff = applyProjectToggleToSettings(
      withPrimary,
      { id: '@primary', isPrimary: true, deviceId: 'cloud-dev', name: '', prompt: 'be concise' },
      cloudProject,
      false
    )
    expect(
      roleIncludesProject({ collaboration: primaryOff.primary!.collaboration! }, cloudProject)
    ).toBe(false)

    // Disconnecting roleA excludes only cloudProject while leaving roleB and otherProject untouched.
    const roleAOff = applyProjectToggleToSettings(
      base,
      { id: 'role-a', isPrimary: false, deviceId: 'cloud-dev', name: 'Role A', prompt: '' },
      cloudProject,
      false
    )
    const nextA = roleAOff.roles.find(item => item.id === 'role-a')!
    const nextB = roleAOff.roles.find(item => item.id === 'role-b')!
    expect(roleIncludesProject(nextA, cloudProject)).toBe(false)
    expect(roleIncludesProject(nextA, otherProject)).toBe(true)
    expect(roleIncludesProject(nextB, cloudProject)).toBe(true)

    // Enabling a cloud-defined role not yet materialized on the device materializes only this project.
    const materialized = applyProjectToggleToSettings(
      base,
      {
        id: 'cloud-new',
        isPrimary: false,
        deviceId: 'cloud-dev',
        name: 'Cloud New',
        prompt: 'help',
      },
      cloudProject,
      true
    )
    const created = materialized.roles.find(item => item.id === 'cloud-new')!
    expect(created.enabled).toBe(true)
    expect(created.collaboration.allProjects).toBe(false)
    expect(created.collaboration.projects).toEqual([cloudProject])
  })

  it('canonicalizes device aliases across account definitions and profiles without duplicating assistants', () => {
    const devices: DeviceInfo[] = [
      {
        ...makeDevice('local-dev'),
        runtime_instance_id: 'rt-local',
      } as DeviceInfo,
      {
        ...makeDevice('cloud-dev'),
        runtime_instance_id: 'rt-cloud',
      } as DeviceInfo,
    ]
    const cloudRole = {
      ...newStandInRole('rt-cloud', 'reviewer'),
      name: 'Cloud Reviewer',
      enabled: true,
      collaboration: {
        enabled: true,
        allProjects: false,
        projects: [cloudProject],
        excludedProjects: [],
        tags: [],
      },
    }
    const localRedirect = {
      ...newStandInRole('rt-cloud', 'reviewer'),
      name: 'Stale Local Redirect',
      enabled: false,
    }
    const localDocs = {
      ...newStandInRole('local-device', 'docs'),
      name: 'Local Docs',
      enabled: true,
      collaboration: {
        enabled: true,
        allProjects: false,
        projects: [cloudProject],
        excludedProjects: [],
        tags: [],
      },
    }

    const assistants = buildProjectStandInAssistants({
      projectRef: cloudProject,
      localDeviceId: 'local-dev',
      primaryDeviceId: 'local-device',
      account: makeAccount([
        { roleId: '@primary', name: '默认助理', deviceId: 'local-device' },
        { roleId: 'reviewer', name: 'Cloud Reviewer', deviceId: 'rt-cloud' },
      ]),
      profilesByDevice: new Map([
        [
          'rt-local',
          {
            userId: 7,
            executionDeviceId: 'local-dev',
            version: 1,
            primary: { enabled: true, prompt: '', preferences: '' },
            roles: [localRedirect, localDocs],
          },
        ],
        [
          'rt-cloud',
          {
            userId: 7,
            executionDeviceId: 'cloud-dev',
            version: 2,
            roles: [cloudRole],
          },
        ],
      ]),
      devices,
      userId: 7,
    })

    expect(
      assistants.map(item => [item.id, item.deviceId, item.reachable, item.enabledForProject])
    ).toEqual([
      ['@primary', 'local-dev', true, false],
      ['reviewer', 'cloud-dev', true, true],
      ['docs', 'local-dev', true, true],
    ])
  })

  it('marks redirected profile roles unreachable when the target device profile failed to load', () => {
    const redirectedRole = {
      ...newStandInRole('cloud-dev', 'remote-only'),
      name: 'Remote Only',
      enabled: true,
      collaboration: {
        enabled: true,
        allProjects: true,
        projects: [],
        excludedProjects: [],
        tags: [],
      },
    }

    const assistants = buildProjectStandInAssistants({
      projectRef: cloudProject,
      localDeviceId: 'local-dev',
      primaryDeviceId: 'local-dev',
      account: null,
      profilesByDevice: new Map([
        [
          'local-dev',
          {
            userId: 7,
            executionDeviceId: 'local-dev',
            version: 1,
            primary: { enabled: true, prompt: '', preferences: '' },
            roles: [redirectedRole],
          },
        ],
      ]),
      devices: [makeDevice('local-dev'), makeDevice('cloud-dev', 'offline')],
      userId: 7,
    })

    const remote = assistants.find(item => item.id === 'remote-only')
    expect(remote).toMatchObject({
      id: 'remote-only',
      deviceId: 'cloud-dev',
      name: 'Remote Only',
      reachable: false,
      enabledForProject: false,
    })
  })

  it('treats assistants on devices with an active account stop intent as stopped and disabled', () => {
    const account: PersonalAssistantAccount = {
      ...makeAccount([{ roleId: '@primary', name: '默认助理', deviceId: 'cloud-dev' }]),
      stopIntents: [{ deviceId: 'cloud-dev', generation: 2 }],
    }
    const assistants = buildProjectStandInAssistants({
      projectRef: cloudProject,
      localDeviceId: 'local-dev',
      primaryDeviceId: 'cloud-dev',
      account,
      profilesByDevice: new Map([
        [
          'cloud-dev',
          {
            userId: 7,
            executionDeviceId: 'cloud-dev',
            version: 1,
            primary: {
              enabled: true,
              prompt: '',
              preferences: '',
              collaboration: {
                enabled: true,
                allProjects: true,
                projects: [],
                excludedProjects: [],
                tags: [],
              },
            },
            roles: [],
          },
        ],
      ]),
      devices: [makeDevice('local-dev'), makeDevice('cloud-dev')],
      userId: 7,
    })

    expect(assistants[0]).toMatchObject({
      id: '@primary',
      stopped: true,
      reachable: false,
      enabledForProject: false,
    })
  })
})
