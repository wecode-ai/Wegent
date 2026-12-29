import { act, renderHook, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { PersonalAssistantAccount } from '@/api/personalAssistantAccount'
import { ApiError } from '@/api/http'
import { type PersonalStandInSettings } from '@/api/personalStandIn'
import { type StandInExecutorApi, type StandInInstanceBinding } from '@/api/standIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useStandInInstance } from './useStandInInstance'
import { createStandInInstanceSource } from './standInInstanceSource'
import {
  devices,
  account,
  cloudDevice,
  makeAccount,
  makeBindingStore,
} from './standInConnectionFixtures'

it('keeps a recovered binding inactive until the destination acknowledges startup', async () => {
  const target = { ...account, deviceId: 'cloud' }
  const pending: StandInInstanceBinding = { status: 'activating', version: 4, target }
  const ready: StandInInstanceBinding = { ...pending, status: 'active', version: 5 }
  const profile: PersonalStandInSettings = {
    userId: account.userId,
    executionDeviceId: target.deviceId,
    version: 1,
    roles: [],
  }
  const binding = vi.fn<StandInExecutorApi['binding']>(async (_device, operation) =>
    operation === 'completeActivation' ? ready : pending
  )
  const lifecycle = vi
    .fn<StandInExecutorApi['lifecycle']>()
    .mockRejectedValueOnce(new Error('Activation acknowledgement lost'))
    .mockResolvedValue(profile)
  const services = {
    standInApi: { binding, lifecycle } as unknown as StandInExecutorApi,
    getLocalRuntimeSidebarIdentity: async () =>
      ({ deviceId: 'local', runtimeInstanceId: 'instance', provenance: 'local-ipc' }) as const,
  } satisfies Partial<WorkbenchServices>
  const { result } = renderHook(() =>
    useStandInInstance(services as WorkbenchServices, account.userId, devices, true, true)
  )

  await waitFor(() => expect(result.current.error).toBeTruthy())
  expect(result.current.binding).toEqual(pending)
  expect(binding.mock.calls).toEqual([['local']])

  act(() => result.current.reload())
  await waitFor(() => expect(result.current.binding).toEqual(ready))
  expect(result.current.error).toBeNull()
})

it.each(['runtime_rpc_timeout', 'unsupported_method', 'protocol_mismatch'])(
  'initializes the target device when stopping the old device reports %s',
  async code => {
    const source = { ...account, deviceId: 'remote' }
    const destination = { ...account, deviceId: 'local' }
    const pending: StandInInstanceBinding = {
      status: 'activating',
      version: 3,
      target: destination,
    }
    const ready: StandInInstanceBinding = { ...pending, status: 'active', version: 4 }
    const binding = vi
      .fn<StandInExecutorApi['binding']>()
      .mockResolvedValueOnce({ status: 'active', version: 1, target: source })
      .mockResolvedValueOnce({ status: 'stopping', version: 2, target: source })
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(ready)
    const settings = { userId: account.userId, executionDeviceId: 'local', version: 0, roles: [] }
    const lifecycle = vi
      .fn<StandInExecutorApi['lifecycle']>()
      .mockRejectedValueOnce({ code })
      .mockResolvedValueOnce(settings)
    const personalGet = vi.fn<StandInExecutorApi['personalGet']>().mockResolvedValue(settings)
    const services = {
      standInApi: { binding, personalGet, lifecycle } as unknown as StandInExecutorApi,
      getLocalRuntimeSidebarIdentity: async () =>
        ({ deviceId: 'local', runtimeInstanceId: 'instance', provenance: 'local-ipc' }) as const,
    } satisfies Partial<WorkbenchServices>
    const { result } = renderHook(() =>
      useStandInInstance(services as WorkbenchServices, account.userId, devices, true, true)
    )
    await waitFor(() => expect(result.current.binding?.target).toEqual(source))

    const configure = vi.fn(async () => {})
    await act(async () => {
      expect(await result.current.initializeOnDevice(destination, configure)).toBe('initialized')
    })
    expect(configure).toHaveBeenCalledOnce()
    expect(lifecycle.mock.calls).toEqual([
      [account.userId, 'remote', 'stop'],
      [account.userId, 'local', 'start'],
    ])
    expect(result.current.binding).toEqual(ready)
  }
)

it('recovers an unavailable legacy source without reattaching the native binding', async () => {
  const source = { ...account, deviceId: 'remote' }
  const destination = { ...account, deviceId: 'local' }
  const sourceBinding: StandInInstanceBinding = {
    status: 'activating',
    version: 1,
    target: source,
  }
  const stoppingBinding: StandInInstanceBinding = {
    ...sourceBinding,
    status: 'stopping',
    version: 2,
  }
  const settings: PersonalStandInSettings = {
    executionDeviceId: destination.deviceId,
    userId: destination.userId,
    version: 5,
    roles: [],
    lifecycle: { status: 'stopped' },
  }
  const binding = vi
    .fn<StandInExecutorApi['binding']>()
    .mockResolvedValueOnce(sourceBinding)
    .mockResolvedValueOnce(stoppingBinding)
    .mockResolvedValueOnce(stoppingBinding)
  const lifecycle = vi
    .fn<StandInExecutorApi['lifecycle']>()
    .mockRejectedValueOnce({ code: 'runtime_rpc_timeout' })
    .mockResolvedValueOnce({ ...settings, version: 6, lifecycle: undefined })
  const personalGet = vi.fn<StandInExecutorApi['personalGet']>().mockResolvedValue(settings)
  const services = {
    standInApi: { binding, lifecycle, personalGet } as unknown as StandInExecutorApi,
    personalAssistantAccountApi: { get: async () => makeAccount('remote') },
    getLocalRuntimeSidebarIdentity: async () =>
      ({ deviceId: 'local', runtimeInstanceId: 'instance', provenance: 'local-ipc' }) as const,
  } as unknown as WorkbenchServices
  const { result } = renderHook(() =>
    useStandInInstance(services, account.userId, devices, true, true, account.backendUrl, {
      legacyOnly: true,
    })
  )
  await waitFor(() => expect(result.current.binding).toEqual(sourceBinding))
  expect(lifecycle).not.toHaveBeenCalled()
  const configure = vi.fn(async () => {})
  await act(async () => {
    expect(await result.current.initializeOnDevice(destination, configure)).toBe('initialized')
  })
  expect(binding.mock.calls).toEqual([['local'], ['local', 'beginStop', 1], ['local', 'get']])
  expect(lifecycle.mock.calls).toEqual([
    [account.userId, 'remote', 'stop'],
    [account.userId, 'local', 'start', 5],
  ])
  expect(configure).toHaveBeenCalledOnce()
  expect(result.current.binding).toEqual(stoppingBinding)
})

it.each(['retry', 'read'] as const)(
  'retains a stop marker when the stopped version changes before %s verifies it',
  async mode => {
    const stopped: PersonalStandInSettings = {
      userId: 1,
      executionDeviceId: 'cloud-1',
      version: 5,
      roles: [],
      lifecycle: { status: 'stopped' },
    }
    let latest = makeAccount('cloud-1')
    const pending = { deviceId: 'cloud-1', requestId: 'pending', expectedVersion: 5 }
    if (mode === 'read')
      latest = {
        ...latest,
        stopIntents: [pending],
        stopIntentGenerations: { 'cloud-1': pending.requestId },
      }
    const personalGet = vi.fn<StandInExecutorApi['personalGet']>().mockResolvedValue(stopped)
    const conflict = Object.assign(new Error('Version changed'), { code: 'version_conflict' })
    const lifecycle = vi.fn<StandInExecutorApi['lifecycle']>().mockImplementation(async () => {
      personalGet.mockResolvedValue({ ...stopped, version: 6, lifecycle: undefined })
      throw conflict
    })
    const updateStopIntent = vi.fn(
      async (deviceId, operation, requestId, _expected, expectedVersion) => {
        if (operation === 'mark')
          latest = {
            ...latest,
            stopIntents: [{ deviceId, requestId, expectedVersion }],
            stopIntentGenerations: { [deviceId]: requestId },
          }
        return latest
      }
    )
    const services = {
      standInApi: { personalGet, lifecycle, binding: makeBindingStore() },
      personalAssistantAccountApi: { get: async () => latest, updateStopIntent },
      getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'local' }),
    } as unknown as WorkbenchServices
    const source = createStandInInstanceSource({
      services,
      api: services.standInApi,
      userId: 1,
      backendUrl: account.backendUrl,
      accountMode: true,
      accountNavigationOnly: true,
    })
    const unsubscribe = source.subscribe(
      { account: latest, active: true, connected: true, devices: [cloudDevice('cloud-1')] },
      () => {}
    )
    try {
      if (mode === 'retry') {
        await waitFor(() => expect(source.getSnapshot().binding?.status).toBe('stopped'))
        expect(await source.stop()).toBe(false)
      }
      await waitFor(() => expect(source.getSnapshot().binding?.status).toBe('stopping'))
      expect(source.getSnapshot().error?.cause).toBe(conflict)
      expect(lifecycle).toHaveBeenCalledExactlyOnceWith(1, 'cloud-1', 'stop', stopped.version)
      expect(latest.stopIntents).toHaveLength(1)
      expect(updateStopIntent.mock.calls.some(([, operation]) => operation === 'clear')).toBe(false)
    } finally {
      unsubscribe()
    }
  }
)

it('loads the target profile before retrying an offline stop immediately after reconnect', async () => {
  const remoteProfile: PersonalStandInSettings = {
    userId: 1,
    executionDeviceId: 'cloud-1',
    version: 4,
    roles: [],
  }
  const stoppedProfile: PersonalStandInSettings = {
    ...remoteProfile,
    version: 5,
    lifecycle: { status: 'stopped' },
  }
  const offlineIntent = { deviceId: 'cloud-1', requestId: 'offline-stop' }
  let latest: PersonalAssistantAccount = {
    ...makeAccount('cloud-1'),
    stopIntents: [offlineIntent],
    stopIntentGenerations: { 'cloud-1': offlineIntent.requestId },
  }
  const personalGet = vi.fn<StandInExecutorApi['personalGet']>().mockResolvedValue(remoteProfile)
  const lifecycle = vi.fn<StandInExecutorApi['lifecycle']>().mockResolvedValue(stoppedProfile)
  const updateStopIntent = vi.fn(
    async (deviceId, operation, requestId, _expected, expectedVersion) => {
      if (operation === 'mark') {
        latest = {
          ...latest,
          stopIntents: [{ deviceId, requestId, expectedVersion }],
          stopIntentGenerations: { [deviceId]: requestId },
        }
      } else if (operation === 'clear') {
        latest = { ...latest, stopIntents: [] }
      }
      return latest
    }
  )
  const services = {
    standInApi: { personalGet, lifecycle, binding: makeBindingStore() },
    personalAssistantAccountApi: { get: async () => latest, updateStopIntent },
    getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'local' }),
  } as unknown as WorkbenchServices
  const source = createStandInInstanceSource({
    services,
    api: services.standInApi,
    userId: 1,
    backendUrl: account.backendUrl,
    accountMode: true,
    accountNavigationOnly: true,
  })
  const offlineDevice = { ...cloudDevice('cloud-1'), status: 'offline' as const }
  const unsubscribeOffline = source.subscribe(
    { account: latest, active: true, connected: true, devices: [offlineDevice] },
    () => {}
  )
  let unsubscribeOnline: (() => void) | undefined
  try {
    await waitFor(() => expect(source.getSnapshot().binding?.status).toBe('stopping'))
    expect(personalGet).not.toHaveBeenCalled()

    const binding = source.getSnapshot().binding!
    unsubscribeOnline = source.subscribe(
      { account: latest, active: true, connected: true, devices: [cloudDevice('cloud-1')] },
      () => {}
    )
    // Retry immediately upon reconnect, before the background read resolves personalGet.
    expect(await source.stop(binding.target!, binding.version)).toBe(true)
    expect(source.getSnapshot().binding?.status).toBe('stopped')
    expect(lifecycle).toHaveBeenCalledExactlyOnceWith(1, 'cloud-1', 'stop', remoteProfile.version)
    expect(latest.stopIntents).toEqual([])
  } finally {
    unsubscribeOnline?.()
    unsubscribeOffline()
  }
})

it('invalidates a denied destination and reconciles a newer device choice received during bind', async () => {
  let latest = makeAccount('cloud-1')
  const available = [cloudDevice('cloud-1'), cloudDevice('cloud-2')]
  const profile = (deviceId: string): PersonalStandInSettings => ({
    userId: 1,
    executionDeviceId: deviceId,
    version: 1,
    roles: [],
  })
  const deny = new ApiError('Account access revoked', 403)
  const getAccount = vi.fn(async () => latest)
  const started = Promise.withResolvers<void>()
  const finishStart = Promise.withResolvers<PersonalStandInSettings>()
  const lifecycle = vi.fn<StandInExecutorApi['lifecycle']>()
  lifecycle.mockImplementation(async () => {
    started.resolve()
    return finishStart.promise
  })
  const services = {
    standInApi: {
      personalGet: async (_user: number, device: string) => profile(device),
      lifecycle,
      binding: makeBindingStore(),
    },
    personalAssistantAccountApi: {
      get: getAccount,
      updateDefinitions: async (
        _revision: string,
        definitions: Array<{ roleId: string; executionDeviceId?: string }>
      ) => {
        latest = makeAccount(
          definitions.find(d => d.roleId === '@primary')?.executionDeviceId,
          'bind-revision'
        )
        return latest
      },
    },
    getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'local' }),
  } as unknown as WorkbenchServices
  const source = createStandInInstanceSource({
    services,
    api: services.standInApi,
    userId: 1,
    backendUrl: account.backendUrl,
    accountMode: true,
    accountNavigationOnly: true,
  })
  const subscribe = () =>
    source.subscribe(
      {
        account: latest,
        readAccount: () => latest,
        publishAccount: next => {
          latest = next
        },
        active: true,
        connected: true,
        devices: available,
      },
      () => {}
    )
  let unsubscribe = subscribe()
  let binding: Promise<void> | undefined
  try {
    await waitFor(() => expect(source.getSnapshot().binding?.target?.deviceId).toBe('cloud-1'))
    getAccount.mockRejectedValueOnce(deny)
    await expect(source.bind({ ...account, deviceId: 'cloud-2' })).rejects.toBe(deny)
    expect(source.getSnapshot().binding).toBeUndefined()
    expect(source.getSnapshot().error?.cause).toBe(deny)
    expect(lifecycle).not.toHaveBeenCalled()
    source.reload()
    await waitFor(() => expect(source.getSnapshot().binding?.target?.deviceId).toBe('cloud-2'))
    binding = source.bind({ ...account, deviceId: 'cloud-1' })
    await started.promise
    // The peer's selection arrives after the start was dispatched but before it completes.
    latest = makeAccount('cloud-2', 'peer-revision')
    unsubscribe()
    unsubscribe = subscribe()
    finishStart.resolve(profile('cloud-1'))
    await binding
    await waitFor(() => expect(source.getSnapshot().binding?.target?.deviceId).toBe('cloud-2'))
    expect(source.getSnapshot().binding?.status).toBe('active')
    expect(lifecycle).toHaveBeenCalledExactlyOnceWith(1, 'cloud-1', 'start', 1)
  } finally {
    finishStart.resolve(profile('cloud-1'))
    await binding
    unsubscribe()
  }
})

it('does not start a stopped destination after the owner leaves during marker reload', async () => {
  const available = [cloudDevice('cloud-1'), cloudDevice('cloud-2')]
  const profile: PersonalStandInSettings = {
    userId: 1,
    executionDeviceId: 'cloud-2',
    version: 2,
    roles: [],
    lifecycle: { status: 'stopped' },
  }
  const active: PersonalStandInSettings = {
    ...profile,
    executionDeviceId: 'cloud-1',
    lifecycle: undefined,
  }
  const pending = { deviceId: 'cloud-2', requestId: 'pending', expectedVersion: 1 }
  let latest: PersonalAssistantAccount = {
    ...makeAccount('cloud-1'),
    stopIntents: [pending],
    stopIntentGenerations: { 'cloud-2': pending.requestId },
  }
  const reloadStarted = Promise.withResolvers<void>()
  const reload = Promise.withResolvers<PersonalAssistantAccount>()
  const lifecycle = vi.fn<StandInExecutorApi['lifecycle']>().mockResolvedValue(profile)
  const services = {
    standInApi: {
      personalGet: async (_user: number, device: string) =>
        device === 'cloud-2' ? profile : active,
      lifecycle,
      binding: makeBindingStore(),
    },
    personalAssistantAccountApi: {
      get: async () => {
        if (latest.stopIntents?.length === 0) {
          reloadStarted.resolve()
          return reload.promise
        }
        return latest
      },
      updateDefinitions: async () => {
        latest = {
          ...makeAccount('cloud-2'),
          stopIntents: [pending],
          stopIntentGenerations: { 'cloud-2': pending.requestId },
        }
        return latest
      },
      updateStopIntent: async () => {
        latest = { ...latest, stopIntents: [] }
        return latest
      },
    },
    getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'local' }),
  } as unknown as WorkbenchServices
  const source = createStandInInstanceSource({
    services,
    api: services.standInApi,
    userId: 1,
    backendUrl: account.backendUrl,
    accountMode: true,
    accountNavigationOnly: true,
  })
  const unsubscribe = source.subscribe(
    {
      account: latest,
      readAccount: () => latest,
      publishAccount: next => {
        latest = next
      },
      active: true,
      connected: true,
      devices: available,
    },
    () => {}
  )
  let binding: Promise<void> | undefined
  try {
    await waitFor(() => expect(source.getSnapshot().binding?.target?.deviceId).toBe('cloud-1'))
    binding = source.bind({ ...account, deviceId: 'cloud-2' })
    await reloadStarted.promise
    unsubscribe()
    await Promise.resolve()
    reload.resolve(latest)
    await expect(binding).rejects.toMatchObject({ name: 'AbortError' })
    expect(lifecycle).toHaveBeenCalledExactlyOnceWith(1, 'cloud-2', 'stop', 2)
  } finally {
    reload.resolve(latest)
    await binding?.catch(() => {})
    unsubscribe()
  }
})

it('reselects a reachable setup target when the selected device goes offline', async () => {
  const personalGet = vi.fn<StandInExecutorApi['personalGet']>().mockResolvedValue({
    userId: 1,
    executionDeviceId: 'local',
    version: 0,
    roles: [],
  })
  const lifecycle = vi.fn<StandInExecutorApi['lifecycle']>()
  const services = {
    standInApi: { binding: makeBindingStore(), personalGet, lifecycle },
    getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'local' }),
  } as unknown as WorkbenchServices
  const { result, rerender } = renderHook(
    ({ available }) => useStandInInstance(services, 1, available, true, true, account.backendUrl),
    { initialProps: { available: [cloudDevice('cloud-1')] } }
  )
  await waitFor(() => expect(result.current.setupTarget?.deviceId).toBe('cloud-1'))
  rerender({ available: [cloudDevice('cloud-1', 'offline')] })
  await waitFor(() => expect(result.current.setupTarget?.deviceId).toBe('local'))
  expect(lifecycle).not.toHaveBeenCalled()
})
