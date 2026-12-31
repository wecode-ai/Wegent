import { createStandInChatDirectory } from '@/features/workbench/standInChatDirectory'
import { createProfileObserver } from '@/api/assistantChatDirectory'
import { WorkspaceTabPortalOwnerContext } from '@/components/topnav/workspaceTabPortalOwnership'
import { WorkspaceTabsSessionContext } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { createWorkspaceTabsSession } from '@/features/workspace-tabs/workspaceTabsSession'
import type { HttpClient } from '@/api/http'
import { createAgentResourceApi } from '@/api/agentResources'
import { captureActivePaneDiagnostics } from '@/components/layout/activePaneDiagnostics'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ReactNode, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import {
  createPersonalAssistantAccountApi,
  publishPersonalAssistantAccount,
  type PersonalAssistantAccount,
} from '@/api/personalAssistantAccount'
import {
  newStandInRole,
  publishPersonalStandIn,
  roleIncludesProject,
  type PersonalStandInSettings,
  type StandInProjectRef,
} from '@/api/personalStandIn'
import {
  CloudConnectionContext,
  type CloudConnectionContextValue,
} from '@/features/cloud-connection/CloudConnectionContext'
import {
  RuntimeTaskLifecycleProvider,
  RuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'
import {
  collectRuntimeTaskReminderItems,
  useRuntimeTaskReminders,
  EMPTY_RUNTIME_TASK_REMINDERS,
} from '@/features/workbench/runtimeTaskReminders'
import {
  StandInDirectoryContext,
  useWindowStandInDirectory,
  useStandInMessageReminders,
} from '@/features/workbench/useStandInMessageReminders'
import { defaultNotificationPreferences } from '@/features/notifications/notificationPreferences'
import { runtimeItem } from '@/features/notifications/standInNotifications.fixtures'
import {
  RuntimeTaskRemindersContext,
  WorkbenchPaneContext,
} from '@/features/workbench/workbenchContexts'
import type { WorkbenchPaneContextValue } from '@/features/workbench/workbenchContextTypes'
import { StandInHandoff, StandInHandoffSession } from './StandInHandoff'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { DeviceInfo } from '@/types/api'
import type { CollaborationProject } from '@wegent/collaboration'
import { StandInOverviewPage } from './StandInOverviewPage'
import { standInOverviewFixture, standInReportFixture } from './StandInOverviewPage.testFixtures'
import { StandInPopover } from './StandInPopover'

vi.mock('@/components/layout/workspace-panels/TemporaryChatPanel', () => ({
  TemporaryChatPanel: ({
    instanceId,
    renderStarter,
    starterOpen,
    draftRequest,
    onValidSubmit,
  }: {
    instanceId?: string
    renderStarter?(composerTarget: HTMLElement | null, visible: boolean): ReactNode
    starterOpen?: boolean
    draftRequest?: { id: number; text: string }
    onValidSubmit?(): void
  }) => (
    <div data-testid="stand-in-conversation" data-instance-id={instanceId}>
      {starterOpen !== false ? renderStarter?.(null, true) : null}
      {draftRequest ? <output data-testid="stand-in-draft-text">{draftRequest.text}</output> : null}
      {onValidSubmit ? (
        <button type="button" data-testid="stand-in-direct-submit" onClick={onValidSubmit}>
          Submit
        </button>
      ) : null}
    </div>
  ),
}))

const connectedCloud: CloudConnectionContextValue = {
  status: 'connected',
  isConnected: true,
  backendUrl: 'https://cloud.example/api',
  user: { id: 7, user_name: 'tester' },
  error: null,
  lastCheckedAt: null,
  connect: vi.fn(),
  disconnect: vi.fn(),
  refresh: vi.fn(),
  authorize: vi.fn(),
} as unknown as CloudConnectionContextValue

function renderConnected(node: ReactNode) {
  return render(
    <CloudConnectionContext.Provider value={connectedCloud}>{node}</CloudConnectionContext.Provider>
  )
}

function makeDevice(
  deviceId: string,
  deviceType: 'local' | 'cloud',
  options?: { status?: DeviceInfo['status']; runtimeInstanceId?: string; name?: string }
): DeviceInfo {
  return {
    device_id: deviceId,
    name: options?.name ?? deviceId,
    device_type: deviceType,
    status: options?.status ?? 'online',
    runtime_instance_id: options?.runtimeInstanceId,
  } as DeviceInfo
}

function makeAccount(
  definitions: Array<{ roleId: string; name: string; prompt?: string; deviceId?: string }>
): PersonalAssistantAccount {
  return {
    revision: 'rev-1',
    retiredRoleIds: [],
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

const cloudProject = {
  id: 'proj-1',
  name: 'Shared Project',
  project_store: 'backend',
} as CollaborationProject

const localProject = {
  id: 'local-proj-1',
  name: 'Local Project',
  project_store: 'local',
} as CollaborationProject

describe('StandInPopover integration', () => {
  it('shows an empty state and leaves assistant creation available', async () => {
    const user = userEvent.setup()
    const devices: DeviceInfo[] = []
    const onCreateAssistant = vi.fn()
    const services = {
      getLocalRuntimeSidebarIdentity: async () => null,
      personalAssistantAccountApi: { get: async () => null },
      standInApi: { personalGet: vi.fn(), personalSave: vi.fn() },
    } as unknown as WorkbenchServices
    renderConnected(
      <StandInPopover
        project={cloudProject}
        devices={devices}
        services={services}
        userId={7}
        onCreateAssistant={onCreateAssistant}
      />
    )

    await user.click(screen.getByTestId('stand-in-open'))
    expect(await screen.findByText('暂无可用于此项目的已有助理。')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
    await user.click(screen.getByTestId('stand-in-project-create'))
    expect(onCreateAssistant).toHaveBeenCalledOnce()
  })

  it('uses a scoped account publication without losing executor updates from a superseded read', async () => {
    const user = userEvent.setup()
    const devices: DeviceInfo[] = []
    const primary = { roleId: '@primary', name: 'Default', deviceId: 'local-dev' }
    const olderRead = Promise.withResolvers<PersonalStandInSettings>()
    const currentRead = Promise.withResolvers<PersonalStandInSettings>()
    const olderReadStarted = Promise.withResolvers<void>()
    const currentReadStarted = Promise.withResolvers<void>()
    let accountPublished = false
    const accountApi = { get: vi.fn(async () => makeAccount([primary])) }
    const profile: PersonalStandInSettings = {
      userId: 7,
      executionDeviceId: 'local-dev',
      version: 1,
      roles: [],
    }
    const services = {
      getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'local-dev' }),
      personalAssistantAccountApi: accountApi,
      standInApi: {
        personalGet: async (_userId: number, executionDeviceId: string) => {
          if (executionDeviceId !== 'local-dev') return { ...profile, executionDeviceId }
          if (accountPublished) {
            currentReadStarted.resolve()
            return currentRead.promise
          }
          olderReadStarted.resolve()
          return olderRead.promise
        },
        personalSave: vi.fn(),
      },
    } as unknown as WorkbenchServices
    renderConnected(
      <StandInPopover project={cloudProject} devices={devices} services={services} userId={7} />
    )

    await user.click(screen.getByTestId('stand-in-open'))
    await olderReadStarted.promise
    expect(await screen.findByRole('status')).toBeVisible()
    accountPublished = true
    await act(async () => {
      publishPersonalAssistantAccount(
        {
          ...makeAccount([
            primary,
            { roleId: 'new-role', name: 'New account assistant', deviceId: 'new-cloud-dev' },
          ]),
          revision: 'rev-2',
        },
        accountApi
      )
      await currentReadStarted.promise
    })
    await act(async () => {
      publishPersonalStandIn({
        ...profile,
        version: 2,
        primary: {
          enabled: true,
          prompt: '',
          preferences: '',
          collaboration: {
            enabled: true,
            allProjects: false,
            projects: [{ id: 'proj-1', store: 'cloud' }],
            excludedProjects: [],
            tags: [],
          },
        },
      })
      olderRead.resolve(profile)
    })
    await act(async () => currentRead.resolve(profile))

    expect(await screen.findByRole('switch', { name: 'New account assistant' })).toBeEnabled()
    expect(screen.getByTestId('stand-in-project-assistant-new-role')).toHaveTextContent(
      'new-cloud-dev'
    )
    expect(screen.getByTestId('stand-in-project-toggle-@primary')).toHaveAttribute(
      'aria-checked',
      'true'
    )
    await act(async () => {
      publishPersonalAssistantAccount(
        makeAccount([primary, { roleId: 'foreign', name: 'Foreign assistant' }]),
        { get: vi.fn() }
      )
    })
    expect(screen.queryByRole('switch', { name: 'Foreign assistant' })).not.toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'New account assistant' })).toBeEnabled()
  })

  it('toggles assistants across canonicalized cloud and local devices and updates header state', async () => {
    const user = userEvent.setup()
    const devices: DeviceInfo[] = [
      makeDevice('local-dev', 'local', { runtimeInstanceId: 'rt-local', name: 'My Mac' }),
      makeDevice('cloud-dev', 'cloud', { runtimeInstanceId: 'rt-cloud', name: 'Cloud Box' }),
    ]
    const profiles = new Map<string, PersonalStandInSettings>([
      [
        'cloud-dev',
        {
          userId: 7,
          executionDeviceId: 'cloud-dev',
          version: 1,
          primary: { enabled: true, prompt: 'Primary prompt', preferences: '' },
          roles: [],
        },
      ],
      [
        'local-dev',
        {
          userId: 7,
          executionDeviceId: 'local-dev',
          version: 1,
          roles: [
            {
              ...newStandInRole('local-device', 'local-helper'),
              name: 'Local Helper',
              enabled: false,
            },
          ],
        },
      ],
    ])

    const personalGet = vi.fn(async (_userId: number, deviceId?: string) => {
      const target = deviceId ?? 'local-dev'
      const found = profiles.get(target)
      if (!found) throw new Error(`Missing profile for ${target}`)
      return structuredClone(found)
    })
    const personalSave = vi.fn(
      async (_userId: number, next: PersonalStandInSettings, deviceId?: string) => {
        const target = deviceId ?? next.executionDeviceId
        const saved = { ...structuredClone(next), version: next.version + 1 }
        profiles.set(target, saved)
        publishPersonalStandIn(saved)
        return saved
      }
    )
    const services = {
      getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'local-dev' }),
      personalAssistantAccountApi: {
        get: vi.fn(async () =>
          makeAccount([
            { roleId: '@primary', name: 'Default', deviceId: 'rt-cloud' },
            { roleId: 'local-helper', name: 'Local Helper', deviceId: 'local-device' },
          ])
        ),
      },
      standInApi: {
        personalGet,
        personalSave,
        binding: vi.fn(async () => ({ version: 0, status: 'unbound', target: null })),
      },
    } as unknown as WorkbenchServices

    const onOpenPersonalSettings = vi.fn()
    const onCreateAssistant = vi.fn()

    renderConnected(
      <StandInPopover
        project={cloudProject}
        devices={devices}
        services={services}
        userId={7}
        onOpenPersonalSettings={onOpenPersonalSettings}
        onCreateAssistant={onCreateAssistant}
      />
    )

    expect(screen.queryByTestId('stand-in-enabled')).not.toBeInTheDocument()

    await user.click(screen.getByTestId('stand-in-open'))
    const primaryToggle = await screen.findByTestId('stand-in-project-toggle-@primary')
    const localToggle = await screen.findByTestId('stand-in-project-toggle-local-helper')

    expect(screen.getAllByRole('switch')).toHaveLength(2)
    expect(primaryToggle).toBeEnabled()
    expect(primaryToggle).toHaveAttribute('aria-checked', 'false')
    expect(localToggle).toBeEnabled()
    expect(localToggle).toHaveAttribute('aria-checked', 'false')

    await user.click(primaryToggle)
    await waitFor(() => expect(primaryToggle).toHaveAttribute('aria-checked', 'true'))
    expect(screen.getByTestId('stand-in-enabled')).toBeInTheDocument()
    expect(personalSave).toHaveBeenCalledTimes(1)
    expect(personalSave.mock.calls[0]?.[2]).toBe('cloud-dev')
    expect(
      roleIncludesProject(
        { collaboration: profiles.get('cloud-dev')!.primary!.collaboration! },
        { id: 'proj-1', store: 'cloud' }
      )
    ).toBe(true)

    await user.click(localToggle)
    await waitFor(() => expect(localToggle).toHaveAttribute('aria-checked', 'true'))
    expect(personalSave).toHaveBeenCalledTimes(2)
    expect(personalSave.mock.calls[1]?.[2]).toBe('local-dev')
    expect(
      roleIncludesProject(profiles.get('local-dev')!.roles[0]!, { id: 'proj-1', store: 'cloud' })
    ).toBe(true)

    await user.click(primaryToggle)
    await waitFor(() => expect(primaryToggle).toHaveAttribute('aria-checked', 'false'))
    expect(localToggle).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('stand-in-enabled')).toBeInTheDocument()

    await user.click(screen.getByTestId('stand-in-project-settings-@primary'))
    expect(onOpenPersonalSettings).toHaveBeenCalledWith('@primary', 'cloud-dev')
    expect(screen.queryByTestId('stand-in-dialog')).not.toBeInTheDocument()

    await user.click(screen.getByTestId('stand-in-open'))
    await user.click(await screen.findByTestId('stand-in-project-create'))
    expect(onCreateAssistant).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('stand-in-dialog')).not.toBeInTheDocument()
  })

  it('disables remote assistants for local projects while allowing local assistants to toggle', async () => {
    const user = userEvent.setup()
    const devices: DeviceInfo[] = [
      makeDevice('local-dev', 'local', { name: 'My Mac' }),
      makeDevice('cloud-dev', 'cloud', { name: 'Cloud Box' }),
    ]
    const profiles = new Map<string, PersonalStandInSettings>([
      [
        'cloud-dev',
        {
          userId: 7,
          executionDeviceId: 'cloud-dev',
          version: 1,
          primary: { enabled: true, prompt: '', preferences: '' },
          roles: [],
        },
      ],
      [
        'local-dev',
        {
          userId: 7,
          executionDeviceId: 'local-dev',
          version: 1,
          roles: [{ ...newStandInRole('local-dev', 'local-helper'), name: 'Local Helper' }],
        },
      ],
    ])
    const services = {
      getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'local-dev' }),
      personalAssistantAccountApi: {
        get: vi.fn(async () =>
          makeAccount([
            { roleId: '@primary', name: 'Default', deviceId: 'cloud-dev' },
            { roleId: 'local-helper', name: 'Local Helper', deviceId: 'local-dev' },
          ])
        ),
      },
      standInApi: {
        personalGet: vi.fn(async (_u: number, d?: string) => structuredClone(profiles.get(d!)!)),
        personalSave: vi.fn(async (_u: number, next: PersonalStandInSettings, d?: string) => {
          profiles.set(d!, structuredClone(next))
          publishPersonalStandIn(next)
          return next
        }),
        binding: vi.fn(async () => ({ version: 0, status: 'unbound', target: null })),
      },
    } as unknown as WorkbenchServices

    renderConnected(
      <StandInPopover project={localProject} devices={devices} services={services} userId={7} />
    )

    await user.click(screen.getByTestId('stand-in-open'))
    const primaryToggle = await screen.findByTestId('stand-in-project-toggle-@primary')
    const localToggle = await screen.findByTestId('stand-in-project-toggle-local-helper')

    expect(primaryToggle).toBeDisabled()
    expect(localToggle).toBeEnabled()
  })

  it('surfaces partial device read failures with a retry action and recovers on reload', async () => {
    const user = userEvent.setup()
    const devices: DeviceInfo[] = [
      makeDevice('local-dev', 'local', { name: 'My Mac' }),
      makeDevice('cloud-dev', 'cloud', { name: 'Cloud Box' }),
    ]
    let failCloud = true
    const cloudRef: StandInProjectRef = { id: 'proj-1', store: 'cloud' }
    const localProfile: PersonalStandInSettings = {
      userId: 7,
      executionDeviceId: 'local-dev',
      version: 1,
      primary: { enabled: true, prompt: '', preferences: '' },
      roles: [],
    }
    const cloudProfile: PersonalStandInSettings = {
      userId: 7,
      executionDeviceId: 'cloud-dev',
      version: 1,
      roles: [
        {
          ...newStandInRole('cloud-dev', 'cloud-reviewer'),
          name: 'Cloud Reviewer',
          enabled: true,
          collaboration: {
            enabled: true,
            allProjects: false,
            projects: [cloudRef],
            excludedProjects: [],
            tags: [],
          },
        },
      ],
    }

    const services = {
      getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'local-dev' }),
      personalAssistantAccountApi: {
        get: vi.fn(async () =>
          makeAccount([
            { roleId: '@primary', name: 'Default', deviceId: 'local-dev' },
            { roleId: 'cloud-reviewer', name: 'Cloud Reviewer', deviceId: 'cloud-dev' },
          ])
        ),
      },
      standInApi: {
        personalGet: vi.fn(async (_u: number, d?: string) => {
          if (d === 'cloud-dev') {
            if (failCloud) throw new Error('cloud device unavailable')
            return structuredClone(cloudProfile)
          }
          return structuredClone(localProfile)
        }),
        personalSave: vi.fn(),
        binding: vi.fn(async () => ({ version: 0, status: 'unbound', target: null })),
      },
    } as unknown as WorkbenchServices

    renderConnected(
      <StandInPopover project={cloudProject} devices={devices} services={services} userId={7} />
    )

    await user.click(screen.getByTestId('stand-in-open'))

    expect(await screen.findByTestId('stand-in-project-toggle-@primary')).toBeEnabled()
    const cloudToggle = await screen.findByTestId('stand-in-project-toggle-cloud-reviewer')
    expect(cloudToggle).toBeDisabled()
    expect(cloudToggle).toHaveAttribute('aria-checked', 'false')
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    const retry = screen.getByTestId('stand-in-reload')

    failCloud = false
    await user.click(retry)

    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(screen.getByTestId('stand-in-project-toggle-cloud-reviewer')).toBeEnabled()
    expect(screen.getByTestId('stand-in-project-toggle-cloud-reviewer')).toHaveAttribute(
      'aria-checked',
      'true'
    )
    expect(screen.getByTestId('stand-in-enabled')).toBeInTheDocument()
  })

  it('surfaces cloud account read failures even when the local device loads and recovers on reload', async () => {
    const user = userEvent.setup()
    const devices: DeviceInfo[] = [
      makeDevice('local-dev', 'local', { name: 'My Mac' }),
      makeDevice('cloud-dev', 'cloud', { name: 'Cloud Box' }),
    ]
    let failAccount = true
    const services = {
      getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'local-dev' }),
      personalAssistantAccountApi: {
        get: vi.fn(async () => {
          if (failAccount) throw new Error('account api failed')
          return makeAccount([
            { roleId: '@primary', name: 'Default', deviceId: 'local-dev' },
            { roleId: 'cloud-only', name: 'Cloud Only', deviceId: 'cloud-dev' },
          ])
        }),
      },
      standInApi: {
        personalGet: vi.fn(async (_u: number, d?: string) => ({
          userId: 7,
          executionDeviceId: d ?? 'local-dev',
          version: 1,
          primary: { enabled: true, prompt: '', preferences: '' },
          roles: [],
        })),
        personalSave: vi.fn(),
        binding: vi.fn(async () => ({ version: 0, status: 'unbound', target: null })),
      },
    } as unknown as WorkbenchServices

    renderConnected(
      <StandInPopover project={cloudProject} devices={devices} services={services} userId={7} />
    )

    await user.click(screen.getByTestId('stand-in-open'))
    expect(await screen.findByTestId('stand-in-project-toggle-@primary')).toBeEnabled()
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.queryByTestId('stand-in-project-toggle-cloud-only')).not.toBeInTheDocument()

    failAccount = false
    await user.click(screen.getByTestId('stand-in-reload'))

    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(await screen.findByTestId('stand-in-project-toggle-cloud-only')).toBeEnabled()
  })

  it('surfaces total read failure with a retry button and recovers when devices respond', async () => {
    const user = userEvent.setup()
    const devices: DeviceInfo[] = [makeDevice('local-dev', 'local', { name: 'My Mac' })]
    let failAll = true
    const services = {
      getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'local-dev' }),
      personalAssistantAccountApi: {
        get: vi.fn(async () => {
          if (failAll) throw new Error('network down')
          return makeAccount([{ roleId: '@primary', name: 'Default', deviceId: 'local-dev' }])
        }),
      },
      standInApi: {
        personalGet: vi.fn(async () => {
          if (failAll) throw new Error('executor unreachable')
          return {
            userId: 7,
            executionDeviceId: 'local-dev',
            version: 1,
            primary: { enabled: true, prompt: '', preferences: '' },
            roles: [],
          }
        }),
        personalSave: vi.fn(),
        binding: vi.fn(async () => ({ version: 0, status: 'unbound', target: null })),
      },
    } as unknown as WorkbenchServices

    renderConnected(
      <StandInPopover project={cloudProject} devices={devices} services={services} userId={7} />
    )

    await user.click(screen.getByTestId('stand-in-open'))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.queryByTestId('stand-in-project-toggle-@primary')).not.toBeInTheDocument()
    expect(screen.queryByText('暂无可用于此项目的已有助理。')).not.toBeInTheDocument()

    failAll = false
    await user.click(screen.getByTestId('stand-in-reload'))

    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(await screen.findByTestId('stand-in-project-toggle-@primary')).toBeEnabled()
  })

  it('does not cancel an in-flight reload when a live personal stand-in update arrives', async () => {
    const user = userEvent.setup()
    const devices: DeviceInfo[] = [
      makeDevice('local-dev', 'local', { name: 'My Mac' }),
      makeDevice('cloud-dev', 'cloud', { name: 'Cloud Box' }),
    ]
    let failCloud = true
    let deferReload = false
    let reloadAborted = false
    let releaseAccount: ((account: PersonalAssistantAccount) => void) | undefined
    const cloudRef: StandInProjectRef = { id: 'proj-1', store: 'cloud' }

    const services = {
      getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'local-dev' }),
      personalAssistantAccountApi: {
        get: vi.fn(
          (signal?: AbortSignal) =>
            new Promise<PersonalAssistantAccount>((resolve, reject) => {
              signal?.addEventListener('abort', () => {
                reloadAborted = true
                reject(new DOMException('Aborted', 'AbortError'))
              })
              const nextAccount = makeAccount([
                { roleId: '@primary', name: 'Default', deviceId: 'local-dev' },
                ...(failCloud
                  ? [{ roleId: 'cloud-reviewer', name: 'Cloud Reviewer', deviceId: 'cloud-dev' }]
                  : [
                      { roleId: 'cloud-reviewer', name: 'Cloud Reviewer', deviceId: 'cloud-dev' },
                      { roleId: 'discovered-role', name: 'Discovered Role', deviceId: 'cloud-dev' },
                    ]),
              ])
              if (deferReload) releaseAccount = resolve
              else resolve(nextAccount)
            })
        ),
      },
      standInApi: {
        personalGet: vi.fn(async (_u: number, d?: string) => {
          if (d === 'cloud-dev') {
            if (failCloud) throw new Error('cloud device unavailable')
            return {
              userId: 7,
              executionDeviceId: 'cloud-dev',
              version: 2,
              roles: [
                {
                  ...newStandInRole('cloud-dev', 'cloud-reviewer'),
                  name: 'Cloud Reviewer',
                  enabled: true,
                },
                {
                  ...newStandInRole('cloud-dev', 'discovered-role'),
                  name: 'Discovered Role',
                  enabled: true,
                },
              ],
            }
          }
          return {
            userId: 7,
            executionDeviceId: 'local-dev',
            version: 1,
            primary: { enabled: true, prompt: '', preferences: '' },
            roles: [],
          }
        }),
        personalSave: vi.fn(),
        binding: vi.fn(async () => ({ version: 0, status: 'unbound', target: null })),
      },
    } as unknown as WorkbenchServices

    renderConnected(
      <StandInPopover project={cloudProject} devices={devices} services={services} userId={7} />
    )

    await user.click(screen.getByTestId('stand-in-open'))
    expect(await screen.findByRole('alert')).toBeInTheDocument()

    failCloud = false
    deferReload = true
    await user.click(screen.getByTestId('stand-in-reload'))
    await waitFor(() => expect(releaseAccount).toBeDefined())

    // Fire a live update while the full reload is still in flight; it must not abort the reload.
    publishPersonalStandIn({
      userId: 7,
      executionDeviceId: 'local-dev',
      version: 2,
      primary: {
        enabled: true,
        prompt: '',
        preferences: '',
        collaboration: {
          enabled: true,
          allProjects: false,
          projects: [cloudRef],
          excludedProjects: [],
          tags: [],
        },
      },
      roles: [],
    })

    releaseAccount!(
      makeAccount([
        { roleId: '@primary', name: 'Default', deviceId: 'local-dev' },
        { roleId: 'cloud-reviewer', name: 'Cloud Reviewer', deviceId: 'cloud-dev' },
        { roleId: 'discovered-role', name: 'Discovered Role', deviceId: 'cloud-dev' },
      ])
    )

    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(reloadAborted).toBe(false)
    expect(await screen.findByTestId('stand-in-project-toggle-discovered-role')).toBeEnabled()
    expect(screen.getByTestId('stand-in-project-toggle-@primary')).toHaveAttribute(
      'aria-checked',
      'true'
    )
  })
})

it('keeps the edited handoff if the original task cancels before admission', async () => {
  const user = userEvent.setup()
  const item = {
    ...runtimeItem,
    task: {
      ...runtimeItem.task,
      running: false,
      status: 'done',
      runtimeHandle: {
        ...runtimeItem.task.runtimeHandle,
        standInLastRun: [100, 123, 0, 'needs_owner'],
      },
    },
  }
  // A cancelled send returns true when the caller still owns its pane.
  const sendRuntimePaneMessage = vi.fn(async () => true)
  const pane = { sendRuntimePaneMessage } as unknown as WorkbenchPaneContextValue
  renderConnected(
    <WorkbenchPaneContext.Provider value={pane}>
      <StandInHandoffSession>
        <StandInHandoff
          item={item}
          expected={123}
          content="【建议操作】复核 CI | 仅核对本次 CI。"
        />
      </StandInHandoffSession>
    </WorkbenchPaneContext.Provider>
  )
  await user.click(screen.getByRole('button', { name: '复核 CI' }))
  const draft = screen.getByTestId('stand-in-handoff-draft')
  await user.type(draft, '不要合并。')
  expect(sendRuntimePaneMessage).not.toHaveBeenCalled()
  await user.click(screen.getByTestId('stand-in-handoff-submit'))
  expect(sendRuntimePaneMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      address: expect.objectContaining(item.address),
      message: '仅核对本次 CI。不要合并。',
      expectedStandInRun: 123,
    }),
    expect.anything()
  )
  expect(await screen.findByRole('alert')).toHaveTextContent('未能确认提交结果')
  expect(draft).toHaveValue('仅核对本次 CI。不要合并。')
  expect(screen.getByTestId('stand-in-handoff-submit')).toBeEnabled()
})

it('keeps chat mounted and reads earlier runs only for the requested report period', async () => {
  const user = userEvent.setup()
  const { props, reportRuns, services, items } = standInReportFixture()
  const onOpenTask = vi.fn()
  renderConnected(
    <RuntimeTaskLifecycleProvider store={new RuntimeTaskLifecycleStore()}>
      <RuntimeTaskRemindersContext.Provider value={{ ...EMPTY_RUNTIME_TASK_REMINDERS, items }}>
        <StandInOverviewPage
          {...props}
          onOpenTask={onOpenTask}
          services={services}
          devices={[makeDevice('device', 'local')]}
          initialDeviceId="device"
          primaryDeviceId="device"
        />
      </RuntimeTaskRemindersContext.Provider>
    </RuntimeTaskLifecycleProvider>
  )
  const chat = await screen.findByTestId('stand-in-conversation')
  expect(captureActivePaneDiagnostics().deviceId).toBe('device')
  const toggle = await screen.findByTestId('stand-in-report-toggle')
  await user.click(toggle)
  expect(await screen.findByTestId('stand-in-report-row-issue')).toBeInTheDocument()
  expect(captureActivePaneDiagnostics().deviceId).toBeNull()
  expect(screen.getByTestId('stand-in-report-carry')).toHaveTextContent('等待 sifang 回复')
  expect(screen.getByTestId('stand-in-report-filter-all')).toHaveTextContent('2')
  expect(reportRuns).not.toHaveBeenCalled()
  const delegated = screen.getByTestId('stand-in-report-row-issue')
  expect(delegated).toHaveTextContent('AI 处理中 · 代码审查专员')
  await user.click(delegated)
  await user.click(screen.getByTestId('stand-in-report-delegation'))
  expect(onOpenTask).toHaveBeenCalledWith({ deviceId: 'device', taskId: 'review' })
  await user.click(delegated)
  const pickSource = async (source: string) => {
    await user.click(screen.getByTestId('stand-in-report-source'))
    await user.click(await screen.findByTestId('stand-in-report-source-' + source))
  }
  await pickSource('dingtalk')
  expect(screen.getByTestId('stand-in-report-row-ding')).toHaveTextContent('钉钉 · Team chat')
  expect(screen.queryByTestId('stand-in-report-row-issue')).not.toBeInTheDocument()
  expect(screen.getByTestId('stand-in-report-filter-all')).toHaveTextContent('1')
  expect(screen.getByTestId('stand-in-report-filter-completed')).toHaveTextContent('0')
  await user.click(screen.getByTestId('stand-in-report-yesterday'))
  expect(screen.queryByTestId('stand-in-report-carry')).not.toBeInTheDocument()
  expect(screen.getByTestId('stand-in-report-source')).toHaveTextContent('钉钉')
  expect(await screen.findByTestId('stand-in-report-empty')).toHaveTextContent('钉钉')
  await pickSource('collaboration')
  expect(await screen.findByTestId('stand-in-report-row-issue')).toBeInTheDocument()
  expect(screen.getByTestId('stand-in-report-row-awaiting')).toHaveTextContent('等待 sifang 回复')
  expect(reportRuns).toHaveBeenCalledOnce()
  await user.click(toggle)
  expect(screen.queryByTestId('stand-in-report')).not.toBeInTheDocument()
  expect(screen.getByTestId('stand-in-conversation')).toBe(chat)
  await user.click(toggle)
  await user.click(screen.getByTestId('stand-in-overview-role-default'))
  expect(screen.getByTestId('stand-in-report')).toBeInTheDocument()
  expect(screen.queryByTestId('stand-in-report-row-issue')).not.toBeInTheDocument()
})

it('pauses queued assistant directory reads when the last workspace disconnects', async () => {
  const { props } = standInOverviewFixture()
  const store = new RuntimeTaskLifecycleStore('assistant-lookup-queue')
  const devices = Array.from({ length: 10 }, (_, i) => makeDevice('device-' + i, 'cloud'))
  const taskId = 'stand-in-chat-7-role-reviewer'
  const items = devices.map(({ device_id: deviceId }) => ({
    ...runtimeItem,
    key: deviceId + '\0' + taskId,
    address: { deviceId, taskId },
    task: {
      ...runtimeItem.task,
      taskId,
      runtimeHandle: { origin: { type: 'stand_in_identity', userId: 7, standInId: 'reviewer' } },
    },
  }))
  for (const item of items) {
    store.messageReceipts.observe(
      item.key,
      [{ id: 'reply', createdAt: Date.now() + 1, text: 'answer' }],
      false
    )
  }
  const profiles = createProfileObserver()
  const personalGet = vi.fn(async (userId: number, executionDeviceId: string) => {
    const profile = { userId, executionDeviceId, version: 1, roles: [] }
    await Promise.resolve()
    profiles.receive(profile)
    return profile
  })
  props.services.standInApi!.subscribeProfileReads = profiles.subscribe
  props.services.standInApi!.personalGet = personalGet
  const directory = createStandInChatDirectory(
    7,
    props.services.standInApi,
    undefined,
    store.messageReceipts
  )
  const panel = renderHook(
    () =>
      useStandInMessageReminders(
        items,
        store,
        defaultNotificationPreferences,
        devices,
        7,
        props.services
      ),
    {
      wrapper: ({ children }) => (
        <StandInDirectoryContext.Provider value={directory}>
          {children}
        </StandInDirectoryContext.Provider>
      ),
    }
  )
  expect(panel.result.current.standInUnreadCount).toBe(items.length)
  panel.unmount()
  await act(async () => {
    await Promise.all(personalGet.mock.results.map(result => result.value))
  })
  expect(personalGet).toHaveBeenCalledTimes(4)
  const stop = directory.subscribe(() => {})
  await waitFor(() => expect(directory.getSnapshot()).toBe(0))
  stop()
})

it.each(['missing', 'removed', 'unreachable', 'confirmed', 'missing with sibling'])(
  'preserves unread receipts during direct chat discovery (%s)',
  async outcome => {
    const {
      props: { services },
    } = standInOverviewFixture()
    const store = new RuntimeTaskLifecycleStore('assistant-discovery-switch-' + outcome)
    const task = {
      ...runtimeItem.task,
      taskId: 'stand-in-chat-7-primary',
      runtimeHandle: { origin: { type: 'stand_in_identity', userId: 7 } },
    }
    const inventory = {
      projects: [],
      chats: [{ ...runtimeItem.workspace, tasks: [task] }],
      totalTasks: 1,
    }
    store.syncRuntimeWork(inventory)
    const [item] = collectRuntimeTaskReminderItems(inventory)
    store.messageReceipts.observe(
      item.key,
      [{ id: 'reply', createdAt: Date.now() + 1, text: 'answer' }],
      false
    )
    type LookupResult = { success: boolean; task?: typeof task }
    let complete!: (result: LookupResult) => void
    const pending = new Promise<LookupResult>(resolve => {
      complete = resolve
    })
    const read = vi.fn(async () => {
      if (outcome === 'unreachable') throw new Error('Offline')
      return pending
    })
    services.standInApi!.readTask = read
    const owner = renderHook(() => useWindowStandInDirectory(store.messageReceipts, 7, services))
    const wrapper = ({ children }: { children: ReactNode }) => (
      <StandInDirectoryContext.Provider value={owner.result.current}>
        {children}
      </StandInDirectoryContext.Provider>
    )
    const inputs = {
      devices: [makeDevice('device', 'local')],
      userId: 7,
      lifecycleStore: store,
      lifecycleSnapshot: store.getSnapshot(),
      services,
    }
    const original = renderHook(
      () => useRuntimeTaskReminders({ ...inputs, runtimeWork: inventory }),
      { wrapper }
    )
    expect(original.result.current.unreadByView.assistant.count).toBe(1)
    original.unmount()
    const frames: number[] = []
    const nextInventory =
      outcome === 'missing with sibling'
        ? { ...inventory, chats: [{ ...runtimeItem.workspace, deviceId: 'other', tasks: [task] }] }
        : { projects: [], chats: [], totalTasks: 0 }
    const next = renderHook(
      () => {
        const { unreadByView } = useRuntimeTaskReminders({
          ...inputs,
          runtimeWork: nextInventory,
        })
        frames.push(unreadByView.assistant.count)
        return unreadByView.assistant.count
      },
      { wrapper }
    )
    expect(new Set(frames)).toEqual(new Set([1]))
    if (outcome === 'unreachable') {
      vi.useFakeTimers()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(500)
        })
        expect(read).toHaveBeenCalledTimes(2)
        expect(next.result.current).toBe(1)
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000)
        })
        expect(read).toHaveBeenCalledTimes(3)
      } finally {
        warn.mockRestore()
        vi.useRealTimers()
      }
    } else if (outcome === 'removed') {
      act(() => store.remove(item.address))
      expect(next.result.current).toBe(0)
      await act(async () => complete({ success: true, task }))
    } else if (outcome === 'confirmed') {
      await act(async () => complete({ success: true, task }))
      expect(new Set(frames)).toEqual(new Set([1]))
    } else {
      const reads = vi.spyOn(store.messageReceipts, 'unreadCount')
      await act(async () => complete({ success: false }))
      expect(reads).not.toHaveBeenCalled()
      reads.mockRestore()
    }
    expect(next.result.current).toBe(outcome === 'confirmed' ? 1 : 0)
    expect(store.messageReceipts.unreadCount(item.key)).toBe(1)
    next.unmount()
    owner.unmount()
  }
)

it('shows and announces only the current chat count across sessions and device aliases', async () => {
  const { props } = standInOverviewFixture([
    { ...newStandInRole('cloud', 'reviewer'), name: 'Reviewer' },
  ])
  const identity = 'stand-in-chat-7-role-reviewer'
  const current = `${identity}-session-${'a'.repeat(64)}`
  const origin = { type: 'stand_in_identity', userId: 7, standInId: 'reviewer' }
  const task = { taskId: identity, runtime: 'codex', workspacePath: '', title: 'Reviewer' }
  const items = collectRuntimeTaskReminderItems({
    projects: [],
    totalTasks: 3,
    chats: [
      {
        deviceId: 'local',
        available: true,
        workspacePath: '',
        tasks: [{ ...task, runtimeHandle: { origin } }],
      },
      {
        deviceId: 'cloud-runtime',
        available: true,
        workspacePath: '',
        tasks: [
          { ...task, runtimeHandle: { origin, standInIdentityHistorical: true } },
          {
            ...task,
            taskId: current,
            runtimeHandle: {
              origin: { ...origin, runtimeTaskId: current, conversationIdentityTaskId: identity },
            },
          },
        ],
      },
    ],
  })
  const store = new RuntimeTaskLifecycleStore('stand-in-session-badges')
  let deviceId = 'cloud'
  const accountApi = createPersonalAssistantAccountApi({
    get: async () => ({
      assistant: makeAccount([
        { roleId: '@primary', name: 'Primary', deviceId: 'local' },
        { roleId: 'reviewer', name: 'Reviewer', deviceId },
      ]),
    }),
  } as unknown as HttpClient)
  const devices = [
    makeDevice('local', 'local'),
    makeDevice('cloud', 'cloud', { runtimeInstanceId: 'cloud-runtime' }),
  ]
  store.syncDevices(devices)
  const services = { personalAssistantAccountApi: accountApi }
  const windowOwner = renderHook(() =>
    useWindowStandInDirectory(store.messageReceipts, 7, services)
  )
  const wrapper = ({ children }: { children: ReactNode }) => (
    <StandInDirectoryContext.Provider value={windowOwner.result.current}>
      {children}
    </StandInDirectoryContext.Provider>
  )
  const {
    result,
    rerender: changeOwner,
    unmount,
  } = renderHook(
    (userId: number) =>
      useStandInMessageReminders(
        items,
        store,
        defaultNotificationPreferences,
        devices,
        userId,
        services
      ),
    { initialProps: 7, wrapper }
  )
  act(() => {
    for (const item of items.slice(1)) {
      store.messageReceipts.observe(
        item.key,
        [{ id: 'reply', createdAt: Date.now() + 1, text: 'answer' }],
        false
      )
    }
  })
  expect(result.current.standInUnreadCount).toBe(1)
  // A newly mounted workspace must paint the same badge before its inventory arrives.
  const frames: number[] = []
  const tabs = createWorkspaceTabsSession({
    storageScope: 'assistant-unread',
    pathname: '/task',
    search: '',
    restoreSessionTabs: false,
    labels: {
      task: 'Task',
      board: 'Board',
      agent: 'Agent',
      auxiliary: 'More',
      auxiliaryRoutes: {},
    },
  })
  const boardId = tabs.getSnapshot().tabs.find(tab => tab.kind === 'board')!.id
  const coldPanel = renderHook(
    (phase: 'loading' | 'local' | 'complete') => {
      const { standInUnreadCount } = useStandInMessageReminders(
        [],
        store,
        defaultNotificationPreferences,
        [],
        7,
        services,
        phase !== 'loading',
        undefined,
        phase === 'complete'
      )
      frames.push(standInUnreadCount)
      return standInUnreadCount
    },
    {
      initialProps: 'loading' as 'loading' | 'local' | 'complete',
      wrapper: ({ children }) =>
        wrapper({
          children: (
            <WorkspaceTabsSessionContext.Provider value={tabs}>
              <WorkspaceTabPortalOwnerContext.Provider value={boardId}>
                {children}
              </WorkspaceTabPortalOwnerContext.Provider>
            </WorkspaceTabsSessionContext.Provider>
          ),
        }),
    }
  )
  expect(frames[0]).toBe(1)
  expect(coldPanel.result.current).toBe(1)
  changeOwner(8)
  expect(result.current.standInUnreadCount).toBe(0)
  expect(coldPanel.result.current).toBe(1)
  changeOwner(7)
  expect(result.current.standInUnreadCount).toBe(1)
  // The same role can leave an unread conversation on its previous device.
  await act(async () => {
    await accountApi.get()
  })
  act(() => {
    store.messageReceipts.observe(
      items[0].key,
      [{ id: 'old', createdAt: Date.now() + 1, text: 'device-owned reply' }],
      false
    )
  })
  expect(result.current.standInUnreadCount).toBe(1)
  act(() => result.current.markAllStandInRead())
  expect(result.current.standInUnreadCount).toBe(0)
  expect(coldPanel.result.current).toBe(0)
  expect(result.current.unreadMessageCounts.get(items[1].key)).toBe(1)
  expect(result.current.unreadMessageCounts.get(items[0].key)).toBe(1)
  // When the configured device is removed, the overview opens the role on the primary device.
  deviceId = 'removed-device'
  await act(async () => {
    await accountApi.get()
  })
  expect(result.current.standInUnreadCount).toBe(1)
  expect(coldPanel.result.current).toBe(1)
  act(() => store.markRead(items[0].address))
  expect(result.current.standInUnreadCount).toBe(0)
  expect(coldPanel.result.current).toBe(0)
  unmount()
  act(() => {
    store.messageReceipts.observe(
      items[0].key,
      [{ id: 'new', createdAt: Date.now() + 1000, text: 'after switch' }],
      false
    )
  })
  expect(coldPanel.result.current).toBe(1)
  // The local list alone cannot invalidate the account inventory.
  const taskId = tabs.getSnapshot().activeTabId
  coldPanel.rerender('local')
  act(() => tabs.dispatch({ type: 'select', tabId: boardId }))
  expect(coldPanel.result.current).toBe(1)
  act(() => tabs.dispatch({ type: 'select', tabId: taskId }))
  // A complete empty inventory received in the background takes effect on activation.
  coldPanel.rerender('complete')
  expect(coldPanel.result.current).toBe(1)
  act(() => tabs.dispatch({ type: 'select', tabId: boardId }))
  expect(coldPanel.result.current).toBe(0)
  expect(store.messageReceipts.unreadCount(items[0].key)).toBe(1)
  coldPanel.unmount()
  windowOwner.unmount()
  const page = (
    <StandInOverviewPage
      {...props}
      devices={devices}
      initialDeviceId="local"
      primaryDeviceId="local"
    />
  )
  const view = (count: number) => {
    const unreadMessageCounts = new Map(
      items.map((item, index) => [item.key, item.task.taskId === current ? count : index + 1])
    )
    return (
      <CloudConnectionContext.Provider value={connectedCloud}>
        <RuntimeTaskLifecycleProvider store={store}>
          <RuntimeTaskRemindersContext.Provider
            value={{ ...EMPTY_RUNTIME_TASK_REMINDERS, items, unreadMessageCounts }}
          >
            {page}
          </RuntimeTaskRemindersContext.Provider>
        </RuntimeTaskLifecycleProvider>
      </CloudConnectionContext.Provider>
    )
  }
  const { rerender } = render(view(0))
  const reviewer = await screen.findByTestId('stand-in-overview-role-reviewer')
  const announcement = screen.getByText('Reviewer 0 条未读')
  expect(announcement).toHaveAttribute('aria-live', 'polite')
  expect(announcement).toHaveAttribute('aria-atomic', 'true')
  rerender(view(3))
  expect(announcement).toHaveTextContent('Reviewer 3 条未读')
  expect(within(reviewer).getByTestId('stand-in-role-unread-count')).toHaveTextContent(/^3$/)
  expect(screen.getAllByTestId('stand-in-role-unread-count')).toHaveLength(1)
  rerender(view(101))
  expect(within(reviewer).getByTestId('stand-in-role-unread-count')).toHaveTextContent(/^99\+$/)
  expect(announcement).toHaveTextContent('Reviewer 101 条未读')
  rerender(view(0))
  expect(screen.getByText('Reviewer 0 条未读')).toBe(announcement)
  expect(screen.queryByTestId('stand-in-role-unread-count')).not.toBeInTheDocument()
})

it('keeps the selected device draft when another device publishes the same role ID first', async () => {
  const user = userEvent.setup()
  const local = { ...newStandInRole('device', 'reviewer'), name: 'Local reviewer' }
  const remote = { ...newStandInRole('remote', 'reviewer'), name: 'Remote reviewer' }
  const { props } = standInOverviewFixture([local])
  render(<div id="stand-in-sidebar-list" />)
  render(
    <RuntimeTaskLifecycleProvider store={new RuntimeTaskLifecycleStore()}>
      <StandInOverviewPage
        {...props}
        initialDeviceId="device"
        initialSelectedRoleId="reviewer"
        roleLocations={[{ deviceId: 'remote', role: remote }]}
      />
    </RuntimeTaskLifecycleProvider>
  )
  await user.click(await screen.findByTestId('stand-in-details-open'))
  expect(await screen.findByTestId('stand-in-details-popover')).toHaveTextContent('Local reviewer')
  expect(screen.getByTestId('stand-in-overview-role-reviewer-device')).toHaveAttribute(
    'aria-current',
    'page'
  )
  expect(screen.getByTestId('stand-in-overview-role-reviewer-remote')).toHaveTextContent(
    'Remote reviewer'
  )
})

it('opens sidebar details on the primary device when only a removed-device definition remains', async () => {
  const user = userEvent.setup()
  const { props } = standInOverviewFixture([])
  const account = makeAccount([
    { roleId: '@primary', name: 'Primary', deviceId: 'device' },
    { roleId: 'reviewer', name: 'Reviewer', deviceId: 'removed' },
  ])
  render(<div id="stand-in-sidebar-list" />)
  render(
    <RuntimeTaskLifecycleProvider store={new RuntimeTaskLifecycleStore()}>
      <StandInOverviewPage
        {...props}
        account={account}
        initialDeviceId="device"
        primaryDeviceId="device"
        isKnownAssistantDevice={id => id === 'device'}
        onSelectLocation={vi.fn()}
      />
    </RuntimeTaskLifecycleProvider>
  )
  const id = 'stand-in-overview-role-reviewer'
  const row = await screen.findByTestId(id)
  await user.pointer({ target: row, keys: '[MouseRight]' })
  await user.click(await screen.findByTestId(id + '-details-menu'))
  expect(await screen.findByTestId('stand-in-details-popover')).toHaveTextContent('Reviewer')
  expect(screen.queryByTestId('stand-in-profile-panel')).toBeNull()
  expect(screen.getByTestId('stand-in-details-open')).toHaveAttribute('aria-expanded', 'true')
  expect(row).toHaveAttribute('aria-current', 'page')
})

it('opens a settings link once across an Executor remount and accepts a new link', async () => {
  const local = 'local-dev'
  const cloud = 'cloud-dev'
  const { props } = standInOverviewFixture()
  props.services.standInApi!.personalGet = vi.fn(async (_userId: number, deviceId: string) => ({
    userId: 7,
    executionDeviceId: deviceId,
    version: 1,
    roles: [{ ...newStandInRole(deviceId, 'reviewer'), name: 'Reviewer' }],
  }))
  const devices = [makeDevice(local, 'local'), makeDevice(cloud, 'cloud')]

  function Workspace({ deviceId, request }: { deviceId: string; request: string }) {
    const [openedRequest, setOpenedRequest] = useState<string>()
    const pendingRequest = request === openedRequest ? undefined : request
    return (
      <StandInOverviewPage
        key={deviceId}
        {...props}
        devices={devices}
        initialDeviceId={deviceId}
        primaryDeviceId={local}
        initialSelectedRoleId="reviewer"
        initialProfileId={pendingRequest ? 'reviewer' : undefined}
        settingsRequestKey={pendingRequest}
        onSettingsRequestOpened={setOpenedRequest}
      />
    )
  }

  const store = new RuntimeTaskLifecycleStore()
  const view = (deviceId: string, request: string) => (
    <CloudConnectionContext.Provider value={connectedCloud}>
      <RuntimeTaskLifecycleProvider store={store}>
        <Workspace deviceId={deviceId} request={request} />
      </RuntimeTaskLifecycleProvider>
    </CloudConnectionContext.Provider>
  )
  const { rerender } = render(view(local, 'original-link'))
  expect(await screen.findByTestId('stand-in-profile-panel')).toBeVisible()
  // Account publication changes the device before the initiating instance can close its drawer.
  rerender(view(cloud, 'original-link'))
  expect(screen.queryByTestId('stand-in-profile-panel')).not.toBeInTheDocument()
  rerender(view(cloud, 'new-link'))
  expect(await screen.findByTestId('stand-in-profile-panel')).toBeVisible()
})

describe('StandInOverviewPage create entry onboarding bypass', () => {
  function renderUnconfiguredCreateEntry(entryRoute?: string) {
    const { props } = standInOverviewFixture([])
    if (entryRoute) {
      const get = vi.fn().mockResolvedValue({
        id: 9,
        user_id: props.userId,
        name: 'Reviewer',
        bots: [{ role: 'leader', bot: { id: 1, shell_name: 'Codex', system_prompt: 'Review' } }],
      })
      props.services.agentResourceApi = createAgentResourceApi({ get } as unknown as HttpClient)
    }
    const onboarding = vi.fn(async () => ({ state: { version: 1, completed: false } }))
    props.services.standInApi!.onboarding = onboarding
    props.services.standInApi!.readTask = vi.fn(async (_deviceId: string, taskId: string) => ({
      task: null,
      conversationTaskId: taskId,
    }))

    renderConnected(
      <RuntimeTaskLifecycleProvider store={new RuntimeTaskLifecycleStore()}>
        <StandInOverviewPage
          {...props}
          initialDeviceId="device"
          primaryDeviceId="device"
          initialWorkView="create"
          entryRoute={entryRoute}
        />
      </RuntimeTaskLifecycleProvider>
    )

    return onboarding
  }

  it('opens the imported assistant conversation before the primary assistant has been set up', async () => {
    renderUnconfiguredCreateEntry('/stand-in?view=create&copyAgent=9&copyOwner=7')
    expect(await screen.findByTestId('stand-in-role-name')).toHaveValue('Reviewer')
    fireEvent.click(screen.getByTestId('stand-in-save'))

    const selected = await screen.findByRole('button', { name: /Reviewer/, current: 'page' })
    const id = selected.getAttribute('data-testid')!.replace('stand-in-overview-role-', '')
    expect(await screen.findByTestId('stand-in-conversation')).toHaveAttribute(
      'data-instance-id',
      expect.stringContaining(id)
    )
    expect(screen.queryByTestId('stand-in-onboarding')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('stand-in-primary-open'))
    fireEvent.click(await screen.findByTestId('stand-in-onboarding-close'))
    fireEvent.click(await screen.findByTestId('stand-in-onboarding-resume'))
    expect(await screen.findByTestId('stand-in-onboarding')).toBeVisible()
  })

  it('keeps onboarding suppressed after selecting a create template when onboarding is incomplete', async () => {
    const user = userEvent.setup()
    const onboarding = renderUnconfiguredCreateEntry()
    const createBlank = await screen.findByTestId('stand-in-welcome-create-blank')
    expect(onboarding).not.toHaveBeenCalled()
    expect(screen.queryByTestId('stand-in-onboarding')).not.toBeInTheDocument()

    await user.click(createBlank)

    await waitFor(() =>
      expect(screen.queryByTestId('stand-in-welcome-templates')).not.toBeInTheDocument()
    )
    expect(await screen.findByTestId('stand-in-draft-text')).not.toBeEmptyDOMElement()
    expect(onboarding).not.toHaveBeenCalled()
    expect(screen.queryByTestId('stand-in-onboarding')).not.toBeInTheDocument()

    // Leaving create flow restores normal onboarding check when onboarding is incomplete.
    await user.click(screen.getByTestId('stand-in-primary-open'))
    await waitFor(() => expect(onboarding).toHaveBeenCalled())
    expect(await screen.findByTestId('stand-in-onboarding')).toBeInTheDocument()
  })

  it('routes direct submit in create mode to the primary assistant and primary device instead of the previously viewed role', async () => {
    const user = userEvent.setup()
    const reviewerRole = { ...newStandInRole('local-dev', 'reviewer'), name: 'Reviewer' }
    const { props } = standInOverviewFixture([reviewerRole])
    props.services.standInApi!.personalGet = vi.fn(async () => ({
      userId: 7,
      executionDeviceId: 'local-dev',
      version: 1,
      roles: [reviewerRole],
    }))
    props.services.standInApi!.readTask = vi.fn(async (_deviceId: string, taskId: string) => ({
      task: null,
      conversationTaskId: taskId,
    }))
    const onSelectLocation = vi.fn()
    const account = makeAccount([
      { roleId: '@primary', name: 'Default', deviceId: 'cloud-dev' },
      { roleId: 'reviewer', name: 'Reviewer', deviceId: 'local-dev' },
    ])

    renderConnected(
      <RuntimeTaskLifecycleProvider store={new RuntimeTaskLifecycleStore()}>
        <StandInOverviewPage
          {...props}
          account={account}
          devices={[makeDevice('local-dev', 'local'), makeDevice('cloud-dev', 'cloud')]}
          isKnownAssistantDevice={id => id === 'local-dev' || id === 'cloud-dev'}
          initialDeviceId="local-dev"
          primaryDeviceId="cloud-dev"
          initialSelectedRoleId="reviewer"
          onSelectLocation={onSelectLocation}
        />
      </RuntimeTaskLifecycleProvider>
    )

    const initialConversation = await screen.findByTestId('stand-in-conversation')
    expect(initialConversation.getAttribute('data-instance-id')).toContain('stand-in:local-dev:')
    expect(initialConversation.getAttribute('data-instance-id')).toContain('reviewer')
    const localFeedback = captureActivePaneDiagnostics()
    expect(localFeedback.deviceId).toBe('local-dev')

    await user.click(screen.getByTestId('stand-in-create-role'))
    await screen.findByTestId('stand-in-welcome-templates')

    const createConversation = screen.getByTestId('stand-in-conversation')
    expect(createConversation.getAttribute('data-instance-id')).toContain('stand-in:cloud-dev:')
    expect(createConversation.getAttribute('data-instance-id')).not.toContain('reviewer')
    expect(captureActivePaneDiagnostics().deviceId).toBe('cloud-dev')
    expect(localFeedback.deviceId).toBe('local-dev')

    await user.click(screen.getByTestId('stand-in-direct-submit'))

    expect(onSelectLocation).toHaveBeenCalledWith('cloud-dev', '@primary')
    await waitFor(() =>
      expect(screen.queryByTestId('stand-in-welcome-templates')).not.toBeInTheDocument()
    )
  })
})
