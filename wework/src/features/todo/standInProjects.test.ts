import { describe, expect, it, vi } from 'vitest'
import {
  createPersonalAssistantAccountApi,
  publishPersonalAssistantAccount,
  subscribePersonalAssistantAccount,
  type PersonalAssistantAccount,
} from '@/api/personalAssistantAccount'
import type { HttpClient } from '@/api/http'
import { standInProjectTags } from '@/api/personalStandIn'
import type { StandInProjectSettings } from '@/api/standIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { DeviceInfo } from '@/types/api'
import { updateProjectSource, type ProjectSource } from './standInProjects'
import { createStandInProjectsStore, isStandInProjectAutomatic } from './standInProjectsStore'

const first = { id: 'shared', store: 'cloud' } as const
const second = { id: 'shared', store: 'local' } as const
const legacySource: ProjectSource = {
  enabled: true,
  allProjects: false,
  projects: [first],
  excludedProjects: [],
  tags: ['legacy'],
}

describe('project receive range tags', () => {
  it('keeps the legacy filter on the original project and leaves new ranges unfiltered', () => {
    const draft = updateProjectSource(legacySource, {
      projects: [first, second],
      includeIndependentIssues: true,
      includeParticipatingIssues: true,
    })

    expect(standInProjectTags(draft, first)).toEqual(['legacy'])
    expect(standInProjectTags(draft, second)).toEqual([])
    expect(draft.tagFilters).toEqual({ independent: [], participating: [] })
  })

  it('keeps a selected project filter when expanding to all projects', () => {
    const expanded = updateProjectSource(legacySource, { allProjects: true, projects: [] })

    expect(standInProjectTags(expanded, first)).toEqual(['legacy'])
    expect(standInProjectTags(expanded, second)).toEqual([])
  })

  it('clears a removed project filter without changing another project filter', () => {
    const saved = {
      ...legacySource,
      projects: [first, second],
      projectTagFilters: [
        { ...first, tags: ['first'] },
        { ...second, tags: ['second'] },
      ],
    }
    const removed = updateProjectSource(saved, { projects: [second] })
    const readded = updateProjectSource(removed, { projects: [first, second] })

    expect(standInProjectTags(readded, first)).toEqual([])
    expect(standInProjectTags(readded, second)).toEqual(['second'])
  })

  it('restores legacy settings when optional comment modes and the independent trigger return to their defaults', () => {
    const configured = updateProjectSource(
      legacySource,
      { projectCommentMode: 'all', independentTrigger: 'mention' },
      legacySource
    )
    expect(configured.projectCommentMode).toBe('all')
    expect(configured.independentTrigger).toBe('mention')
    expect(
      updateProjectSource(
        configured,
        { projectCommentMode: 'off', independentTrigger: 'assignment' },
        legacySource
      )
    ).toBe(legacySource)
  })
})

function makeAccount(
  definitions: Array<{ roleId: string; executionDeviceId?: string }>,
  options?: { retiredRoleIds?: string[]; stopDevices?: string[] }
): PersonalAssistantAccount {
  return {
    revision: 'rev-1',
    defaultTeamRef: { name: 'primary', namespace: 'personal-assistant' },
    retiredRoleIds: options?.retiredRoleIds ?? [],
    stopIntents: options?.stopDevices?.map(deviceId => ({ deviceId, requestId: 'stop-1' })),
    definitions: definitions.map(({ roleId, executionDeviceId }) => ({
      roleId,
      team: {
        metadata: { name: roleId, namespace: 'personal-assistant' },
        spec: { collaborationModel: 'route', members: [] },
      },
      bot: {
        metadata: { name: roleId, namespace: 'personal-assistant' },
        spec: executionDeviceId
          ? { execution_policy: { mode: 'fixed', environment_id: executionDeviceId } }
          : undefined,
      },
      ghost: { spec: { systemPrompt: '' } },
    })),
  }
}

function projectRow(
  overrides: Partial<StandInProjectSettings> & Pick<StandInProjectSettings, 'projectId'>
): StandInProjectSettings {
  return {
    id: '@primary',
    userId: 7,
    projectStore: 'cloud',
    enabled: true,
    prompt: '',
    executionDeviceId: 'electron-mac',
    version: 1,
    handlingPolicy: { automatic: true, askBeforeAct: true, immediate: false },
    ...overrides,
  }
}

describe('stand-in project badge store', () => {
  const devices: DeviceInfo[] = [
    {
      device_id: 'electron-mac',
      name: 'Mac',
      status: 'online',
      device_type: 'local',
    } as DeviceInfo,
    {
      device_id: 'remote-exec',
      name: 'Remote',
      status: 'online',
      device_type: 'cloud',
    } as DeviceInfo,
  ]

  it('ignores stale enabled projects on superseded local devices and filters manual policies', async () => {
    const list = vi.fn(async (_userId: number, deviceId: string) => {
      if (deviceId === 'electron-mac') {
        return [projectRow({ projectId: 'stale-local-project', executionDeviceId: 'electron-mac' })]
      }
      return [
        projectRow({
          projectId: 'manual-project',
          executionDeviceId: 'remote-exec',
          handlingPolicy: { automatic: false, askBeforeAct: true },
        }),
        projectRow({
          projectId: 'auto-project',
          executionDeviceId: 'remote-exec',
          handlingPolicy: { automatic: true, askBeforeAct: true },
        }),
      ]
    })
    const services = {
      getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'electron-mac' }),
      personalAssistantAccountApi: {
        get: async () => makeAccount([{ roleId: '@primary', executionDeviceId: 'remote-exec' }]),
      },
      standInApi: { list },
    } as unknown as WorkbenchServices

    const store = createStandInProjectsStore(services, 7)
    const unsubscribe = store.subscribe(devices, () => {})
    await vi.waitFor(() => {
      expect(list).toHaveBeenCalledTimes(2)
    })

    expect(list).toHaveBeenCalledWith(7, 'electron-mac')
    expect(list).toHaveBeenCalledWith(7, 'remote-exec')
    const automatic = store
      .getSnapshot()
      .filter(row => row.userId === 7 && isStandInProjectAutomatic(row))
      .map(row => row.projectId)
    expect(automatic).toEqual(['auto-project'])
    unsubscribe()
  })

  it('keeps badges for device-owned secondary roles on the old device after @primary moves', async () => {
    const list = vi.fn(async (_userId: number, deviceId: string) => {
      if (deviceId === 'electron-mac') {
        return [
          projectRow({
            id: '@primary',
            projectId: 'stale-primary-project',
            executionDeviceId: 'electron-mac',
          }),
          projectRow({
            id: 'cloud-moved-role',
            projectId: 'cloud-moved-project',
            executionDeviceId: 'electron-mac',
          }),
          projectRow({
            id: 'redirected-local-role',
            projectId: 'redirected-local-project',
            executionDeviceId: 'remote-exec',
          }),
          projectRow({
            id: 'legacy-secondary',
            projectId: 'legacy-secondary-project',
            executionDeviceId: 'electron-mac',
          }),
        ]
      }
      return []
    })
    const services = {
      getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'electron-mac' }),
      personalAssistantAccountApi: {
        get: async () =>
          makeAccount([
            { roleId: '@primary', executionDeviceId: 'remote-exec' },
            { roleId: 'cloud-moved-role', executionDeviceId: 'remote-exec' },
          ]),
      },
      standInApi: { list },
    } as unknown as WorkbenchServices

    const store = createStandInProjectsStore(services, 7)
    const unsubscribe = store.subscribe(devices, () => {})
    await vi.waitFor(() => {
      expect(store.getSnapshot().map(row => row.projectId)).toEqual(['legacy-secondary-project'])
    })

    publishPersonalAssistantAccount(
      makeAccount(
        [
          { roleId: '@primary', executionDeviceId: 'remote-exec' },
          { roleId: 'cloud-moved-role', executionDeviceId: 'remote-exec' },
        ],
        { retiredRoleIds: ['legacy-secondary'] }
      )
    )
    await vi.waitFor(() => {
      expect(store.getSnapshot()).toEqual([])
    })
    unsubscribe()
  })

  it('authorizes secondary roles per device and clears badges when account moves or stops a device', async () => {
    const list = vi.fn(async (_userId: number, deviceId: string) => {
      if (deviceId === 'electron-mac') {
        return [
          projectRow({
            id: '@primary',
            projectId: 'stale-primary-project',
            executionDeviceId: 'electron-mac',
          }),
          projectRow({
            id: 'reviewer',
            projectId: 'reviewer-project',
            executionDeviceId: 'electron-mac',
          }),
        ]
      }
      return []
    })
    const services = {
      getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'electron-mac' }),
      personalAssistantAccountApi: {
        get: async () =>
          makeAccount([
            { roleId: '@primary', executionDeviceId: 'remote-exec' },
            { roleId: 'reviewer', executionDeviceId: 'electron-mac' },
          ]),
      },
      standInApi: { list },
    } as unknown as WorkbenchServices

    const store = createStandInProjectsStore(services, 7)
    const unsubscribe = store.subscribe(devices, () => {})
    await vi.waitFor(() => {
      expect(store.getSnapshot().map(row => row.projectId)).toEqual(['reviewer-project'])
    })

    publishPersonalAssistantAccount(
      makeAccount(
        [
          { roleId: '@primary', executionDeviceId: 'remote-exec' },
          { roleId: 'reviewer', executionDeviceId: 'electron-mac' },
        ],
        { stopDevices: ['electron-mac'] }
      )
    )
    await vi.waitFor(() => {
      expect(store.getSnapshot()).toEqual([])
    })
    unsubscribe()
  })

  it('revalidates retired roles and removed devices even when replacement list requests fail', async () => {
    let failLists = false
    const list = vi.fn(async (_userId: number, deviceId: string) => {
      if (failLists) throw new Error('temporary list failure')
      if (deviceId === 'electron-mac') {
        return [
          projectRow({
            id: '@primary',
            projectId: 'primary-project',
            executionDeviceId: 'electron-mac',
          }),
          projectRow({
            id: 'reviewer',
            projectId: 'reviewer-project',
            executionDeviceId: 'electron-mac',
          }),
        ]
      }
      return [
        projectRow({
          id: 'cloud-helper',
          projectId: 'cloud-project',
          executionDeviceId: 'remote-exec',
        }),
      ]
    })
    const account = makeAccount([
      { roleId: '@primary', executionDeviceId: 'electron-mac' },
      { roleId: 'reviewer', executionDeviceId: 'electron-mac' },
      { roleId: 'cloud-helper', executionDeviceId: 'remote-exec' },
    ])
    const services = {
      getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'electron-mac' }),
      personalAssistantAccountApi: { get: async () => account },
      standInApi: { list },
    } as unknown as WorkbenchServices

    const store = createStandInProjectsStore(services, 7)
    let unsubscribe = store.subscribe(devices, () => {})
    await vi.waitFor(() => {
      expect(
        store
          .getSnapshot()
          .map(row => row.projectId)
          .sort()
      ).toEqual(['cloud-project', 'primary-project', 'reviewer-project'])
    })

    // Retiring a role on a retained device must clear its row even if the refresh fails.
    failLists = true
    publishPersonalAssistantAccount(
      makeAccount(
        [
          { roleId: '@primary', executionDeviceId: 'electron-mac' },
          { roleId: 'cloud-helper', executionDeviceId: 'remote-exec' },
        ],
        { retiredRoleIds: ['reviewer'] }
      )
    )
    await vi.waitFor(() => {
      expect(
        store
          .getSnapshot()
          .map(row => row.projectId)
          .sort()
      ).toEqual(['cloud-project', 'primary-project'])
    })

    // Reconnecting after a device goes offline must drop its rows even if remaining targets fail.
    unsubscribe()
    unsubscribe = store.subscribe([devices[0]], () => {})
    await vi.waitFor(() => {
      expect(store.getSnapshot().map(row => row.projectId)).toEqual(['primary-project'])
    })
    unsubscribe()
  })

  it('preserves cached account authorization across transient fallback failures', async () => {
    let failAccount = false
    let localBindingActive = false
    const list = vi.fn(async () => [
      projectRow({
        id: '@primary',
        projectId: 'primary-project',
        executionDeviceId: 'electron-mac',
      }),
      projectRow({
        id: 'retired-role',
        projectId: 'retired-project',
        executionDeviceId: 'electron-mac',
      }),
    ])
    const account = makeAccount([{ roleId: '@primary', executionDeviceId: 'electron-mac' }], {
      retiredRoleIds: ['retired-role'],
    })
    const services = {
      getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'electron-mac' }),
      personalAssistantAccountApi: {
        get: async () => {
          if (failAccount) throw new Error('temporary cloud outage')
          return account
        },
      },
      standInApi: {
        list,
        binding: vi.fn(async () =>
          localBindingActive
            ? { status: 'active', target: { deviceId: 'electron-mac', userId: 7 } }
            : { status: 'stopped' }
        ),
      },
    } as unknown as WorkbenchServices

    const store = createStandInProjectsStore(services, 7)
    let unsubscribe = store.subscribe(devices, () => {})
    await vi.waitFor(() => {
      expect(store.getSnapshot().map(row => row.projectId)).toEqual(['primary-project'])
    })

    // First outage with stopped local binding degrades to an empty target set.
    failAccount = true
    localBindingActive = false
    unsubscribe()
    unsubscribe = store.subscribe([devices[0]], () => {})
    await vi.waitFor(() => {
      expect(store.getSnapshot()).toEqual([])
    })

    // Once local binding is active again during continued cloud outage, cached authority
    // must still authorize @primary while keeping retired roles excluded.
    localBindingActive = true
    unsubscribe()
    unsubscribe = store.subscribe(devices, () => {})
    await vi.waitFor(() => {
      expect(store.getSnapshot().map(row => row.projectId)).toEqual(['primary-project'])
    })
    unsubscribe()
  })

  it('keeps published stop and retirement state across concurrent device refreshes', async () => {
    const staleAccount = makeAccount([
      { roleId: '@primary', executionDeviceId: 'electron-mac' },
      { roleId: 'reviewer', executionDeviceId: 'electron-mac' },
    ])
    const list = vi.fn(async (_userId: number, deviceId: string) =>
      deviceId === 'electron-mac'
        ? [
            projectRow({
              id: '@primary',
              projectId: 'primary-project',
              executionDeviceId: 'electron-mac',
            }),
            projectRow({
              id: 'reviewer',
              projectId: 'reviewer-project',
              executionDeviceId: 'electron-mac',
            }),
          ]
        : []
    )
    let gateIdentity: Promise<void> | null = null
    const services = {
      getLocalRuntimeSidebarIdentity: async () => {
        if (gateIdentity) await gateIdentity
        return { deviceId: 'electron-mac' }
      },
      personalAssistantAccountApi: {
        get: vi.fn(async () => staleAccount),
      },
      standInApi: { list },
    } as unknown as WorkbenchServices

    const store = createStandInProjectsStore(services, 7)
    let unsubscribe = store.subscribe(devices, () => {})
    await vi.waitFor(() => {
      expect(
        store
          .getSnapshot()
          .map(row => row.projectId)
          .sort()
      ).toEqual(['primary-project', 'reviewer-project'])
    })

    // Retire a role while identity lookup is pending, then trigger a concurrent device refresh.
    let releaseRetireGate!: () => void
    gateIdentity = new Promise<void>(resolve => {
      releaseRetireGate = resolve
    })
    publishPersonalAssistantAccount(
      makeAccount([{ roleId: '@primary', executionDeviceId: 'electron-mac' }], {
        retiredRoleIds: ['reviewer'],
      })
    )
    unsubscribe()
    unsubscribe = store.subscribe([devices[0]], () => {})
    releaseRetireGate()
    await vi.waitFor(() => {
      expect(store.getSnapshot().map(row => row.projectId)).toEqual(['primary-project'])
    })

    // Stop the device while identity lookup is pending, then trigger an in-place device refresh.
    let releaseStopGate!: () => void
    gateIdentity = new Promise<void>(resolve => {
      releaseStopGate = resolve
    })
    publishPersonalAssistantAccount(
      makeAccount([{ roleId: '@primary', executionDeviceId: 'electron-mac' }], {
        retiredRoleIds: ['reviewer'],
        stopDevices: ['electron-mac'],
      })
    )
    const unsubscribeSecond = store.subscribe(devices, () => {})
    releaseStopGate()
    await vi.waitFor(() => {
      expect(store.getSnapshot()).toEqual([])
    })
    unsubscribeSecond()
    unsubscribe()
  })

  it('does not let a hanging definition update block stop intents or overwrite them', async () => {
    const published: PersonalAssistantAccount[] = []
    const unsubscribe = subscribePersonalAssistantAccount(account => {
      published.push(account)
    })
    let releaseFirst!: () => void
    const firstBlocked = new Promise<void>(resolve => {
      releaseFirst = resolve
    })
    const patchCalls: unknown[] = []
    const api = createPersonalAssistantAccountApi({
      patch: vi.fn(async (_path: string, body: unknown) => {
        patchCalls.push(body)
        if (patchCalls.length === 1) {
          await firstBlocked
          return {
            assistant: makeAccount([{ roleId: '@primary', executionDeviceId: 'remote-exec' }]),
          }
        }
        return {
          assistant: makeAccount([{ roleId: '@primary', executionDeviceId: 'remote-exec' }], {
            stopDevices: ['remote-exec'],
          }),
        }
      }),
    } as unknown as HttpClient)

    const definitionsPromise = api.updateDefinitions('rev-1', [
      { roleId: '@primary', name: 'Primary', prompt: '', executionDeviceId: 'remote-exec' },
    ])
    const stopPromise = api.updateStopIntent('remote-exec', 'mark', 'stop-1')
    const stopped = await stopPromise

    expect(patchCalls).toHaveLength(2)
    expect(patchCalls[1]).toEqual({
      stopIntent: {
        deviceId: 'remote-exec',
        operation: 'mark',
        requestId: 'stop-1',
        expectedRequestId: null,
        expectedVersion: undefined,
      },
    })
    expect(stopped.stopIntents).toEqual([{ deviceId: 'remote-exec', requestId: 'stop-1' }])
    expect(published).toHaveLength(1)
    expect(published[0]?.stopIntents).toEqual([{ deviceId: 'remote-exec', requestId: 'stop-1' }])

    releaseFirst()
    await definitionsPromise
    unsubscribe()

    expect(published).toHaveLength(1)
    expect(published[0]?.stopIntents).toEqual([{ deviceId: 'remote-exec', requestId: 'stop-1' }])
  })
})
