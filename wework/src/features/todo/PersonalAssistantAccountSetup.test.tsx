import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { ApiError, type HttpClient } from '@/api/http'
import {
  assistantDefinitionInputs,
  assistantDefinitionName,
  createPersonalAssistantAccountApi,
  type PersonalAssistantAccount,
  type PersonalAssistantDefinitionInput,
} from '@/api/personalAssistantAccount'
import { newStandInRole, type PersonalStandInSettings } from '@/api/personalStandIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import i18n from '@/i18n'
import type { DeviceInfo } from '@/types/api'
import type { CloudWorkCheckStatus } from '@/types/workbench'
import { createAssistantSourcesModel } from '../../../dsh/ui-collaboration-exp/src/assistant/assistantSourcesModel'
import { PersonalAssistantAccountSetup } from './PersonalAssistantAccountSetup'
import {
  collectPersonalAssistantDefinitionBackups,
  personalAssistantDeviceSettings,
} from './personalAssistantDeviceSettings'
import { usePersonalStandIn } from './usePersonalStandIn'
import type { StandInEntry } from './standInEntry'

const account: PersonalAssistantAccount = {
  defaultTeamRef: { name: 'primary', namespace: 'personal-assistant' },
  revision: 'current',
  retiredRoleIds: [],
  definitions: [],
}
const makeTeam = (displayName?: string) => ({
  metadata: { ...account.defaultTeamRef, displayName },
  spec: {
    collaborationModel: 'solo' as const,
    members: [{ botRef: account.defaultTeamRef, role: 'leader' }] as [
      { botRef: typeof account.defaultTeamRef; role: 'leader' },
    ],
  },
})
const blank: PersonalStandInSettings = {
  userId: 7,
  executionDeviceId: 'mac',
  version: 0,
  roles: [],
}

function setup(
  initial: PersonalAssistantAccount | Error | null | Promise<PersonalAssistantAccount | null>,
  local = blank,
  boundDevice?: string,
  options?: {
    preferredDevice?: string
    initialEntry?: StandInEntry
    devices?: DeviceInfo[]
    deviceCatalogStatus?: CloudWorkCheckStatus
    personalGet?: (userId: number, deviceId: string) => Promise<PersonalStandInSettings>
  }
) {
  const get = vi.fn(async () => {
    if (initial instanceof Error) throw initial
    return initial
  })
  const personalGet = vi.fn(
    options?.personalGet ??
      (async (_user: number, device: string) =>
        boundDevice && device !== boundDevice ? blank : local)
  )
  const binding = vi.fn(async () => ({
    target: boundDevice ? { userId: 7, deviceId: boundDevice, backendUrl: 'https://cloud' } : null,
  }))
  const initialize = vi.fn<
    NonNullable<WorkbenchServices['personalAssistantAccountApi']>['initialize']
  >(async () => account)
  const services = {
    personalAssistantAccountApi: { get, initialize },
    standInApi: { personalGet, binding },
    getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'mac' }),
  } as unknown as WorkbenchServices
  let publishAccount: ((value: PersonalAssistantAccount) => void) | undefined
  let readAccount: (() => PersonalAssistantAccount | undefined) | undefined
  let devices = options?.devices
  let status = options?.deviceCatalogStatus
  let preferredDevice = options?.preferredDevice
  const workspace = () => (
    <PersonalAssistantAccountSetup
      services={services}
      userId={7}
      active
      preferredDevice={preferredDevice}
      initialEntry={options?.initialEntry}
      devices={devices}
      deviceCatalogStatus={status}
    >
      {(assistant, publish, read, reloadAccount) => {
        publishAccount = publish
        readAccount = read
        return (
          <>
            <p>
              {(assistant?.defaultTeamRef ?? assistant?.defaultBotRef)?.name ?? 'local workspace'}
            </p>
            <button type="button" data-testid="test-account-reload" onClick={reloadAccount}>
              Refresh account
            </button>
          </>
        )
      }}
    </PersonalAssistantAccountSetup>
  )
  const { rerender } = render(workspace())
  return {
    get,
    binding,
    personalGet,
    initialize,
    publishAccount: (value: PersonalAssistantAccount) => publishAccount?.(value),
    readAccount: () => readAccount?.(),
    changePreferredDevice: (device: string) => {
      preferredDevice = device
      rerender(workspace())
    },
    changeDeviceCatalog: (nextDevices: DeviceInfo[], nextStatus: CloudWorkCheckStatus) => {
      devices = nextDevices
      status = nextStatus
      rerender(workspace())
    },
  }
}

test('an initialized cloud account opens without probing a legacy profile', async () => {
  const { personalGet, initialize } = setup(account)
  const primary = await screen.findByText('primary')
  expect(primary).toBeVisible()
  expect(personalGet).not.toHaveBeenCalled()
  expect(initialize).not.toHaveBeenCalled()
})

test('the assistant source opens on its cloud device while legacy binding reads are stalled', async () => {
  const binding = vi.fn(() => new Promise<never>(() => {}))
  const personalGet = vi.fn(async () => ({ ...blank, executionDeviceId: 'cloud' }))
  const get = vi.fn(async () => ({
    ...account,
    definitions: [
      {
        roleId: '@primary',
        team: makeTeam('Default'),
        bot: {
          metadata: account.defaultTeamRef,
          spec: { execution_policy: { mode: 'fixed', environment_id: 'cloud' } },
        },
        ghost: { spec: { systemPrompt: '' } },
      },
    ],
  }))
  const services = {
    personalAssistantAccountApi: { get },
    standInApi: { binding, personalGet },
    getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'mac' }),
  } as unknown as WorkbenchServices
  const model = createAssistantSourcesModel(services, services.standInApi, 7, 'account')
  const unsubscribe = model.subscribe(() => {}, false, [], false)
  try {
    await waitFor(() => expect(model.getSnapshot().source?.deviceId).toBe('cloud'))
    expect(personalGet).toHaveBeenCalledWith(7, 'cloud')
    expect(binding).not.toHaveBeenCalled()
  } finally {
    unsubscribe()
  }
})

test('device inventory changes keep the loaded cloud assistant mounted', async () => {
  const { get, changePreferredDevice } = setup(account)
  const workspace = await screen.findByText('primary')
  changePreferredDevice('other-cloud-device')
  expect(screen.getByText('primary')).toBe(workspace)
  expect(get).toHaveBeenCalledTimes(1)
})

test('a transient account refresh failure leaves the loaded workspace mounted and retryable', async () => {
  const { get } = setup(account)
  const workspace = await screen.findByText('primary')
  get.mockRejectedValueOnce(new ApiError('Offline', 503))
  fireEvent.click(screen.getByTestId('test-account-reload'))
  expect(await screen.findByTestId('personal-assistant-account-refresh-error')).toBeVisible()
  expect(screen.getByText('primary')).toBe(workspace)
  fireEvent.click(screen.getByTestId('personal-assistant-account-retry'))
  await waitFor(() =>
    expect(screen.queryByTestId('personal-assistant-account-refresh-error')).toBeNull()
  )
  expect(screen.getByText('primary')).toBe(workspace)
})

test('a denied account refresh hides the previously loaded workspace', async () => {
  const { get, publishAccount, readAccount } = setup(account)
  expect(await screen.findByText('primary')).toBeVisible()
  get.mockRejectedValueOnce(new ApiError('Forbidden', 403))
  fireEvent.click(screen.getByTestId('test-account-reload'))
  expect(await screen.findByTestId('personal-assistant-account-retry')).toBeVisible()
  expect(screen.getByRole('alert')).toHaveTextContent(
    i18n.t('common:standIn.errors.permission_denied')
  )
  expect(screen.queryByText('primary')).toBeNull()
  expect(screen.queryByTestId('personal-assistant-account-refresh-error')).toBeNull()
  // An old save can complete after the account lookup was denied.
  act(() => publishAccount(account))
  expect(readAccount()).toBeUndefined()
  expect(screen.queryByText('primary')).toBeNull()
})

test('a saved legacy profile requires confirmation before import', async () => {
  const legacy = {
    ...blank,
    version: 1,
    primary: { enabled: true, prompt: 'Handle support requests', preferences: '' },
  }
  const { initialize, personalGet } = setup(null, legacy)
  const confirm = await screen.findByTestId('personal-assistant-account-migrate-confirm')
  expect(initialize).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('personal-assistant-account-migrate-cancel'))
  expect(screen.queryByText('local workspace')).toBeNull()
  const edited = {
    ...legacy,
    version: 2,
    primary: { ...legacy.primary, prompt: 'Updated locally' },
  }
  personalGet.mockResolvedValue(edited)
  fireEvent.click(screen.getByTestId('personal-assistant-account-initialize'))
  expect(confirm).not.toBeInTheDocument()
  fireEvent.click(await screen.findByTestId('personal-assistant-account-migrate-confirm'))
  expect(await screen.findByText('primary')).toBeVisible()
  expect(initialize).toHaveBeenCalledWith(expect.any(String), edited)
})

test('imports a local profile before probing an old remote binding and keeps local execution', async () => {
  const legacy = {
    ...blank,
    userId: 0,
    version: 1,
    primary: {
      enabled: true,
      prompt: 'Handle support requests',
      preferences: '',
      taskPermissions: { permissionMode: 'full-access', commandApproval: 'automatic' } as const,
      model: { runtime: 'claude_code', provider: 'claude', model_id: 'sonnet' } as const,
    },
  }
  const { personalGet, binding, initialize } = setup(null, blank, 'docker')
  personalGet.mockImplementation(async user => (user === 0 ? legacy : blank))
  const confirm = await screen.findByTestId('personal-assistant-account-migrate-confirm')
  expect(initialize).not.toHaveBeenCalled()

  fireEvent.click(confirm)
  expect(await screen.findByText('primary')).toBeVisible()
  const [name, settings, device] = initialize.mock.calls[0]
  expect(assistantDefinitionInputs(name, settings, device)[0]).toMatchObject({
    prompt: legacy.primary.prompt,
    executionDeviceId: 'mac',
    model: { ...legacy.primary.model, source: 'native' },
  })
  expect(assistantDefinitionInputs(name, settings, device)[0]).not.toHaveProperty('taskPermissions')
  expect(binding).not.toHaveBeenCalled()
})

test('imports the bound remote profile after confirmation on the current computer', async () => {
  const remote = { ...blank, version: 1, executionDeviceId: 'docker' }
  const { personalGet, initialize } = setup(null, remote, 'docker')
  const confirm = await screen.findByTestId('personal-assistant-account-migrate-confirm')
  expect(initialize).not.toHaveBeenCalled()
  fireEvent.click(confirm)
  expect(await screen.findByText('primary')).toBeVisible()
  expect(personalGet.mock.calls).toEqual([
    [7, 'mac'],
    [0, 'mac'],
    [7, 'docker'],
    [7, 'docker'],
  ])
  expect(initialize).toHaveBeenCalledWith(expect.any(String), remote)
})

test('a registered peer binding is preserved even when that device is offline', async () => {
  const remote = { ...blank, version: 1, executionDeviceId: 'electron-peer' }
  const { personalGet, initialize } = setup(null, remote, remote.executionDeviceId, {
    devices: [
      {
        id: 2,
        device_id: remote.executionDeviceId,
        name: 'Peer desktop',
        device_type: 'remote',
        bind_shell: 'claudecode',
        status: 'offline',
        is_default: false,
      },
    ],
  })
  const confirm = await screen.findByTestId('personal-assistant-account-migrate-confirm')
  expect(personalGet.mock.calls).toEqual([
    [7, 'mac'],
    [0, 'mac'],
    [7, remote.executionDeviceId],
  ])
  expect(initialize).not.toHaveBeenCalled()
  fireEvent.click(confirm)
  expect(await screen.findByText('primary')).toBeVisible()
  expect(initialize).toHaveBeenCalledWith(expect.any(String), remote)
})

test('an unreachable legacy executor requires a choice before initializing on another device', async () => {
  const { binding, initialize, personalGet } = setup(null, blank, 'docker')
  personalGet.mockImplementation(async (_user, device) => {
    if (device === 'docker') throw Object.assign(new Error('Offline'), { code: 'device_offline' })
    return blank
  })
  const recover = await screen.findByTestId('personal-assistant-recover-unreachable-device')
  expect(initialize).not.toHaveBeenCalled()

  fireEvent.click(recover)
  expect(await screen.findByText('primary')).toBeVisible()
  expect(initialize).toHaveBeenCalledWith(expect.any(String), undefined, 'mac')
  expect(binding.mock.calls).toHaveLength(1)
})

test('a legacy binding is not normalized to the local device before the peer catalog resolves', async () => {
  const remote = { ...blank, version: 1, executionDeviceId: 'electron-peer' }
  const { binding, personalGet, initialize, changeDeviceCatalog } = setup(
    null,
    remote,
    remote.executionDeviceId,
    { devices: [], deviceCatalogStatus: 'syncing' }
  )
  await waitFor(() => expect(binding).toHaveBeenCalledTimes(1))
  expect(personalGet.mock.calls).toEqual([
    [7, 'mac'],
    [0, 'mac'],
  ])
  expect(initialize).not.toHaveBeenCalled()
  changeDeviceCatalog([peer], 'available')
  expect(await screen.findByTestId('personal-assistant-account-migrate-confirm')).toBeVisible()
  expect(personalGet.mock.calls).toEqual([
    [7, 'mac'],
    [0, 'mac'],
    [7, 'mac'],
    [0, 'mac'],
    [7, remote.executionDeviceId],
  ])
  expect(initialize).not.toHaveBeenCalled()
})

test('a missing cloud and legacy profile takes ordinary initialization', async () => {
  const { initialize } = setup(null, blank, undefined, { deviceCatalogStatus: 'syncing' })
  const primary = await screen.findByText('primary')
  expect(primary).toBeVisible()
  expect(screen.queryByTestId('personal-assistant-account-migrate-confirm')).toBeNull()
  expect(initialize).toHaveBeenCalledWith(expect.any(String), undefined, 'mac')
})

test('first-use primary identity link initializes on the verified local device', async () => {
  const { initialize } = setup(null, blank, undefined, {
    preferredDevice: 'cloud',
    deviceCatalogStatus: 'syncing',
    initialEntry: {
      kind: 'identity',
      deviceId: 'mac',
      profileId: '@primary',
      userId: '7',
      scheduled: false,
    },
  })
  expect(await screen.findByText('primary')).toBeVisible()
  expect(initialize).toHaveBeenCalledWith(expect.any(String), undefined, 'mac')
})

const peer: DeviceInfo = {
  id: 2,
  device_id: 'electron-peer',
  device_type: 'remote',
  name: 'Peer desktop',
  bind_shell: 'claudecode',
  status: 'online',
  is_default: false,
}
const peerEntry = {
  kind: 'identity' as const,
  deviceId: peer.device_id,
  profileId: '@primary',
  userId: '7',
  scheduled: false,
}

test.each([
  ['before', 'available'],
  ['after', 'available'],
  ['after', 'syncing'],
] as const)(
  'a first-use remote link keeps its target when the device arrives %s account lookup (%s catalog)',
  async (timing, nextStatus) => {
    let resolve!: (value: PersonalAssistantAccount | null) => void
    const lookup = new Promise<PersonalAssistantAccount | null>(done => {
      resolve = done
    })
    const { get, personalGet, initialize, changeDeviceCatalog } = setup(lookup, blank, undefined, {
      initialEntry: peerEntry,
      devices: [],
      deviceCatalogStatus: 'syncing',
      personalGet: async (userId, deviceId) => ({ ...blank, userId, executionDeviceId: deviceId }),
    })
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1))
    if (timing === 'after') {
      await act(async () => {
        resolve(null)
        await lookup
      })
      await waitFor(() => expect(personalGet).toHaveBeenCalledTimes(2))
    }
    expect(initialize).not.toHaveBeenCalled()
    changeDeviceCatalog([peer], nextStatus)
    if (timing === 'before')
      await act(async () => {
        resolve(null)
        await lookup
      })
    expect(await screen.findByText('primary')).toBeVisible()
    expect(initialize.mock.calls).toEqual([[expect.any(String), undefined, peer.device_id]])
    expect(personalGet).toHaveBeenCalledWith(7, peer.device_id)
  }
)

test('a catalog refresh during initialization adopts the committed remote account', async () => {
  const created: PersonalAssistantAccount = {
    ...account,
    definitions: [
      {
        roleId: '@primary',
        team: makeTeam('Default'),
        bot: {
          metadata: account.defaultTeamRef,
          spec: { execution_policy: { mode: 'fixed', environment_id: peer.device_id } },
        },
        ghost: { spec: { systemPrompt: '' } },
      },
    ],
  }
  const latest = { ...created, revision: 'after-catalog-refresh' }
  let resolveInitialization!: (value: PersonalAssistantAccount) => void
  const initialization = new Promise<PersonalAssistantAccount>(resolve => {
    resolveInitialization = resolve
  })
  const { get, initialize, changeDeviceCatalog, readAccount } = setup(null, blank, undefined, {
    initialEntry: peerEntry,
    devices: [peer],
    deviceCatalogStatus: 'available',
    personalGet: async (userId, deviceId) => ({ ...blank, userId, executionDeviceId: deviceId }),
  })
  initialize.mockImplementationOnce(() => initialization)
  try {
    await waitFor(() =>
      expect(initialize).toHaveBeenCalledWith(expect.any(String), undefined, peer.device_id)
    )
    // The write committed, but its response is still delayed when the catalog invalidates the load.
    get.mockResolvedValue(latest)
    changeDeviceCatalog([], 'syncing')
    expect(await screen.findByText('primary')).toBeVisible()
    expect(readAccount()).toEqual(latest)
    await act(async () => {
      resolveInitialization(created)
      await initialization
    })
    expect(readAccount()).toEqual(latest)
    expect(initialize).toHaveBeenCalledTimes(1)
  } finally {
    resolveInitialization(created)
  }
})

test.each(['missing', 'denied'])(
  'an explicit remote link with a %s device cannot initialize on a different target',
  async reason => {
    const { initialize, personalGet } = setup(null, blank, undefined, {
      initialEntry: peerEntry,
      devices: reason === 'missing' ? [] : [peer],
      deviceCatalogStatus: reason === 'missing' ? 'empty' : 'available',
      personalGet: async (userId, deviceId) => {
        if (deviceId === peer.device_id) throw new ApiError('Forbidden', 403)
        return { ...blank, userId, executionDeviceId: deviceId }
      },
    })
    expect(await screen.findByTestId('personal-assistant-account-retry')).toBeVisible()
    const peerReads = personalGet.mock.calls.filter(([, device]) => device === peer.device_id)
    expect(peerReads).toEqual(reason === 'missing' ? [] : [[7, peer.device_id]])
    expect(initialize).not.toHaveBeenCalled()
    expect(screen.queryByText('primary')).toBeNull()
  }
)

test('a failed cloud read cannot trigger initialization or local import', async () => {
  const { personalGet, initialize } = setup(new ApiError('Not Found', 404))
  expect(await screen.findByTestId('personal-assistant-account-retry')).toBeVisible()
  expect(screen.getByTestId('personal-assistant-account-setup')).toHaveTextContent('HTTP 404')
  expect(personalGet).not.toHaveBeenCalled()
  expect(initialize).not.toHaveBeenCalled()
})

test('keeps a conflicting device definition in the local backup and projects the cloud definition', async () => {
  const original = {
    ...newStandInRole('old-dev', 'default'),
    name: 'Local name',
    prompt: 'Local prompt',
  }
  const current = {
    ...account,
    definitions: [
      {
        roleId: original.id,
        team: makeTeam('Cloud name'),
        bot: {
          metadata: { ...account.defaultTeamRef, displayName: 'Cloud name' },
          spec: { execution_policy: { mode: 'fixed', environment_id: 'old-dev' } },
        },
        ghost: { spec: { systemPrompt: 'Cloud prompt' } },
      },
    ],
  }
  const services = {
    personalAssistantAccountApi: {},
    standInApi: { personalGet: async () => ({ ...blank, version: 7, roles: [original] }) },
  } as unknown as WorkbenchServices
  const backendUrl = 'https://definition-backup.example/api'
  const api = personalAssistantDeviceSettings(
    services,
    () => current,
    vi.fn(),
    backendUrl,
    id => id === 'mac',
    'mac'
  ).standInApi!
  for (let attempt = 0; attempt < 2; attempt++) {
    const projected = await api.personalGet(7, 'mac', { roleDirectory: true })
    expect(projected.roles[0]).toMatchObject({
      name: 'Cloud name',
      prompt: 'Cloud prompt',
      executionDeviceId: 'mac',
    })
  }
  expect(collectPersonalAssistantDefinitionBackups(backendUrl, 7)).toEqual([
    {
      sourceDeviceId: 'mac',
      profileVersion: 7,
      cloudRevision: current.revision,
      definitions: [
        {
          roleId: original.id,
          name: original.name,
          prompt: original.prompt,
          executionDeviceId: 'old-dev',
        },
      ],
    },
  ])
  expect(collectPersonalAssistantDefinitionBackups(backendUrl, 8)).toEqual([])
})

test('saving and retrying a new shared role never uploads a device-only profile', async () => {
  const local = { ...newStandInRole('mac', 'local'), name: 'Private device role' }
  const channelTaskPolicy = { issue: { crossDevice: false } }
  const newRole = {
    ...newStandInRole('mac', 'new'),
    name: 'New shared role',
    prompt: 'Review',
    channelTaskPolicy,
  }
  const definitionSettings = {
    enabled: false,
    collaborationPolicy: newRole.collaboration.policy,
    channelTaskPolicy,
  }
  let device = { ...blank, roles: [local] }
  const updateDefinitions = vi.fn().mockRejectedValueOnce(new Error('Offline'))
  const current = {
    ...account,
    definitions: [
      {
        roleId: '@primary',
        team: makeTeam('Default'),
        bot: { metadata: { ...account.defaultTeamRef, displayName: 'Default' } },
        ghost: { spec: { systemPrompt: 'Default prompt' } },
      },
    ],
  }
  const updated = {
    ...current,
    revision: 'updated',
    definitions: [
      ...current.definitions,
      {
        roleId: newRole.id,
        team: makeTeam(newRole.name),
        bot: { metadata: { ...account.defaultTeamRef, displayName: newRole.name } },
        ghost: { spec: { systemPrompt: newRole.prompt } },
        settings: definitionSettings,
      },
    ],
  }
  updateDefinitions.mockResolvedValueOnce(updated)
  let latestAccount = current
  const services = {
    personalAssistantAccountApi: { updateDefinitions, get: async () => current },
    standInApi: {
      personalGet: async () => device,
      async personalSave(_user: number, settings: PersonalStandInSettings) {
        device = { ...settings, version: device.version + 1 }
        return device
      },
    },
  } as unknown as WorkbenchServices
  const api = personalAssistantDeviceSettings(services, () => latestAccount, vi.fn()).standInApi!
  const settings = await api.personalGet(7, 'mac')
  await api.personalSave(7, settings, 'mac')
  expect(updateDefinitions).not.toHaveBeenCalled()
  expect(device.primary).toBeUndefined()

  const draft = { ...settings, version: device.version, roles: [...settings.roles, newRole] }
  const change = { kind: 'create', roleId: newRole.id } as const
  await expect(api.personalSave(7, draft, 'mac', undefined, change)).rejects.toMatchObject({
    code: 'cloud_definition_save_unconfirmed',
  })
  expect(device.roles.map(role => role.id)).toEqual([local.id, newRole.id])
  expect(device.primary).toBeUndefined()
  await api.personalSave(7, { ...draft, version: device.version }, 'mac', undefined, change)
  expect(updateDefinitions).toHaveBeenLastCalledWith(current.revision, [
    { roleId: '@primary', name: 'Default', prompt: 'Default prompt' },
    {
      roleId: newRole.id,
      name: newRole.name,
      prompt: newRole.prompt,
      executionDeviceId: newRole.executionDeviceId,
      settings: definitionSettings,
    },
  ])
  latestAccount = updated
  device = { ...device, roles: [local] }
  expect(
    (await api.personalGet(7, 'mac')).roles.find(role => role.id === newRole.id)
  ).toMatchObject({
    channelTaskPolicy,
  })
})

test('reopening a stopped profile completes a locally committed deletion after cloud failure', async () => {
  const role = newStandInRole('mac', 'local-only')
  let device: PersonalStandInSettings = {
    ...blank,
    roles: [role],
    lifecycle: { status: 'stopped' },
  }
  let current = account
  const updateDefinitions = vi
    .fn()
    .mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValue({ ...account, revision: 'retired', retiredRoleIds: [role.id] })
  const personalSave = vi.fn(async () => {
    device = { ...device, version: device.version + 1, roles: [] }
    return device
  })
  const services = {
    personalAssistantAccountApi: { updateDefinitions, get: async () => current },
    standInApi: { personalGet: async () => device, personalSave },
  } as unknown as WorkbenchServices
  const reopen = (backend = 'https://retirement.example') =>
    personalAssistantDeviceSettings(
      services,
      () => current,
      updated => {
        current = updated
      },
      backend
    ).standInApi!
  const settings = await reopen().personalGet(7, 'mac')
  await expect(
    reopen().personalSave(7, { ...settings, roles: [] }, 'mac', undefined, {
      kind: 'delete',
      roleId: role.id,
    })
  ).rejects.toMatchObject({ code: 'cloud_definition_save_unconfirmed' })
  await reopen('https://other.example').personalGet(7, 'mac')
  expect(updateDefinitions).toHaveBeenCalledTimes(1)
  const recovered = await reopen().personalGet(7, 'mac')
  expect(recovered).toMatchObject({
    roles: [],
    lifecycle: { status: 'stopped' },
    cloudDefinitionRevision: 'retired',
  })
  expect(updateDefinitions).toHaveBeenLastCalledWith(account.revision, [], role.id)
  await reopen().personalGet(7, 'mac')
  expect(updateDefinitions).toHaveBeenCalledTimes(2)
  expect(personalSave).toHaveBeenCalledTimes(1)
})

test('a shared role save requires the account to confirm the Executor model identity', async () => {
  const selected = {
    runtime: 'acp',
    provider: 'antigravity',
    model_id: 'hydrogen-high',
    source: 'native',
  } as const
  const savedModel = { ...selected, model_id: 'hydrogen-low' }
  const role = { ...newStandInRole('mac', 'specialist'), name: 'Specialist' }
  const definition = {
    roleId: role.id,
    team: makeTeam(role.name),
    bot: {
      metadata: account.defaultTeamRef,
      spec: { execution_policy: { mode: 'fixed', environment_id: 'mac' } },
    },
    ghost: { spec: { systemPrompt: role.prompt } },
  }
  let current = { ...account, definitions: [...account.definitions, definition] }
  const updateDefinitions = vi.fn().mockResolvedValueOnce(current)
  const publish = vi.fn()
  const api = personalAssistantDeviceSettings(
    {
      personalAssistantAccountApi: { get: async () => current, updateDefinitions },
      standInApi: {
        personalGet: async () => ({ ...blank, roles: [role] }),
        personalSave: async () => ({ ...blank, roles: [{ ...role, model: savedModel }] }),
      },
    } as unknown as WorkbenchServices,
    () => current,
    publish
  ).standInApi!
  const draft = {
    ...blank,
    cloudDefinitionRevision: current.revision,
    roles: [{ ...role, model: selected }],
  }
  const change = { kind: 'update', roleId: role.id } as const
  await expect(api.personalSave(7, draft, 'mac', undefined, change)).rejects.toMatchObject({
    code: 'cloud_definition_save_unconfirmed',
  })
  expect(updateDefinitions).toHaveBeenCalledWith(
    current.revision,
    expect.arrayContaining([expect.objectContaining({ roleId: role.id, model: savedModel })])
  )

  const confirmed = {
    ...current,
    revision: 'model-saved',
    definitions: [
      ...account.definitions,
      {
        ...definition,
        bot: {
          ...definition.bot,
          spec: {
            ...definition.bot.spec,
            model_policy: { mode: 'fixed', model: savedModel },
          },
        },
      },
    ],
  }
  updateDefinitions.mockResolvedValueOnce(confirmed)
  await expect(api.personalSave(7, draft, 'mac', undefined, change)).resolves.toMatchObject({
    cloudDefinitionRevision: 'model-saved',
  })
  expect(publish).toHaveBeenLastCalledWith(confirmed)
  current = confirmed
  expect((await api.personalGet(7, 'mac')).roles.find(row => row.id === role.id)?.model).toEqual(
    savedModel
  )
})

test('failed retirement recovery does not block reading settings and preserves HTTP status in diagnostics', async () => {
  const kept = { ...newStandInRole('mac', 'kept'), name: 'Kept' }
  const doomed = { ...newStandInRole('mac', 'doomed'), name: 'Doomed' }
  let device: PersonalStandInSettings = { ...blank, roles: [kept, doomed] }
  let current: PersonalAssistantAccount = {
    ...account,
    definitions: [
      {
        roleId: '@primary',
        team: makeTeam('Primary'),
        bot: { metadata: account.defaultTeamRef },
        ghost: { spec: { systemPrompt: 'Primary' } },
      },
      {
        roleId: doomed.id,
        team: makeTeam('Doomed'),
        bot: {
          metadata: { name: 'doomed', namespace: 'personal-assistant' },
          spec: { execution_policy: { mode: 'fixed', environment_id: 'mac' } },
        },
        ghost: { spec: { systemPrompt: 'Doomed' } },
      },
    ],
  }
  const serverFailure = new ApiError('Internal Server Error', 500)
  const updateDefinitions = vi
    .fn()
    .mockRejectedValueOnce(serverFailure)
    .mockRejectedValueOnce(serverFailure)
    .mockResolvedValue({
      ...current,
      revision: 'retired',
      definitions: current.definitions.filter(definition => definition.roleId !== doomed.id),
      retiredRoleIds: [doomed.id],
    })
  const personalSave = vi.fn(async () => {
    device = { ...device, version: device.version + 1, roles: [kept] }
    return device
  })
  const services = {
    personalAssistantAccountApi: { updateDefinitions, get: async () => current },
    standInApi: { personalGet: async () => device, personalSave },
  } as unknown as WorkbenchServices
  const backend = 'https://retirement-500.example'
  const reopen = () =>
    personalAssistantDeviceSettings(
      services,
      () => current,
      updated => {
        current = updated
      },
      backend
    ).standInApi!

  const initial = await reopen().personalGet(7, 'mac')
  const corruptKey = `wework.assistant-retirement.${JSON.stringify([backend, 7, 'mac'])}.corrupt`
  localStorage.setItem(corruptKey, '{not-json')
  await expect(
    reopen().personalSave(7, { ...initial, roles: [kept] }, 'mac', undefined, {
      kind: 'delete',
      roleId: doomed.id,
    })
  ).rejects.toMatchObject({ code: 'cloud_definition_save_unconfirmed' })

  const secondKey = `wework.assistant-retirement.${JSON.stringify([backend, 7, 'mac'])}.second-pending`
  localStorage.setItem(
    secondKey,
    JSON.stringify({
      requestId: 'second-req',
      version: initial.version,
      cloudRevision: current.revision,
      hadCloudDefinition: false,
    })
  )
  const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
  try {
    const degraded = await reopen().personalGet(7, 'mac')
    expect(degraded.roles.map(role => role.id)).toEqual([kept.id, doomed.id])
    expect(localStorage.getItem(corruptKey)).toBeNull()
    expect(updateDefinitions).toHaveBeenCalledTimes(2)
    const logged = infoSpy.mock.calls
      .filter(([prefix]) => prefix === '[Wework] Runtime task create diagnostic')
      .map(([, payload]) => JSON.parse(String(payload)) as Record<string, unknown>)
    expect(logged).toContainEqual(
      expect.objectContaining({
        stage: 'stand-in-operation-failed',
        operation: 'recover-assistant-retirement',
        deviceId: 'mac',
        code: 'cloud_definition_save_unconfirmed',
        status: 500,
      })
    )
  } finally {
    infoSpy.mockRestore()
  }

  localStorage.removeItem(secondKey)
  const recovered = await reopen().personalGet(7, 'mac')
  expect(recovered.roles.map(role => role.id)).toEqual([kept.id])
  expect(recovered.cloudDefinitionRevision).toBe('retired')
  await reopen().personalGet(7, 'mac')
  expect(updateDefinitions).toHaveBeenCalledTimes(3)
})

test('applying a conversation proposal publishes only the changed shared definition', async () => {
  const local = newStandInRole('mac', 'local')
  const shared = { ...newStandInRole('mac', 'shared'), name: 'Device name', prompt: 'Old duties' }
  const savedModel = {
    runtime: 'acp',
    provider: 'opencode',
    model_id: 'opencode-test',
    source: 'native',
  } as const
  const current = {
    ...account,
    definitions: [
      {
        roleId: 'shared',
        team: makeTeam('Account name'),
        bot: { metadata: account.defaultTeamRef },
        ghost: { spec: { systemPrompt: 'Old duties' } },
      },
    ],
  }
  const updated = {
    ...current,
    definitions: current.definitions.map(definition => ({
      ...definition,
      bot: {
        ...definition.bot,
        spec: {
          execution_policy: { mode: 'fixed', environment_id: 'cloud' },
          model_policy: { mode: 'fixed', model: savedModel },
        },
      },
      ghost: { spec: { systemPrompt: 'New duties' } },
    })),
  }
  const updateDefinitions = vi.fn(async () => updated)
  const api = personalAssistantDeviceSettings(
    {
      personalAssistantAccountApi: { updateDefinitions },
      standInApi: {
        personalGet: async () => ({ ...blank, roles: [local, shared] }),
        resolveProposal: async () => ({
          ...blank,
          roles: [
            { ...local, prompt: 'Private work' },
            { ...shared, prompt: 'New duties', executionDeviceId: 'cloud', model: savedModel },
          ],
        }),
      },
    } as unknown as WorkbenchServices,
    () => current,
    vi.fn()
  ).standInApi!

  await api.resolveProposal(7, 'mac', 'proposal', true)

  expect(updateDefinitions).toHaveBeenCalledExactlyOnceWith(current.revision, [
    {
      roleId: 'shared',
      name: 'Account name',
      prompt: 'New duties',
      executionDeviceId: 'cloud',
      model: savedModel,
    },
  ])
})

test('an incomplete cloud assistant definition shows an account error without mounting the workspace', async () => {
  const get = vi.fn().mockResolvedValue({
    assistant: {
      ...account,
      definitions: [{ roleId: 'support', bot: { metadata: { name: 'bot' } } }],
    },
  })
  const services = {
    personalAssistantAccountApi: createPersonalAssistantAccountApi({
      get,
    } as unknown as HttpClient),
  } as WorkbenchServices
  const workspace = vi.fn(() => <p>Assistant workspace</p>)

  render(
    <PersonalAssistantAccountSetup services={services} userId={7} active>
      {workspace}
    </PersonalAssistantAccountSetup>
  )

  expect(await screen.findByTestId('personal-assistant-account-retry')).toBeEnabled()
  expect(workspace).not.toHaveBeenCalled()
})

test('opens the workspace with the original Bot-based cloud assistant response', async () => {
  const get = vi.fn().mockResolvedValue({
    assistant: {
      defaultBotRef: { name: 'primary', namespace: 'personal-assistant' },
      revision: 'original',
      retiredRoleIds: [],
      definitions: [
        {
          roleId: '@primary',
          bot: { metadata: { name: 'primary', displayName: 'My existing assistant' } },
          ghost: { spec: { systemPrompt: 'Keep my existing responsibilities' } },
        },
      ],
    },
  })
  const services = {
    personalAssistantAccountApi: createPersonalAssistantAccountApi({
      get,
    } as unknown as HttpClient),
  } as WorkbenchServices

  render(
    <PersonalAssistantAccountSetup services={services} userId={7} active>
      {assistant => <p>{assistant && assistantDefinitionName(assistant.definitions[0])}</p>}
    </PersonalAssistantAccountSetup>
  )

  expect(await screen.findByText('My existing assistant')).toBeInTheDocument()
  expect(screen.queryByTestId('personal-assistant-account-setup')).not.toBeInTheDocument()
})

test.each([false, true])(
  'retains a conflicting draft until the peer revision is explicitly reloaded (refresh fails: %s)',
  async refreshFails => {
    const role = { ...newStandInRole('mac', 'shared'), name: 'Shared role', prompt: 'Handle PRs' }
    let device = { ...blank, roles: [role] }
    const originalAccount: PersonalAssistantAccount = {
      ...account,
      revision: 'rev-1',
      definitions: [
        {
          roleId: '@primary',
          team: makeTeam('Default'),
          bot: { metadata: { ...account.defaultTeamRef, displayName: 'Default' } },
          ghost: { spec: { systemPrompt: 'Default instructions' } },
        },
        {
          roleId: role.id,
          team: makeTeam(role.name),
          bot: {
            metadata: { ...account.defaultTeamRef, displayName: role.name },
            spec: { execution_policy: { mode: 'fixed' as const, environment_id: 'mac' } },
          },
          ghost: { spec: { systemPrompt: role.prompt } },
        },
      ],
    }
    const peerUpdatedAccount: PersonalAssistantAccount = {
      ...originalAccount,
      revision: 'rev-2',
      definitions: [
        originalAccount.definitions[0],
        {
          roleId: role.id,
          team: makeTeam(role.name),
          bot: {
            metadata: { ...account.defaultTeamRef, displayName: role.name },
            spec: { execution_policy: { mode: 'fixed' as const, environment_id: 'cloud-1' } },
          },
          ghost: { spec: { systemPrompt: 'Review peer changes' } },
        },
      ],
    }
    const accepted: PersonalAssistantAccount = {
      ...peerUpdatedAccount,
      revision: 'rev-3',
      definitions: peerUpdatedAccount.definitions.map(definition =>
        definition.roleId === role.id
          ? {
              ...definition,
              bot: {
                ...definition.bot,
                metadata: { ...definition.bot.metadata, displayName: 'My edited name' },
              },
            }
          : definition
      ),
    }
    let latestAccount = originalAccount
    const get = vi.fn(async () => peerUpdatedAccount)
    if (refreshFails) get.mockRejectedValueOnce(new Error('Offline'))
    const updateDefinitions = vi
      .fn()
      .mockRejectedValueOnce(new ApiError('Conflict', 409))
      .mockResolvedValueOnce(accepted)
    const personalSave = vi.fn(async (_user: number, settings: PersonalStandInSettings) => {
      device = { ...settings, version: device.version + 1 }
      return device
    })
    const services = {
      personalAssistantAccountApi: { updateDefinitions, get },
      standInApi: {
        personalGet: async () => device,
        personalSave,
      },
    } as unknown as WorkbenchServices
    const projectedServices = personalAssistantDeviceSettings(
      services,
      () => latestAccount,
      next => {
        latestAccount = next
      }
    )
    const { result } = renderHook(() => usePersonalStandIn(projectedServices, 7, 'mac', 'mac'))
    await waitFor(() => expect(result.current.saved?.cloudDefinitionRevision).toBe('rev-1'))
    const editName = () =>
      act(() => result.current.updateRole(role.id, value => ({ ...value, name: 'My edited name' })))
    const change = { kind: 'update', roleId: role.id } as const
    editName()
    await act(async () => expect(await result.current.save(undefined, change)).toBeNull())
    expect(result.current.draft?.cloudDefinitionRevision).toBe('rev-1')
    expect(result.current.draft?.roles[0]).toMatchObject({
      name: 'My edited name',
      prompt: role.prompt,
      executionDeviceId: 'mac',
    })
    expect(result.current.error).toBeTruthy()
    await act(async () => expect(await result.current.save(undefined, change)).toBeNull())
    expect(personalSave).toHaveBeenCalledTimes(1)
    expect(updateDefinitions).toHaveBeenCalledTimes(1)

    act(() => result.current.reload())
    await waitFor(() => expect(result.current.draft?.cloudDefinitionRevision).toBe('rev-2'))
    expect(result.current.draft?.roles[0]).toMatchObject({
      name: role.name,
      prompt: 'Review peer changes',
      executionDeviceId: 'cloud-1',
    })
    editName()
    await act(async () =>
      expect(await result.current.save(undefined, change)).toMatchObject({
        cloudDefinitionRevision: 'rev-3',
      })
    )
    expect(updateDefinitions).toHaveBeenLastCalledWith('rev-2', [
      { roleId: '@primary', name: 'Default', prompt: 'Default instructions' },
      {
        roleId: role.id,
        name: 'My edited name',
        prompt: 'Review peer changes',
        executionDeviceId: 'cloud-1',
      },
    ])
  }
)

test('proposal projection aligns local drafts with cloud definitions without phantom add/remove diffs', async () => {
  const devRole = {
    ...newStandInRole('dev-mac', 'dev-role'),
    name: 'Dev Role',
    prompt: 'Local dev prompt',
    enabled: true,
  }
  const orphanRole = {
    ...newStandInRole('stale-unknown-device', 'orphan-role'),
    name: 'Orphan Legacy Role',
    prompt: 'Old orphan prompt',
    enabled: true,
  }
  const createdRole = {
    ...newStandInRole('dev-mac', 'created-role'),
    name: 'Created Role',
    prompt: 'Fresh role prompt',
    enabled: true,
  }
  const rawDevice: PersonalStandInSettings = {
    userId: 7,
    executionDeviceId: 'dev-mac',
    version: 10,
    primary: { enabled: true, prompt: 'Stale local primary prompt', preferences: '' },
    roles: [devRole, orphanRole],
  }
  const currentAccount: PersonalAssistantAccount = {
    ...account,
    definitions: [
      {
        roleId: '@primary',
        team: makeTeam('Default'),
        bot: {
          metadata: account.defaultTeamRef,
          spec: { execution_policy: { mode: 'local', environment_id: 'dev-mac' } },
        },
        ghost: { spec: { systemPrompt: 'Cloud primary prompt' } },
      },
      {
        roleId: devRole.id,
        team: makeTeam('Dev Role'),
        bot: {
          metadata: { name: 'dev-role-bot', namespace: 'default' },
          spec: { execution_policy: { mode: 'local', environment_id: 'dev-mac' } },
        },
        ghost: { spec: { systemPrompt: 'Cloud dev prompt' } },
      },
      {
        roleId: 'prod-role',
        team: makeTeam('Prod Role'),
        bot: {
          metadata: { name: 'prod-role-bot', namespace: 'default' },
          spec: { execution_policy: { mode: 'local', environment_id: 'prod-mac' } },
        },
        ghost: { spec: { systemPrompt: 'Prod duties' } },
      },
    ],
  }
  const workspaceProposal = {
    id: 'proposal-workspace',
    summary: 'Update Dev Role workspace',
    status: 'pending' as const,
    settings: {
      ...rawDevice,
      roles: [
        {
          ...devRole,
          workspace: {
            projectKey: 'demo-repo',
            executionMode: 'git_worktree' as const,
            branch: 'main',
          },
        },
        orphanRole,
      ],
    },
  }
  const addRemoveProposal = {
    id: 'proposal-add-remove',
    summary: 'Replace Dev Role with Created Role',
    status: 'pending' as const,
    settings: {
      ...rawDevice,
      roles: [orphanRole, createdRole],
    },
  }
  const rawPersonalGet = vi.fn(async () => rawDevice)
  const rawProposal = vi
    .fn()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(workspaceProposal)
    .mockResolvedValueOnce(addRemoveProposal)
  const api = personalAssistantDeviceSettings(
    {
      personalAssistantAccountApi: { updateDefinitions: vi.fn() },
      standInApi: {
        personalGet: rawPersonalGet,
        proposal: rawProposal,
      },
    } as unknown as WorkbenchServices,
    () => currentAccount,
    vi.fn(),
    '',
    deviceId => deviceId === 'dev-mac' || deviceId === 'prod-mac'
  ).standInApi!

  expect(await api.proposal(7, 'dev-mac')).toBeNull()
  expect(rawPersonalGet).not.toHaveBeenCalled()

  const projectedCurrent = await api.personalGet(7, 'dev-mac')
  const projectedWorkspaceProposal = await api.proposal(7, 'dev-mac')
  expect(projectedWorkspaceProposal).not.toBeNull()
  expect(projectedWorkspaceProposal!.settings.primary).toEqual(projectedCurrent.primary)
  expect(projectedWorkspaceProposal!.settings.roles.map(r => r.id)).toEqual([
    'dev-role',
    'prod-role',
  ])
  expect(projectedWorkspaceProposal!.settings.roles.find(r => r.id === 'prod-role')).toEqual(
    projectedCurrent.roles.find(r => r.id === 'prod-role')
  )
  expect(
    projectedWorkspaceProposal!.settings.roles.find(r => r.id === 'dev-role')?.workspace
  ).toEqual({
    projectKey: 'demo-repo',
    executionMode: 'git_worktree',
    branch: 'main',
  })

  const projectedAddRemove = await api.proposal(7, 'dev-mac')
  expect(projectedAddRemove!.settings.roles.map(r => r.id)).toEqual(['created-role', 'prod-role'])
  expect(projectedAddRemove!.settings.roles.find(r => r.id === 'prod-role')).toEqual(
    projectedCurrent.roles.find(r => r.id === 'prod-role')
  )
})

test('ordinary cloud role saves preserve account permissions and explicit changes use the account revision', async () => {
  const role = {
    ...newStandInRole('cloud-1', 'cloud-role'),
    name: 'Cloud assistant',
    prompt: 'Rule V1',
    version: 1,
    taskPermissions: { permissionMode: 'full-access', commandApproval: 'automatic' } as const,
    goalMode: false,
    workspace: { projectKey: 'device-only', executionMode: 'current_workspace' } as const,
  }
  const initialAccount: PersonalAssistantAccount = {
    ...account,
    revision: 'rev-1',
    definitions: [
      {
        roleId: '@primary',
        team: makeTeam('Default'),
        bot: {
          metadata: { ...account.defaultTeamRef, displayName: 'Default' },
          spec: { execution_policy: { mode: 'fixed', environment_id: 'cloud-1' } },
        },
        ghost: { spec: { systemPrompt: 'Default instructions' } },
      },
      {
        roleId: role.id,
        taskPermissions: { permissionMode: 'workspace-write', commandApproval: 'ai' },
        settings: { enabled: false, goalMode: true },
        team: makeTeam(role.name),
        bot: {
          metadata: { ...account.defaultTeamRef, displayName: role.name },
          spec: { execution_policy: { mode: 'fixed', environment_id: 'cloud-1' } },
        },
        ghost: { spec: { systemPrompt: role.prompt } },
      },
    ],
  }
  let device: PersonalStandInSettings = {
    ...blank,
    executionDeviceId: 'cloud-1',
    roles: [role],
  }
  let latestAccount = initialAccount
  const personalSave = vi.fn(async (_user: number, settings: PersonalStandInSettings) => {
    device = { ...settings, version: device.version + 1 }
    return device
  })
  const updateDefinitions = vi.fn(
    async (revision: string, defs: PersonalAssistantDefinitionInput[]) => ({
      ...latestAccount,
      revision: revision === 'rev-1' ? 'rev-2' : 'rev-3',
      definitions: latestAccount.definitions.map((definition, index) => ({
        ...definition,
        taskPermissions: defs[index]?.taskPermissions ?? definition.taskPermissions,
        settings: defs[index]?.settings ?? definition.settings,
        ghost: { spec: { systemPrompt: defs[index]?.prompt ?? '' } },
      })),
    })
  )
  const services = {
    personalAssistantAccountApi: { updateDefinitions, get: vi.fn(async () => latestAccount) },
    standInApi: {
      personalGet: async () => device,
      personalSave,
    },
  } as unknown as WorkbenchServices
  const projectedServices = personalAssistantDeviceSettings(
    services,
    () => latestAccount,
    next => {
      latestAccount = next
    }
  )
  const { result } = renderHook(() =>
    usePersonalStandIn(projectedServices, 7, 'cloud-1', 'local-mac')
  )
  await waitFor(() => expect(result.current.saved?.roles[0]?.prompt).toBe('Rule V1'))
  expect(result.current.saved?.roles[0]?.taskPermissions).toEqual({
    permissionMode: 'workspace-write',
    commandApproval: 'ai',
  })
  expect(result.current.saved?.roles[0]).toMatchObject({
    goalMode: true,
    workspace: role.workspace,
  })
  expect(result.current.saved?.roles[0]?.preferences).toBeUndefined()
  act(() => result.current.updateRole(role.id, value => ({ ...value, prompt: 'Rule V2' })))
  await act(async () =>
    expect(await result.current.save(undefined, { kind: 'update', roleId: role.id })).toMatchObject(
      { cloudDefinitionRevision: 'rev-2' }
    )
  )
  expect(personalSave).toHaveBeenCalledTimes(1)
  expect(personalSave.mock.calls[0]?.[1].roles).toEqual([
    expect.objectContaining({ id: role.id, prompt: 'Rule V2', executionDeviceId: 'cloud-1' }),
  ])
  expect(updateDefinitions.mock.calls[0]?.[1][1]).not.toHaveProperty('taskPermissions')
  expect(updateDefinitions.mock.calls[0]?.[1][1]).not.toHaveProperty('settings')
  const revoke = { permissionMode: 'read-only' } as const
  act(() => result.current.updateRole(role.id, value => ({ ...value, taskPermissions: revoke })))
  await act(async () => {
    await result.current.save(undefined, {
      kind: 'update',
      roleId: role.id,
      permissionEdit: {
        revision: 'rev-2',
        before: { permissionMode: 'workspace-write', commandApproval: 'ai' },
        only: true,
      },
    })
  })
  expect(updateDefinitions).toHaveBeenLastCalledWith('rev-2', [
    expect.objectContaining({ roleId: '@primary' }),
    expect.objectContaining({ roleId: role.id, taskPermissions: revoke }),
  ])
  expect(device.roles[0]?.taskPermissions).toEqual(role.taskPermissions)
  expect(personalSave).toHaveBeenCalledTimes(1)
  expect(result.current.saved?.roles[0]?.taskPermissions).toEqual(revoke)
  const edited = result.current.saved!
  await expect(
    projectedServices.standInApi!.personalSave(
      7,
      { ...edited, roles: [{ ...edited.roles[0], taskPermissions: role.taskPermissions }] },
      'cloud-1',
      undefined,
      {
        kind: 'update',
        roleId: role.id,
        permissionEdit: {
          revision: 'rev-3',
          before: { permissionMode: 'workspace-write' },
          only: true,
        },
      }
    )
  ).rejects.toMatchObject({ code: 'version_conflict' })
  const earlierPermission = initialAccount.definitions[1].taskPermissions
  latestAccount = {
    ...latestAccount,
    revision: 'rev-4',
    definitions: latestAccount.definitions.map(definition =>
      definition.roleId === role.id
        ? { ...definition, taskPermissions: earlierPermission }
        : definition
    ),
  }
  await expect(
    projectedServices.standInApi!.personalSave(
      7,
      { ...edited, cloudDefinitionRevision: 'rev-4' },
      'cloud-1',
      undefined,
      {
        kind: 'update',
        roleId: role.id,
        permissionEdit: { revision: 'rev-2', before: earlierPermission, only: true },
      }
    )
  ).rejects.toMatchObject({ code: 'version_conflict' })
  expect(personalSave).toHaveBeenCalledTimes(1)
  expect(updateDefinitions).toHaveBeenCalledTimes(2)
})

test('explicit permission edits promote only a verified device role without importing its grant', async () => {
  const role = {
    ...newStandInRole('mac', 'device-role'),
    name: 'Device role',
    taskPermissions: { permissionMode: 'full-access' } as const,
  }
  const grant = { permissionMode: 'workspace-write' } as const
  const device = { ...blank, roles: [role] }
  const personalSave = vi.fn()
  const updateDefinitions = vi.fn(async () => ({
    ...account,
    revision: 'promoted',
    definitions: [
      {
        roleId: role.id,
        bot: { metadata: { ...account.defaultTeamRef, displayName: role.name } },
        team: makeTeam(role.name),
        ghost: { spec: { systemPrompt: role.prompt } },
        taskPermissions: grant,
      },
    ],
  }))
  const services = {
    personalAssistantAccountApi: { updateDefinitions },
    standInApi: { personalGet: async () => device, personalSave },
  } as unknown as WorkbenchServices
  const api = personalAssistantDeviceSettings(services, () => account, vi.fn()).standInApi!
  const settings = await api.personalGet(7, 'mac')
  expect(settings.roles[0].taskPermissions).toBeUndefined()
  await expect(
    api.personalSave(
      7,
      { ...settings, roles: [{ ...settings.roles[0], taskPermissions: grant }] },
      'mac',
      undefined,
      {
        kind: 'update',
        roleId: role.id,
        permissionEdit: { revision: account.revision, only: true },
      }
    )
  ).resolves.toMatchObject({ cloudDefinitionRevision: 'promoted' })
  expect(updateDefinitions).toHaveBeenCalledExactlyOnceWith(account.revision, [
    {
      roleId: role.id,
      name: role.name,
      prompt: role.prompt,
      executionDeviceId: 'mac',
      taskPermissions: grant,
    },
  ])
  expect(personalSave).not.toHaveBeenCalled()
})

test('cloudOnly recovery saves update cloud definitions without writing to the device or overwriting cloud create conflicts', async () => {
  const newRole = {
    ...newStandInRole('mac', 'created-role'),
    name: 'Created role',
    prompt: 'Fresh prompt',
    taskPermissions: { permissionMode: 'full-access' } as const,
  }
  const device = { ...blank, version: 5, roles: [newRole] }
  let latestAccount: PersonalAssistantAccount = {
    ...account,
    revision: 'rev-1',
    definitions: [
      {
        roleId: '@primary',
        bot: { metadata: { ...account.defaultTeamRef, displayName: 'Primary' } },
        team: makeTeam('Primary'),
        ghost: { spec: { systemPrompt: 'Initial primary' } },
      },
    ],
  }
  const personalSave = vi.fn()
  const updateDefinitions = vi.fn(
    async (_revision: string, defs: Array<Record<string, unknown>>) => {
      latestAccount = {
        ...latestAccount,
        revision: `rev-${updateDefinitions.mock.calls.length + 1}`,
        definitions: defs.map(entry => ({
          roleId: entry.roleId as string,
          bot: {
            metadata: { ...account.defaultTeamRef, displayName: entry.name as string },
            spec: {
              execution_policy: {
                mode: 'fixed',
                environment_id: entry.executionDeviceId as string,
              },
            },
          },
          team: makeTeam((entry.name as string) || 'Assistant'),
          ghost: { spec: { systemPrompt: entry.prompt as string } },
          ...(entry.taskPermissions
            ? { taskPermissions: entry.taskPermissions as StandInRole['taskPermissions'] }
            : {}),
          ...(entry.settings
            ? {
                settings:
                  entry.settings as PersonalAssistantAccount['definitions'][number]['settings'],
              }
            : {}),
        })),
      }
      return latestAccount
    }
  )
  const services = {
    personalAssistantAccountApi: { updateDefinitions },
    standInApi: { personalGet: async () => device, personalSave },
  } as unknown as WorkbenchServices
  const api = personalAssistantDeviceSettings(
    services,
    () => latestAccount,
    next => {
      latestAccount = next
    }
  ).standInApi!

  const projected = await api.personalGet(7, 'mac')
  const syncedCreate = await api.personalSave(
    7,
    { ...projected, roles: [newRole] },
    'mac',
    undefined,
    { kind: 'create', roleId: newRole.id, cloudOnly: true }
  )
  expect(syncedCreate.version).toBe(5)
  expect(syncedCreate.cloudDefinitionRevision).toBe('rev-2')
  expect(personalSave).not.toHaveBeenCalled()
  expect(updateDefinitions).toHaveBeenCalledTimes(1)

  // Idempotent retry when cloud already matches makes zero additional cloud writes.
  const idempotent = await api.personalSave(
    7,
    { ...syncedCreate, roles: [newRole] },
    'mac',
    undefined,
    { kind: 'create', roleId: newRole.id, cloudOnly: true }
  )
  expect(idempotent.cloudDefinitionRevision).toBe('rev-2')
  expect(updateDefinitions).toHaveBeenCalledTimes(1)

  // Conflicting cloud edit on the same created role id is rejected.
  await expect(
    api.personalSave(
      7,
      { ...syncedCreate, roles: [{ ...newRole, prompt: 'Different prompt' }] },
      'mac',
      undefined,
      { kind: 'create', roleId: newRole.id, cloudOnly: true }
    )
  ).rejects.toMatchObject({ code: 'version_conflict' })

  // Retired role cannot be recreated via cloudOnly create.
  latestAccount = {
    ...latestAccount,
    revision: 'rev-retired',
    definitions: latestAccount.definitions.filter(d => d.roleId !== newRole.id),
    retiredRoleIds: [newRole.id],
  }
  await expect(
    api.personalSave(
      7,
      { ...syncedCreate, cloudDefinitionRevision: 'rev-retired', roles: [newRole] },
      'mac',
      undefined,
      { kind: 'create', roleId: newRole.id, cloudOnly: true }
    )
  ).rejects.toMatchObject({ code: 'version_conflict' })
  expect(personalSave).not.toHaveBeenCalled()
})
