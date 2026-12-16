import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import {
  newStandInPrimaryRole,
  STAND_IN_DINGTALK_PROVIDER,
  type StandInRole,
} from '@/api/personalStandIn'
import { personalStandInFixture } from './personalStandInSettings.testFixtures'
import { StandInSourceConnections } from './StandInSourceConnections'
import { createSourceConnectionsModel, readCachedManagedAuthState } from './sourceConnectionsModel'

test('remote auth probes managed cloud health, forwards managed_recovery metadata, and guards in-progress states', async () => {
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

test('cold Python runtime keeps remote auth CTA visible and prepares runtime on connect or refresh', async () => {
  const { services } = personalStandInFixture()
  const pythonNotReady = () =>
    Object.assign(new Error('Python will be prepared when this plugin is used'), {
      code: 'python_runtime_unavailable',
    })
  const checkManagedAuth = vi
    .fn()
    .mockRejectedValueOnce(pythonNotReady())
    .mockResolvedValueOnce({ status: 'need_login', actionScope: 'local' })
    .mockRejectedValueOnce(pythonNotReady())
    .mockRejectedValueOnce(pythonNotReady())
    .mockRejectedValueOnce(pythonNotReady())
    .mockResolvedValueOnce({
      status: 'need_login',
      localAvailable: true,
      managedState: 'needs_auth',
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
    onReady: () => {},
    checkManagedAuth,
    allResourcesLabel: 'All',
    allMessagesLabel: 'All messages',
  }
  const model = createSourceConnectionsModel(input)
  const unsubscribe = model.subscribe(() => {}, input)
  try {
    // Passive mount probe defers Python preparation without failing or hiding auth.
    await waitFor(() =>
      expect(model.getSnapshot().managedAuth).toEqual({ kind: 'needs_runtime_prepare' })
    )
    expect(checkManagedAuth).toHaveBeenNthCalledWith(
      1,
      { pluginKey: 'dingtalk', connectorSlug: 'dingtalk', purpose: 'managed_recovery' },
      { bypassCache: false, prepareRuntime: false }
    )

    // Clicking connect prepares Python and preserves the discovered local scope.
    await model.openAuth()
    expect(checkManagedAuth).toHaveBeenNthCalledWith(
      2,
      { pluginKey: 'dingtalk', connectorSlug: 'dingtalk', purpose: 'managed_recovery' },
      { bypassCache: true, prepareRuntime: true }
    )
    expect(model.getSnapshot().authOpen).toBe(true)
    expect(model.authDialogTarget()).toEqual({
      pluginKey: 'dingtalk',
      connectorSlug: 'dingtalk',
      purpose: 'local',
      actionScope: 'local',
    })

    // Closing with cold Python defers again; passive refreshes never escalate runtime prep.
    model.closeAuth()
    await waitFor(() =>
      expect(model.getSnapshot().managedAuth).toEqual({ kind: 'needs_runtime_prepare' })
    )

    model.refreshAuthorization({ allowRuntimePrepare: false })
    await waitFor(() => expect(checkManagedAuth).toHaveBeenCalledTimes(4))
    expect(checkManagedAuth).toHaveBeenNthCalledWith(
      4,
      { pluginKey: 'dingtalk', connectorSlug: 'dingtalk', purpose: 'managed_recovery' },
      { bypassCache: true, prepareRuntime: false }
    )
    expect(model.getSnapshot().managedAuth).toEqual({ kind: 'needs_runtime_prepare' })

    // Foreground refresh prepares Python; if that fails it reports probe_failed(pythonUnavailable),
    // and a subsequent foreground refresh retries with prepareRuntime: true.
    model.refreshAuthorization()
    await waitFor(() =>
      expect(model.getSnapshot().managedAuth).toEqual({
        kind: 'probe_failed',
        pythonUnavailable: true,
      })
    )
    expect(checkManagedAuth).toHaveBeenNthCalledWith(
      5,
      { pluginKey: 'dingtalk', connectorSlug: 'dingtalk', purpose: 'managed_recovery' },
      { bypassCache: true, prepareRuntime: true }
    )

    model.refreshAuthorization()
    await waitFor(() =>
      expect(model.getSnapshot().managedAuth).toMatchObject({
        kind: 'managed',
        state: 'local_only',
      })
    )
    expect(checkManagedAuth).toHaveBeenNthCalledWith(
      6,
      { pluginKey: 'dingtalk', connectorSlug: 'dingtalk', purpose: 'managed_recovery' },
      { bypassCache: true, prepareRuntime: true }
    )
  } finally {
    unsubscribe()
  }
})
