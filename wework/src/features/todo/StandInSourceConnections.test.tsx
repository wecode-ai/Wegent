import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef, useState } from 'react'
import { expect, test, vi } from 'vitest'
import {
  newStandInPrimaryRole,
  STAND_IN_DINGTALK_PROVIDER,
  type StandInRole,
  type StandInSourceConnection,
} from '@/api/personalStandIn'
import { personalStandInFixture } from './personalStandInSettings.testFixtures'
import { ConnectionScopeNavigation } from './connectionScopeNavigation'
import { StandInSourceConnections } from './StandInSourceConnections'

test('adds or edits one DingTalk scope at a time without changing another account', () => {
  const base = {
    providerId: STAND_IN_DINGTALK_PROVIDER,
    profile: 'work',
    id: '*',
    scope: 'all' as const,
    policy: { automatic: true, askBeforeAct: true },
  }
  const sources: StandInSourceConnection[] = [
    {
      ...base,
      kind: 'group',
      name: 'Groups',
      collectionKey: 'all-messages',
      excludedResources: [{ id: 'excluded-group', name: 'Excluded group' }],
    },
    { ...base, kind: 'direct', name: 'Other account', profile: 'previous' },
    { ...base, kind: 'direct', name: 'Contacts' },
  ]
  const { services } = personalStandInFixture()
  const api = services.standInApi!
  let draft: StandInRole = { ...newStandInPrimaryRole('local'), connections: sources }
  function Editor() {
    const [role, setRole] = useState(draft)
    const scopeBack = useRef<(() => void) | null>(null)
    return (
      <ConnectionScopeNavigation value={{ list: scopeBack, setTitle: () => {} }}>
        <button type="button" onClick={() => scopeBack.current?.()}>
          Back
        </button>
        <StandInSourceConnections
          role={role}
          savedConnections={sources}
          provider={{
            id: STAND_IN_DINGTALK_PROVIDER,
            displayName: 'DingTalk',
            resourceKinds: ['group', 'direct'],
            allResourceKinds: ['group', 'direct'],
            dependencies: [],
            availability: { status: 'ready', profile: 'work' },
          }}
          deviceId="local"
          localDeviceId="local"
          disabled={false}
          api={api}
          onChange={next => {
            draft = next
            setRole(next)
          }}
        />
      </ConnectionScopeNavigation>
    )
  }
  render(<Editor />)
  expect(screen.queryByTestId('stand-in-dingtalk-query')).not.toBeInTheDocument()
  expect(screen.queryByTestId('stand-in-dingtalk-kind-group')).not.toBeInTheDocument()
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-open-scope-group-*'))
  expect(screen.getByTestId('stand-in-dingtalk-result-excluded-group')).toBeChecked()
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(draft.connections).toEqual(sources)
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-add-scope'))
  expect(screen.queryByTestId('stand-in-dingtalk-query')).not.toBeInTheDocument()
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-scope-all'))
  expect(screen.queryByTestId('stand-in-dingtalk-query')).not.toBeInTheDocument()
  expect(screen.queryByTestId('stand-in-dingtalk-scope-all-direct')).not.toBeInTheDocument()
  const group = draft.connections?.find(row => row.profile === 'work' && row.kind === 'group')
  expect(group).toMatchObject({ id: '*', scope: 'all', collectionKey: 'all-messages' })
  expect(group?.excludedResources).toBeUndefined()
  expect(draft.connections?.some(row => row.profile === 'work' && row.kind === 'direct')).toBe(true)
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-kind-group'))
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-open-all-scope-remove'))
  expect(
    screen.getByTestId('stand-in-dingtalk-open-scope-group-*-pending-removal')
  ).toBeInTheDocument()
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-open-scope-group-*-undo-remove'))
  expect(draft.connections).toEqual([sources[0], sources[1]])
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-open-scope-group-*-remove'))
  expect(draft.connections).toEqual([sources[1]])
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-add-scope'))
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-kind-direct'))
  expect(screen.queryByTestId('stand-in-dingtalk-query')).not.toBeInTheDocument()
  expect(screen.queryByTestId('stand-in-dingtalk-kind-group')).not.toBeInTheDocument()
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-choose-selected'))
  expect(screen.getByTestId('stand-in-dingtalk-query')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(draft.connections).toEqual([sources[1]])
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-add-scope'))
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-scope-all'))
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-open-all-scope-remove'))
  expect(draft.connections).toEqual([sources[1]])
})

test('prefers profile over sha256 accountId and exposes refresh for unauthorized remote devices', () => {
  const { services } = personalStandInFixture()
  const api = services.standInApi!
  const role: StandInRole = { ...newStandInPrimaryRole('cloud-1'), connections: [] }
  const hash = 'a'.repeat(64)
  const { rerender } = render(
    <StandInSourceConnections
      role={role}
      provider={{
        id: STAND_IN_DINGTALK_PROVIDER,
        displayName: 'DingTalk',
        resourceKinds: ['group', 'direct'],
        allResourceKinds: ['group', 'direct'],
        dependencies: [],
        availability: {
          status: 'ready',
          profile: 'corp1:user1',
          accountId: hash,
        },
      }}
      deviceId="cloud-1"
      localDeviceId="local"
      disabled={false}
      api={api}
      onChange={() => {}}
    />
  )
  expect(screen.getByText('corp1:user1')).toBeInTheDocument()
  expect(screen.queryByText(hash)).not.toBeInTheDocument()

  const onReady = vi.fn()
  rerender(
    <StandInSourceConnections
      role={role}
      provider={{
        id: STAND_IN_DINGTALK_PROVIDER,
        displayName: 'DingTalk',
        resourceKinds: ['group', 'direct'],
        allResourceKinds: ['group', 'direct'],
        dependencies: [],
        authTarget: { pluginKey: 'dingtalk', connectorSlug: 'dingtalk' },
        availability: { status: 'auth_required' },
      }}
      deviceId="cloud-1"
      localDeviceId="local"
      disabled={false}
      api={api}
      onChange={() => {}}
      onReady={onReady}
    />
  )
  expect(screen.getByTestId('stand-in-dingtalk-authorization')).toBeInTheDocument()
  expect(screen.getByTestId('stand-in-dingtalk-connect')).toBeInTheDocument()
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-refresh'))
  expect(onReady).toHaveBeenCalledTimes(1)

  rerender(
    <StandInSourceConnections
      role={role}
      provider={{
        id: STAND_IN_DINGTALK_PROVIDER,
        displayName: 'DingTalk',
        resourceKinds: ['group', 'direct'],
        allResourceKinds: ['group', 'direct'],
        dependencies: [],
        availability: { status: 'auth_required' },
      }}
      deviceId="cloud-1"
      localDeviceId="local"
      disabled={false}
      api={api}
      onChange={() => {}}
      onReady={onReady}
    />
  )
  expect(screen.queryByTestId('stand-in-dingtalk-connect')).not.toBeInTheDocument()
  expect(screen.getByTestId('stand-in-dingtalk-refresh')).toBeInTheDocument()
})

test('remote inline login prepares local dependencies and polls until the remote device becomes ready', async () => {
  const { createSourceConnectionsModel } = await import('./sourceConnectionsModel')
  const { services } = personalStandInFixture()
  const installConnectionDependencies = vi.fn().mockResolvedValue({ success: true })
  const connectionProviders = vi
    .fn()
    .mockResolvedValueOnce({
      items: [
        {
          id: STAND_IN_DINGTALK_PROVIDER,
          displayName: 'DingTalk',
          resourceKinds: ['group', 'direct'],
          dependencies: [{ alias: 'dingtalk', status: 'missing' }],
          availability: { status: 'dependency_missing' },
        },
      ],
    })
    .mockResolvedValueOnce({
      items: [
        {
          id: STAND_IN_DINGTALK_PROVIDER,
          displayName: 'DingTalk',
          resourceKinds: ['group', 'direct'],
          dependencies: [{ alias: 'dingtalk', status: 'ready' }],
          availability: { status: 'ready' },
        },
      ],
    })
  const api = {
    ...services.standInApi!,
    connectionProviders,
    installConnectionDependencies,
  }
  const role: StandInRole = { ...newStandInPrimaryRole('cloud-1'), connections: [] }
  const onReady = vi.fn()
  const checkManagedAuth = vi
    .fn()
    .mockRejectedValueOnce(
      Object.assign(new Error('not installed'), { code: 'plugin_not_installed' })
    )
    .mockResolvedValue({
      status: 'need_login',
      localAvailable: false,
      managedState: 'needs_auth',
      actionScope: 'managed',
    })
  const baseInput = {
    role,
    provider: {
      id: STAND_IN_DINGTALK_PROVIDER,
      displayName: 'DingTalk',
      resourceKinds: ['group', 'direct'],
      allResourceKinds: ['group', 'direct'],
      dependencies: [{ alias: 'dingtalk', status: 'ready' }],
      authTarget: { pluginKey: 'dingtalk', connectorSlug: 'dingtalk' },
      availability: { status: 'auth_required' },
    },
    api,
    deviceId: 'cloud-1',
    localDeviceId: 'local',
    disabled: false,
    onChange: () => {},
    onReady,
    checkManagedAuth,
    allResourcesLabel: 'All',
    allMessagesLabel: 'All messages',
    remoteSyncIntervalMs: 10,
    remoteSyncMaxAttempts: 3,
  }
  const model = createSourceConnectionsModel(baseInput)
  const unsubscribe = model.subscribe(() => {}, baseInput)
  try {
    await model.openAuth()
    expect(installConnectionDependencies).toHaveBeenCalledExactlyOnceWith(
      'local',
      STAND_IN_DINGTALK_PROVIDER,
      ['dingtalk']
    )
    expect(model.getSnapshot().authOpen).toBe(true)

    model.authorized()
    expect(model.getSnapshot()).toMatchObject({ authOpen: false, syncing: true })
    await waitFor(() => expect(onReady.mock.calls.length).toBeGreaterThanOrEqual(2))

    const stopReady = model.subscribe(() => {}, {
      ...baseInput,
      provider: {
        ...baseInput.provider,
        availability: { status: 'ready', profile: 'corp1:user1' },
      },
    })
    try {
      expect(model.getSnapshot().syncing).toBe(false)
    } finally {
      stopReady()
    }
  } finally {
    unsubscribe()
  }
})

test('remote refresh clears a stored connector_auth_required error and restores the connection view', async () => {
  const { services } = personalStandInFixture()
  const api = {
    ...services.standInApi!,
    searchConnectionResources: vi.fn().mockRejectedValueOnce(
      Object.assign(new Error('Authorize the account'), {
        code: 'connector_auth_required',
      })
    ),
  }
  const role: StandInRole = { ...newStandInPrimaryRole('cloud-1'), connections: [] }
  const onReady = vi.fn()
  render(
    <StandInSourceConnections
      role={role}
      provider={{
        id: STAND_IN_DINGTALK_PROVIDER,
        displayName: 'DingTalk',
        resourceKinds: ['group', 'direct'],
        allResourceKinds: ['group', 'direct'],
        dependencies: [],
        authTarget: { pluginKey: 'dingtalk', connectorSlug: 'dingtalk-access' },
        availability: {
          status: 'ready',
          profile: 'corp1:user1',
        },
      }}
      deviceId="cloud-1"
      localDeviceId="local"
      disabled={false}
      api={api}
      onChange={() => {}}
      onReady={onReady}
    />
  )

  fireEvent.click(screen.getByTestId('stand-in-dingtalk-add-scope'))
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-kind-group'))
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-choose-selected'))
  fireEvent.change(screen.getByTestId('stand-in-dingtalk-query'), { target: { value: 'ops' } })
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-search'))

  await waitFor(() =>
    expect(screen.getByTestId('stand-in-dingtalk-authorization')).toBeInTheDocument()
  )
  fireEvent.click(screen.getByTestId('stand-in-dingtalk-refresh'))

  expect(onReady).toHaveBeenCalledTimes(1)
  expect(screen.queryByTestId('stand-in-dingtalk-authorization')).not.toBeInTheDocument()
  expect(screen.getByTestId('stand-in-dingtalk-connections')).toBeInTheDocument()
})

test('remote sync awaits each slow check before refreshing and keeps syncing until the final check settles', async () => {
  const { createSourceConnectionsModel } = await import('./sourceConnectionsModel')
  const { services } = personalStandInFixture()
  const firstCheck = Promise.withResolvers<void>()
  const secondCheck = Promise.withResolvers<void>()
  const onReady = vi
    .fn<() => Promise<void>>()
    .mockImplementationOnce(() => firstCheck.promise)
    .mockImplementationOnce(() => secondCheck.promise)
  const role: StandInRole = { ...newStandInPrimaryRole('cloud-1'), connections: [] }
  const input = {
    role,
    provider: {
      id: STAND_IN_DINGTALK_PROVIDER,
      displayName: 'DingTalk',
      resourceKinds: ['group', 'direct'],
      allResourceKinds: ['group', 'direct'],
      dependencies: [],
      authTarget: { pluginKey: 'dingtalk', connectorSlug: 'dingtalk' },
      availability: { status: 'auth_required' },
    },
    api: services.standInApi!,
    deviceId: 'cloud-1',
    localDeviceId: 'local',
    disabled: false,
    onChange: () => {},
    onReady,
    allResourcesLabel: 'All',
    allMessagesLabel: 'All messages',
    remoteSyncIntervalMs: 15,
    remoteSyncMaxAttempts: 2,
  }
  const model = createSourceConnectionsModel(input)
  const unsubscribe = model.subscribe(() => {}, input)
  try {
    model.authorized()
    expect(model.getSnapshot().syncing).toBe(true)
    expect(onReady).toHaveBeenCalledTimes(1)

    await new Promise(resolve => setTimeout(resolve, 40))
    expect(onReady).toHaveBeenCalledTimes(1)
    expect(model.getSnapshot().syncing).toBe(true)

    firstCheck.resolve()
    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(2))
    expect(model.getSnapshot().syncing).toBe(true)

    await new Promise(resolve => setTimeout(resolve, 30))
    expect(model.getSnapshot().syncing).toBe(true)

    secondCheck.resolve()
    await waitFor(() => expect(model.getSnapshot().syncing).toBe(false))
  } finally {
    firstCheck.resolve()
    secondCheck.resolve()
    unsubscribe()
  }
})

test('remote login surfaces local catalog read failure with retry instead of opening auth dialog', async () => {
  const authApi = await import('@/api/local/localConnectorAuth')
  const healthSpy = vi
    .spyOn(authApi, 'localConnectorAuthHealth')
    .mockRejectedValueOnce(
      Object.assign(new Error('not installed'), { code: 'plugin_not_installed' })
    )
    .mockResolvedValue({
      status: 'need_login',
      localAvailable: false,
      managedState: 'needs_auth',
      actionScope: 'managed',
    })
  const { services } = personalStandInFixture()
  const connectionProviders = vi
    .fn()
    .mockRejectedValueOnce(Object.assign(new Error('device offline'), { code: 'device_offline' }))
    .mockResolvedValueOnce({
      items: [
        {
          id: STAND_IN_DINGTALK_PROVIDER,
          displayName: 'DingTalk',
          resourceKinds: ['group', 'direct'],
          dependencies: [{ alias: 'dingtalk', status: 'ready' }],
          availability: { status: 'ready' },
        },
      ],
    })
  const api = {
    ...services.standInApi!,
    connectionProviders,
  }
  const role: StandInRole = { ...newStandInPrimaryRole('cloud-1'), connections: [] }
  try {
    render(
      <StandInSourceConnections
        role={role}
        provider={{
          id: STAND_IN_DINGTALK_PROVIDER,
          displayName: 'DingTalk',
          resourceKinds: ['group', 'direct'],
          allResourceKinds: ['group', 'direct'],
          dependencies: [{ alias: 'dingtalk', status: 'ready' }],
          authTarget: { pluginKey: 'dingtalk', connectorSlug: 'dingtalk' },
          availability: { status: 'auth_required' },
        }}
        deviceId="cloud-1"
        localDeviceId="local"
        disabled={false}
        api={api}
        onChange={() => {}}
        onReady={() => {}}
      />
    )

    await waitFor(() => expect(screen.getByTestId('stand-in-dingtalk-connect')).toBeEnabled())
    fireEvent.click(screen.getByTestId('stand-in-dingtalk-connect'))
    await waitFor(() =>
      expect(screen.getByTestId('stand-in-dingtalk-prepare-error')).toBeInTheDocument()
    )
    expect(screen.getByTestId('stand-in-dingtalk-prepare-retry')).toBeInTheDocument()
    expect(screen.queryByTestId('local-connector-auth-dialog')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('stand-in-dingtalk-prepare-retry'))
    await waitFor(() =>
      expect(screen.getByTestId('local-connector-auth-dialog')).toBeInTheDocument()
    )
    expect(connectionProviders).toHaveBeenCalledTimes(2)
  } finally {
    healthSpy.mockRestore()
  }
})

test('remote login installs missing and enables disabled dependencies and blocks auth until all are ready', async () => {
  const { createSourceConnectionsModel } = await import('./sourceConnectionsModel')
  const { services } = personalStandInFixture()
  const installConnectionDependencies = vi.fn().mockResolvedValue({ success: true })
  const enableConnectionDependencies = vi.fn().mockResolvedValue({ success: true })
  const connectionProviders = vi
    .fn()
    .mockResolvedValueOnce({
      items: [
        {
          id: STAND_IN_DINGTALK_PROVIDER,
          displayName: 'DingTalk',
          resourceKinds: ['group', 'direct'],
          dependencies: [
            { alias: 'dep-missing', status: 'missing' },
            { alias: 'dep-disabled', status: 'disabled' },
          ],
          availability: { status: 'dependency_missing' },
        },
      ],
    })
    .mockResolvedValueOnce({
      items: [
        {
          id: STAND_IN_DINGTALK_PROVIDER,
          displayName: 'DingTalk',
          resourceKinds: ['group', 'direct'],
          dependencies: [
            { alias: 'dep-missing', status: 'ready' },
            { alias: 'dep-disabled', status: 'disabled' },
          ],
          availability: { status: 'dependency_disabled' },
        },
      ],
    })
    .mockResolvedValueOnce({
      items: [
        {
          id: STAND_IN_DINGTALK_PROVIDER,
          displayName: 'DingTalk',
          resourceKinds: ['group', 'direct'],
          dependencies: [
            { alias: 'dep-missing', status: 'ready' },
            { alias: 'dep-disabled', status: 'incompatible' },
          ],
          availability: { status: 'dependency_incompatible' },
        },
      ],
    })
  const api = {
    ...services.standInApi!,
    connectionProviders,
    installConnectionDependencies,
    enableConnectionDependencies,
  }
  const role: StandInRole = { ...newStandInPrimaryRole('cloud-1'), connections: [] }
  const input = {
    role,
    provider: {
      id: STAND_IN_DINGTALK_PROVIDER,
      displayName: 'DingTalk',
      resourceKinds: ['group', 'direct'],
      allResourceKinds: ['group', 'direct'],
      dependencies: [
        { alias: 'dep-missing', status: 'ready' },
        { alias: 'dep-disabled', status: 'ready' },
      ],
      authTarget: { pluginKey: 'dingtalk', connectorSlug: 'dingtalk' },
      availability: { status: 'auth_required' },
    },
    api,
    deviceId: 'cloud-1',
    localDeviceId: 'local',
    disabled: false,
    onChange: () => {},
    allResourcesLabel: 'All',
    allMessagesLabel: 'All messages',
  }
  const model = createSourceConnectionsModel(input)
  const unsubscribe = model.subscribe(() => {}, input)
  try {
    await model.openAuth()
    expect(installConnectionDependencies).toHaveBeenCalledExactlyOnceWith(
      'local',
      STAND_IN_DINGTALK_PROVIDER,
      ['dep-missing']
    )
    expect(enableConnectionDependencies).toHaveBeenCalledExactlyOnceWith(
      'local',
      STAND_IN_DINGTALK_PROVIDER,
      ['dep-disabled']
    )
    expect(connectionProviders).toHaveBeenCalledTimes(3)
    expect(model.getSnapshot().authOpen).toBe(false)
    expect(model.getSnapshot().error).toMatchObject({ source: 'prepare' })
  } finally {
    unsubscribe()
  }
})

test('remote sync stops within the overall wall-clock timeout even when readiness checks hang', async () => {
  const { createSourceConnectionsModel } = await import('./sourceConnectionsModel')
  const { services } = personalStandInFixture()
  const onReady = vi.fn(() => new Promise<void>(() => {}))
  const role: StandInRole = { ...newStandInPrimaryRole('cloud-1'), connections: [] }
  const input = {
    role,
    provider: {
      id: STAND_IN_DINGTALK_PROVIDER,
      displayName: 'DingTalk',
      resourceKinds: ['group', 'direct'],
      allResourceKinds: ['group', 'direct'],
      dependencies: [],
      authTarget: { pluginKey: 'dingtalk', connectorSlug: 'dingtalk' },
      availability: { status: 'auth_required' },
    },
    api: services.standInApi!,
    deviceId: 'cloud-1',
    localDeviceId: 'local',
    disabled: false,
    onChange: () => {},
    onReady,
    allResourcesLabel: 'All',
    allMessagesLabel: 'All messages',
    remoteSyncIntervalMs: 10,
    remoteSyncMaxAttempts: 15,
    remoteSyncTimeoutMs: 40,
  }
  const model = createSourceConnectionsModel(input)
  const unsubscribe = model.subscribe(() => {}, input)
  try {
    model.authorized()
    expect(model.getSnapshot().syncing).toBe(true)
    await waitFor(() => expect(model.getSnapshot().syncing).toBe(false), { timeout: 500 })
    expect(onReady).toHaveBeenCalledTimes(1)
  } finally {
    unsubscribe()
  }
})

test('remote sync enforces its deadline with a monotonic clock even if wall-clock time jumps backward', async () => {
  const { createSourceConnectionsModel } = await import('./sourceConnectionsModel')
  const { services } = personalStandInFixture()
  const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
  const onReady = vi.fn(async () => {
    // Jump wall clock backward by an hour on every check.
    dateNowSpy.mockReturnValue(1_000_000 - 3_600_000)
  })
  const role: StandInRole = { ...newStandInPrimaryRole('cloud-1'), connections: [] }
  const input = {
    role,
    provider: {
      id: STAND_IN_DINGTALK_PROVIDER,
      displayName: 'DingTalk',
      resourceKinds: ['group', 'direct'],
      allResourceKinds: ['group', 'direct'],
      dependencies: [],
      authTarget: { pluginKey: 'dingtalk', connectorSlug: 'dingtalk' },
      availability: { status: 'auth_required' },
    },
    api: services.standInApi!,
    deviceId: 'cloud-1',
    localDeviceId: 'local',
    disabled: false,
    onChange: () => {},
    onReady,
    allResourcesLabel: 'All',
    allMessagesLabel: 'All messages',
    remoteSyncIntervalMs: 15,
    remoteSyncMaxAttempts: 50,
    remoteSyncTimeoutMs: 45,
  }
  const model = createSourceConnectionsModel(input)
  const unsubscribe = model.subscribe(() => {}, input)
  try {
    model.authorized()
    await waitFor(() => expect(model.getSnapshot().syncing).toBe(false), { timeout: 500 })
    expect(onReady.mock.calls.length).toBeLessThan(10)
  } finally {
    dateNowSpy.mockRestore()
    unsubscribe()
  }
})

test('remote auth probes managed cloud health, forwards managed_recovery metadata, and guards in-progress states', async () => {
  const { createSourceConnectionsModel, readCachedManagedAuthState } =
    await import('./sourceConnectionsModel')
  const { services } = personalStandInFixture()
  const checkManagedAuth = vi
    .fn()
    .mockResolvedValueOnce({
      status: 'need_login',
      localAvailable: true,
      managedState: 'needs_auth',
      actionScope: 'managed',
      accountId: 'corp:user-1',
      connectionId: 'conn-1',
    })
    .mockResolvedValueOnce({
      status: 'recovering',
      localAvailable: true,
      managedState: 'recovering',
      actionScope: 'managed',
      accountId: 'corp:user-1',
      connectionId: 'conn-1',
    })
  const provider = {
    id: STAND_IN_DINGTALK_PROVIDER,
    displayName: 'DingTalk',
    resourceKinds: ['group', 'direct'],
    allResourceKinds: ['group', 'direct'],
    dependencies: [],
    authTarget: { pluginKey: 'dingtalk', connectorSlug: 'dingtalk' },
    availability: { status: 'auth_required' },
  }
  const role: StandInRole = { ...newStandInPrimaryRole('cloud-1'), connections: [] }
  const input = {
    role,
    provider,
    api: services.standInApi!,
    deviceId: 'cloud-1',
    localDeviceId: 'local',
    disabled: false,
    onChange: () => {},
    onReady: () => {},
    checkManagedAuth,
    allResourcesLabel: 'All',
    allMessagesLabel: 'All messages',
  }
  const model = createSourceConnectionsModel(input)
  const unsubscribe = model.subscribe(() => {}, input)
  try {
    await waitFor(() =>
      expect(model.getSnapshot().managedAuth).toMatchObject({
        kind: 'managed',
        state: 'local_only',
      })
    )
    expect(checkManagedAuth).toHaveBeenCalledWith(
      { pluginKey: 'dingtalk', connectorSlug: 'dingtalk', purpose: 'managed_recovery' },
      { bypassCache: false, prepareRuntime: false }
    )
    expect(model.authDialogTarget()).toEqual({
      pluginKey: 'dingtalk',
      connectorSlug: 'dingtalk',
      purpose: 'managed_recovery',
      actionScope: 'managed',
      accountId: 'corp:user-1',
      connectionId: 'conn-1',
    })
    expect(readCachedManagedAuthState(services.standInApi, 'cloud-1', provider)).toBe('local_only')

    // Re-probing in openAuth observes recovering and avoids opening a duplicate login dialog.
    await model.openAuth()
    expect(model.getSnapshot().managedAuth).toMatchObject({
      kind: 'managed',
      state: 'recovering',
    })
    expect(model.getSnapshot().authOpen).toBe(false)
    expect(readCachedManagedAuthState(services.standInApi, 'cloud-1', provider)).toBe('recovering')
  } finally {
    unsubscribe()
  }
})

test('remote auth preserves local actionScope and blocks login on probe failure, disabled, or already-connected states', async () => {
  const { createSourceConnectionsModel } = await import('./sourceConnectionsModel')
  const { services } = personalStandInFixture()
  const onReady = vi.fn()
  const checkManagedAuth = vi
    .fn()
    .mockResolvedValueOnce({ status: 'need_login', actionScope: 'local' })
    .mockResolvedValueOnce({ status: 'need_login', actionScope: 'local' })
    .mockResolvedValueOnce({
      status: 'error',
      managedState: 'unavailable',
      probeOutcome: 'retryable_failure',
      actionScope: 'managed',
    })
    .mockResolvedValueOnce({
      status: 'error',
      managedState: 'disabled',
      actionScope: 'managed',
    })
    .mockResolvedValueOnce({
      status: 'ok',
      managedState: 'ready',
      actionScope: 'managed',
    })
  const role: StandInRole = { ...newStandInPrimaryRole('cloud-1'), connections: [] }
  const input = {
    role,
    provider: {
      id: STAND_IN_DINGTALK_PROVIDER,
      displayName: 'DingTalk',
      resourceKinds: ['group', 'direct'],
      allResourceKinds: ['group', 'direct'],
      dependencies: [],
      authTarget: { pluginKey: 'dingtalk', connectorSlug: 'dingtalk' },
      availability: { status: 'auth_required' },
    },
    api: services.standInApi!,
    deviceId: 'cloud-1',
    localDeviceId: 'local',
    disabled: false,
    onChange: () => {},
    onReady,
    checkManagedAuth,
    remoteSyncIntervalMs: 10,
    remoteSyncMaxAttempts: 1,
    remoteSyncTimeoutMs: 40,
    allResourcesLabel: 'All',
    allMessagesLabel: 'All messages',
  }
  const model = createSourceConnectionsModel(input)
  const unsubscribe = model.subscribe(() => {}, input)
  try {
    await waitFor(() =>
      expect(model.getSnapshot().managedAuth).toEqual({
        kind: 'local',
        state: 'disconnected',
        actionScope: 'local',
      })
    )
    expect(model.authDialogTarget()).toEqual({
      pluginKey: 'dingtalk',
      connectorSlug: 'dingtalk',
      purpose: 'local',
      actionScope: 'local',
    })

    await model.openAuth()
    expect(model.getSnapshot().authOpen).toBe(true)
    expect(model.authDialogTarget()).toEqual({
      pluginKey: 'dingtalk',
      connectorSlug: 'dingtalk',
      purpose: 'local',
      actionScope: 'local',
    })

    // Closing re-probes and observes probe failure: must block login instead of allowing managed auth.
    model.closeAuth()
    await waitFor(() => expect(model.getSnapshot().managedAuth?.kind).toBe('probe_failed'))
    await model.openAuth()
    expect(model.getSnapshot().authOpen).toBe(false)

    // Refreshing observes disabled: must stay blocked from login.
    model.refreshAuthorization()
    await waitFor(() =>
      expect(model.getSnapshot().managedAuth).toMatchObject({ kind: 'managed', state: 'disabled' })
    )
    await model.openAuth()
    expect(model.getSnapshot().authOpen).toBe(false)

    // Refreshing observes connected: must trigger remote sync instead of opening a duplicate login dialog.
    model.refreshAuthorization()
    await waitFor(() =>
      expect(model.getSnapshot().managedAuth).toMatchObject({ kind: 'managed', state: 'connected' })
    )
    const readyCallsBefore = onReady.mock.calls.length
    await model.openAuth()
    expect(model.getSnapshot().authOpen).toBe(false)
    await waitFor(() => expect(onReady.mock.calls.length).toBeGreaterThan(readyCallsBefore))
  } finally {
    unsubscribe()
  }
})

test('remote StandInSourceConnections renders local_only, waiting_source, disabled, connected, and probe_failed without allowing invalid login', async () => {
  const authApi = await import('@/api/local/localConnectorAuth')
  const healthSpy = vi
    .spyOn(authApi, 'localConnectorAuthHealth')
    .mockResolvedValueOnce({
      status: 'need_login',
      localAvailable: true,
      managedState: 'needs_auth',
      actionScope: 'managed',
    })
    .mockResolvedValueOnce({
      status: 'waiting_source',
      managedState: 'waiting_source',
      actionScope: 'managed',
    })
    .mockResolvedValueOnce({
      status: 'error',
      managedState: 'disabled',
      actionScope: 'managed',
    })
    .mockResolvedValueOnce({
      status: 'ok',
      managedState: 'ready',
      actionScope: 'managed',
    })
    .mockResolvedValueOnce({
      status: 'error',
      managedState: 'unavailable',
      probeOutcome: 'retryable_failure',
      actionScope: 'managed',
    })
  const { services } = personalStandInFixture()
  const role: StandInRole = { ...newStandInPrimaryRole('cloud-1'), connections: [] }
  const provider = {
    id: STAND_IN_DINGTALK_PROVIDER,
    displayName: 'DingTalk',
    resourceKinds: ['group', 'direct'],
    allResourceKinds: ['group', 'direct'],
    dependencies: [],
    authTarget: { pluginKey: 'dingtalk', connectorSlug: 'dingtalk' },
    availability: { status: 'auth_required' },
  }
  try {
    render(
      <StandInSourceConnections
        role={role}
        provider={provider}
        deviceId="cloud-1"
        localDeviceId="local"
        disabled={false}
        api={services.standInApi!}
        onChange={() => {}}
        onReady={() => {}}
      />
    )
    await waitFor(() =>
      expect(screen.getByTestId('stand-in-dingtalk-authorization')).toHaveTextContent(
        /Available on this device|本机可用，云端尚未授权/
      )
    )
    expect(screen.getByTestId('stand-in-dingtalk-connect')).toHaveTextContent(
      /Connect cloud|连接云端/
    )
    expect(screen.queryByText(/Disconnect|退出登录|断开云端/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('stand-in-dingtalk-refresh'))
    await waitFor(() =>
      expect(screen.getByTestId('stand-in-dingtalk-authorization')).toHaveTextContent(
        /Waiting for your source device|等待本机上线以恢复云端授权/
      )
    )
    expect(screen.queryByTestId('stand-in-dingtalk-connect')).not.toBeInTheDocument()
    expect(screen.getByTestId('stand-in-dingtalk-refresh')).toHaveTextContent(
      /Check again|重新检查/
    )

    fireEvent.click(screen.getByTestId('stand-in-dingtalk-refresh'))
    await waitFor(() =>
      expect(screen.getByTestId('stand-in-dingtalk-authorization')).toHaveTextContent(
        /Cloud authorization is disabled|云端授权已停用/
      )
    )
    expect(screen.queryByTestId('stand-in-dingtalk-connect')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('stand-in-dingtalk-refresh'))
    await waitFor(() =>
      expect(screen.getByTestId('stand-in-dingtalk-authorization')).toHaveTextContent(
        /Cloud authorization is connected|云端已授权，等待执行设备同步/
      )
    )
    expect(screen.queryByTestId('stand-in-dingtalk-connect')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('stand-in-dingtalk-refresh'))
    await waitFor(() =>
      expect(screen.getByTestId('stand-in-dingtalk-authorization')).toHaveTextContent(
        /Unable to verify plugin sign-in status|无法确认插件登录状态/
      )
    )
    expect(screen.queryByTestId('stand-in-dingtalk-connect')).not.toBeInTheDocument()
    expect(screen.getByTestId('stand-in-dingtalk-refresh')).toHaveTextContent(
      /Check again|重新检查/
    )
  } finally {
    healthSpy.mockRestore()
  }
})
