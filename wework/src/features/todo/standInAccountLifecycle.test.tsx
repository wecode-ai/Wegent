import { act, renderHook, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { PersonalAssistantAccount } from '@/api/personalAssistantAccount'
import { type PersonalStandInSettings } from '@/api/personalStandIn'
import { type StandInExecutorApi, type StandInInstanceBinding } from '@/api/standIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useStandInInstance } from './useStandInInstance'
import { createStandInInstanceSource } from './standInInstanceSource'
import {
  account,
  cloudDevice,
  localDevice,
  localIdentity,
  makeAccount,
  makeBindingStore,
} from './standInConnectionFixtures'

it('retires a prepared account activation when the chosen device disconnects before start', async () => {
  const configured = makeAccount('cloud-1')
  let saved: StandInInstanceBinding = { version: 0, status: 'unbound', target: null }
  let releasePreparation!: () => void
  const preparing = new Promise<void>(resolve => {
    releasePreparation = resolve
  })
  const binding = vi.fn<StandInExecutorApi['binding']>(
    async (_device, operation = 'get', version, target) => {
      if (operation === 'prepareBind') {
        saved = { version: 1, status: 'activating', target: target! }
        await preparing
      } else if (operation === 'cancelActivation') {
        expect(version).toBe(1)
        expect(target).toEqual(saved.target)
        saved = { version: 2, status: 'unbound', target: null }
      }
      return saved
    }
  )
  const lifecycle = vi.fn<StandInExecutorApi['lifecycle']>()
  const services = {
    standInApi: {
      binding,
      lifecycle,
      personalGet: async () => ({ version: 1, executionDeviceId: 'cloud-1', userId: 1, roles: [] }),
    },
    personalAssistantAccountApi: { get: async () => configured },
    getLocalRuntimeSidebarIdentity: async () => ({
      deviceId: 'local',
      runtimeInstanceId: 'instance',
      provenance: 'local-ipc',
    }),
  } as unknown as WorkbenchServices
  const { result, rerender } = renderHook(
    ({ connected, devices }) =>
      useStandInInstance(services, 1, devices, connected, true, 'https://cloud.example/api', {
        account: configured,
        newAccount: true,
      }),
    {
      initialProps: { connected: true, devices: [cloudDevice('cloud-1')] },
    }
  )
  await waitFor(() => expect(result.current.setupTarget?.deviceId).toBe('cloud-1'))
  let setup!: Promise<unknown>
  act(() => {
    setup = result.current.setup()
  })
  try {
    await waitFor(() =>
      expect(binding).toHaveBeenCalledWith(
        'local',
        'prepareBind',
        0,
        expect.objectContaining({ deviceId: 'cloud-1' })
      )
    )
    rerender({ connected: false, devices: [cloudDevice('cloud-1', 'offline')] })
  } finally {
    await act(async () => {
      releasePreparation()
      await setup
    })
  }
  await waitFor(() => expect(saved.status).toBe('unbound'))
  expect(lifecycle).not.toHaveBeenCalled()
  expect(binding).toHaveBeenCalledWith(
    'local',
    'cancelActivation',
    1,
    expect.objectContaining({ deviceId: 'cloud-1' })
  )
})

it('does not retire a new account preparation using a stale binding read', async () => {
  const configured = makeAccount('cloud-1')
  let latest = configured
  let saved: StandInInstanceBinding = { version: 0, status: 'unbound', target: null }
  const holdRead = Promise.withResolvers<void>()
  const staleReadStarted = Promise.withResolvers<void>()
  const confirm = Promise.withResolvers<PersonalAssistantAccount>()
  const confirmationStarted = Promise.withResolvers<void>()
  let holdNextGet = false
  let confirmNextAccount = false
  const binding = vi.fn<StandInExecutorApi['binding']>(
    async (_device, operation = 'get', version, target) => {
      if (operation === 'get' && holdNextGet) {
        holdNextGet = false
        const captured = saved
        staleReadStarted.resolve()
        await holdRead.promise
        return captured
      }
      if (operation === 'prepareBind') {
        saved = { version: 1, status: 'activating', target: target! }
        confirmNextAccount = true
      } else if (operation === 'cancelActivation') {
        expect(version).toBe(saved.version)
        expect(target).toEqual(saved.target)
        saved = { version: 2, status: 'unbound', target: null }
      }
      return saved
    }
  )
  const lifecycle = vi.fn<StandInExecutorApi['lifecycle']>()
  const services = {
    standInApi: {
      binding,
      lifecycle,
      personalGet: async (_owner: number, deviceId: string) => ({
        userId: 1,
        executionDeviceId: deviceId,
        version: 1,
        roles: [],
      }),
    },
    personalAssistantAccountApi: {
      get: async () => {
        if (confirmNextAccount) {
          confirmNextAccount = false
          confirmationStarted.resolve()
          return confirm.promise
        }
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
  })
  const unsubscribe = source.subscribe(
    {
      account: configured,
      newAccount: true,
      active: true,
      connected: true,
      devices: [cloudDevice('cloud-1'), cloudDevice('cloud-2')],
    },
    () => {}
  )
  let setup: Promise<boolean> | undefined
  try {
    await waitFor(() => expect(source.getSnapshot().setupTarget?.deviceId).toBe('cloud-1'))
    holdNextGet = true
    source.reload()
    await staleReadStarted.promise
    setup = source.setup()
    await confirmationStarted.promise
    // The binding was prepared after the read captured an unbound row.
    await act(async () => holdRead.resolve())
    latest = makeAccount('cloud-2', 'rev-2')
    confirm.resolve(latest)
    await setup
    expect(saved.status).toBe('unbound')
    expect(binding).toHaveBeenCalledWith(
      'local',
      'cancelActivation',
      1,
      expect.objectContaining({ deviceId: 'cloud-1' })
    )
    expect(lifecycle).not.toHaveBeenCalled()
  } finally {
    holdRead.resolve()
    confirm.resolve(latest)
    await setup
    unsubscribe()
  }
})

it('does not activate a local preparation after the original subscriber leaves', async () => {
  let saved: StandInInstanceBinding = { version: 0, status: 'unbound', target: null }
  const preparationStarted = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const binding = vi.fn<StandInExecutorApi['binding']>(
    async (_device, operation = 'get', version, target) => {
      if (operation === 'prepareBind') {
        saved = { version: 1, status: 'activating', target: target! }
        preparationStarted.resolve()
        await release.promise
      } else if (operation === 'cancelActivation') {
        expect(version).toBe(1)
        expect(target).toEqual(saved.target)
        saved = { version: 2, status: 'unbound', target: null }
      } else if (operation === 'completeActivation') {
        saved = { version: 2, status: 'active', target: saved.target }
      }
      return saved
    }
  )
  const profile = { userId: 1, executionDeviceId: 'local', version: 1, roles: [] }
  const lifecycle = vi.fn<StandInExecutorApi['lifecycle']>().mockResolvedValue(profile)
  const services = {
    standInApi: { binding, lifecycle, personalGet: async () => profile },
    getLocalRuntimeSidebarIdentity: async () => ({ deviceId: 'local' }),
  } as unknown as WorkbenchServices
  const source = createStandInInstanceSource({
    services,
    api: services.standInApi,
    userId: 1,
    backendUrl: account.backendUrl,
  })
  const owner = { active: true, connected: true, devices: [] }
  const unsubscribe = source.subscribe(owner, () => {})
  let nextUnsubscribe: (() => void) | undefined
  let setup: Promise<boolean> | undefined
  try {
    await waitFor(() => expect(source.getSnapshot().setupTarget?.deviceId).toBe('local'))
    setup = source.setup()
    await preparationStarted.promise
    unsubscribe()
    // Wait for ownership teardown before subscribing again, while the committed
    // prepareBind response is still blocked.
    await Promise.resolve()
    await act(async () => {
      nextUnsubscribe = source.subscribe(owner, () => {})
    })
    expect(lifecycle).not.toHaveBeenCalled()
    release.resolve()
    await setup
    await waitFor(() =>
      expect(source.getSnapshot().binding).toMatchObject({ status: 'unbound', version: 2 })
    )
    expect(saved.status).toBe('unbound')
    expect(binding).toHaveBeenCalledWith(
      'local',
      'cancelActivation',
      1,
      expect.objectContaining({ deviceId: 'local' })
    )
    expect(lifecycle).not.toHaveBeenCalled()
  } finally {
    release.resolve()
    await setup
    nextUnsubscribe?.()
  }
})

it('shares offline stopping state across clients, guards stale stops, and recovers from revision conflicts', async () => {
  const localId = 'electron-22222222-2222-4222-8222-222222222222'
  let latestAccount = makeAccount('cloud-1', 'rev-1')
  const clearFailure = new Error('Stop marker cleanup unavailable')
  let failClear = false
  const runningProfile: PersonalStandInSettings = {
    version: 1,
    executionDeviceId: 'cloud-1',
    userId: 1,
    roles: [],
  }
  const restartedProfile = { ...runningProfile, version: 2, executionDeviceId: 'cloud-2' }
  const personalGet = vi
    .fn<StandInExecutorApi['personalGet']>()
    .mockImplementation(async (_user, device) => ({ ...runningProfile, executionDeviceId: device }))
  const binding = makeBindingStore()
  const updateStopIntent = vi.fn(
    async (
      deviceId: string,
      operation: 'mark' | 'clear',
      requestId: string,
      expectedRequestId?: string | null,
      expectedVersion?: number
    ) => {
      const intents = latestAccount.stopIntents ?? []
      const previous = intents.find(intent => intent.deviceId === deviceId)
      if (operation === 'clear' && failClear) throw clearFailure
      if (operation === 'mark') {
        expect(expectedRequestId).toBe(latestAccount.stopIntentGenerations?.[deviceId] ?? null)
        if (!previous) {
          // The target may restart while the first marker request is in flight.
          personalGet.mockImplementation(async (_user, device) =>
            device === 'cloud-2'
              ? restartedProfile
              : { ...runningProfile, executionDeviceId: device }
          )
        }
      }
      latestAccount = {
        ...latestAccount,
        stopIntentGenerations:
          operation === 'mark'
            ? {
                ...latestAccount.stopIntentGenerations,
                [deviceId]: requestId,
              }
            : latestAccount.stopIntentGenerations,
        stopIntents:
          operation === 'mark'
            ? [
                ...intents.filter(intent => intent.deviceId !== deviceId),
                { deviceId, requestId, expectedVersion },
              ]
            : intents.filter(
                intent => intent.deviceId !== deviceId || intent.requestId !== requestId
              ),
      }
      return latestAccount
    }
  )
  const lifecycle = vi.fn<StandInExecutorApi['lifecycle']>()
  const getAccount = vi.fn(async () => latestAccount)
  let conflictOnce = true
  const updateDefinitions = vi.fn(async (revision: string, definitions) => {
    if (conflictOnce && revision !== latestAccount.revision) {
      conflictOnce = false
      throw Object.assign(new Error('Conflict'), { status: 409, code: 'version_conflict' })
    }
    const nextDevice = definitions.find(
      (entry: { roleId: string }) => entry.roleId === '@primary'
    )?.executionDeviceId
    latestAccount = makeAccount(nextDevice, `${latestAccount.revision}-next`)
    return latestAccount
  })
  const publishAccount = vi.fn((next: PersonalAssistantAccount) => {
    latestAccount = next
  })
  const services = {
    standInApi: { personalGet, lifecycle, binding } as unknown as StandInExecutorApi,
    personalAssistantAccountApi: {
      get: getAccount,
      updateDefinitions,
      updateStopIntent,
    } as unknown as NonNullable<WorkbenchServices['personalAssistantAccountApi']>,
    getLocalRuntimeSidebarIdentity: async () =>
      ({
        deviceId: localId,
        runtimeInstanceId: 'instance',
        provenance: 'local-ipc',
      }) as const,
  } satisfies Partial<WorkbenchServices>

  const onlineDevices = [cloudDevice('cloud-1', 'online'), cloudDevice('cloud-2', 'online')]
  const offlineCloud2Devices = [cloudDevice('cloud-1', 'online'), cloudDevice('cloud-2', 'offline')]
  const firstMount = renderHook(
    ({ account, devices }) =>
      useStandInInstance(
        services as WorkbenchServices,
        1,
        devices,
        true,
        true,
        'https://cloud.example/api',
        {
          account,
          publishAccount,
          readAccount: () => latestAccount,
          requireSetupConfirmation: false,
        }
      ),
    {
      initialProps: {
        account: latestAccount,
        devices: onlineDevices,
      },
    }
  )
  await waitFor(() => expect(firstMount.result.current.binding?.target?.deviceId).toBe('cloud-1'))

  // A refresh that observes the same profile must not invalidate an open Stop confirmation.
  const beforeRefresh = firstMount.result.current.binding!
  const profileReadsBeforeRefresh = personalGet.mock.calls.length
  await act(async () => firstMount.result.current.reload())
  expect(personalGet.mock.calls.length).toBeGreaterThan(profileReadsBeforeRefresh)
  expect(firstMount.result.current.binding?.version).toBe(beforeRefresh.version)

  // Another client switches @primary to cloud-2 before stop is confirmed on this client.
  const staleStopTarget = firstMount.result.current.binding!.target!
  latestAccount = makeAccount('cloud-2', 'rev-2')
  await act(async () => expect(await firstMount.result.current.stop(staleStopTarget)).toBe(false))
  expect(lifecycle).not.toHaveBeenCalled()
  await waitFor(() => expect(firstMount.result.current.binding?.target?.deviceId).toBe('cloud-2'))

  // Both clients keep their independent local binding stores while cloud-2 is offline.
  firstMount.rerender({
    account: latestAccount,
    devices: offlineCloud2Devices,
  })
  const peerServices = {
    ...services,
    standInApi: {
      personalGet,
      lifecycle,
      binding: makeBindingStore(),
    } as unknown as StandInExecutorApi,
    getLocalRuntimeSidebarIdentity: async () =>
      ({ deviceId: 'electron-peer', runtimeInstanceId: 'peer', provenance: 'local-ipc' }) as const,
  }
  const afterReload = renderHook(
    ({ account, devices }) =>
      useStandInInstance(
        peerServices as WorkbenchServices,
        1,
        devices,
        true,
        true,
        'https://cloud.example/api',
        {
          account,
          publishAccount,
          readAccount: () => latestAccount,
          requireSetupConfirmation: false,
        }
      ),
    {
      initialProps: {
        account: latestAccount,
        devices: offlineCloud2Devices,
      },
    }
  )
  await waitFor(() => expect(afterReload.result.current.binding?.status).toBe('unavailable'))
  await waitFor(() =>
    expect(firstMount.result.current.errorCause).toMatchObject({ code: 'device_offline' })
  )
  const offlineConfirmation = firstMount.result.current.binding!
  const offlineObservation = firstMount.result.current.errorCause
  await act(async () => firstMount.result.current.reload())
  await waitFor(() => expect(firstMount.result.current.errorCause).not.toBe(offlineObservation))
  // The offline stop persists account state before delivery. Refreshing only the
  // account on an already-open peer must reveal it without changing definitions.
  lifecycle.mockRejectedValueOnce(new Error('executor-offline:cloud-2'))
  await act(async () => {
    expect(
      await firstMount.result.current.stop(offlineConfirmation.target!, offlineConfirmation.version)
    ).toBe(true)
  })
  expect(firstMount.result.current.binding?.status).toBe('stopping')
  const intent = latestAccount.stopIntents?.[0]
  expect(intent).toMatchObject({
    deviceId: 'cloud-2',
    requestId: expect.any(String),
    expectedVersion: runningProfile.version,
  })
  expect(binding).not.toHaveBeenCalledWith(
    localId,
    'markStoppingWithGeneration',
    undefined,
    expect.anything()
  )
  expect(lifecycle).toHaveBeenLastCalledWith(1, 'cloud-2', 'stop', runningProfile.version)
  firstMount.unmount()
  afterReload.rerender({ account: latestAccount, devices: offlineCloud2Devices })
  await waitFor(() => expect(afterReload.result.current.binding?.status).toBe('stopping'))

  // Cloud-2 comes back online before receiving stop: status must remain 'stopping' until stop completes.
  personalGet.mockClear()
  const beforeReconnectVersion = afterReload.result.current.binding!.version
  afterReload.rerender({
    account: latestAccount,
    devices: onlineDevices,
  })
  await waitFor(() =>
    expect(personalGet).toHaveBeenCalledWith(1, 'cloud-2', { deviceSettingsOnly: true })
  )
  await waitFor(() =>
    expect(afterReload.result.current.binding!.version).toBeGreaterThan(beforeReconnectVersion)
  )
  expect(afterReload.result.current.binding?.status).toBe('stopping')
  expect(latestAccount.stopIntents).toEqual([intent])

  const stoppedProfile: PersonalStandInSettings = {
    ...restartedProfile,
    version: 3,
    executionDeviceId: 'cloud-2',
    lifecycle: { status: 'stopped' },
  }
  lifecycle.mockResolvedValueOnce(stoppedProfile)
  failClear = true
  await act(() => afterReload.result.current.stop(afterReload.result.current.binding!.target!))
  expect(afterReload.result.current.binding?.status).toBe('stopped')
  expect(afterReload.result.current.errorCause).toBe(clearFailure)
  expect(lifecycle).toHaveBeenLastCalledWith(1, 'cloud-2', 'stop', restartedProfile.version)
  expect(latestAccount.stopIntents?.[0]).toMatchObject({
    expectedVersion: restartedProfile.version,
  })
  expect(latestAccount.stopIntents?.[0].requestId).not.toBe(intent?.requestId)

  // A verified remote stop remains stopped even if cleanup failed; reload retries the account cleanup.
  failClear = false
  personalGet.mockResolvedValueOnce(stoppedProfile)
  lifecycle.mockResolvedValueOnce(stoppedProfile)
  act(() => afterReload.result.current.reload())
  await waitFor(() => expect(latestAccount.stopIntents).toEqual([]))
  expect(afterReload.result.current.binding?.status).toBe('stopped')
  expect(afterReload.result.current.error).toBeNull()
  afterReload.rerender({ account: latestAccount, devices: offlineCloud2Devices })
  await waitFor(() =>
    expect(afterReload.result.current.errorCause).toMatchObject({ code: 'device_offline' })
  )
  expect(afterReload.result.current.binding?.status).toBe('stopped')
  expect(afterReload.result.current.error).not.toBeNull()
  afterReload.unmount()

  // Simulate another client advancing revision to rev-3; first bind fails with 409 and refreshes latestAccount,
  // so retrying bind immediately succeeds with rev-3.
  const staleAccountSnapshot = latestAccount
  let clientAccount = staleAccountSnapshot
  const publishRefreshedAccount = vi.fn((next: PersonalAssistantAccount) => {
    clientAccount = next
    publishAccount(next)
  })
  publishAccount.mockClear()
  const conflictMount = renderHook(() =>
    useStandInInstance(
      services as WorkbenchServices,
      1,
      onlineDevices,
      true,
      true,
      'https://cloud.example/api',
      {
        account: clientAccount,
        publishAccount: publishRefreshedAccount,
        readAccount: () => clientAccount,
        requireSetupConfirmation: false,
      }
    )
  )
  await waitFor(() =>
    expect(conflictMount.result.current.binding?.target?.deviceId).toBe('cloud-2')
  )
  latestAccount = makeAccount('cloud-2', 'rev-3')
  await expect(
    act(() =>
      conflictMount.result.current.bind({
        userId: 1,
        backendUrl: 'https://cloud.example/api',
        deviceId: 'cloud-1',
      })
    )
  ).rejects.toMatchObject({ status: 409 })
  expect(publishAccount).toHaveBeenCalledWith(expect.objectContaining({ revision: 'rev-3' }))
  lifecycle.mockResolvedValueOnce(runningProfile)
  await act(() =>
    conflictMount.result.current.bind({
      userId: 1,
      backendUrl: 'https://cloud.example/api',
      deviceId: 'cloud-1',
    })
  )
  expect(updateDefinitions).toHaveBeenLastCalledWith('rev-3', expect.any(Array))
  expect(conflictMount.result.current.binding?.target?.deviceId).toBe('cloud-1')

  // A peer can change the configured device during a stop without changing its marker.
  latestAccount = {
    ...latestAccount,
    stopIntents: [
      { deviceId: 'cloud-1', requestId: 'peer-confirmed', expectedVersion: runningProfile.version },
    ],
    stopIntentGenerations: { 'cloud-1': 'peer-confirmed' },
  }
  clientAccount = latestAccount
  conflictMount.rerender()
  await waitFor(() => expect(conflictMount.result.current.binding?.status).toBe('stopping'))
  let finishStop!: (profile: PersonalStandInSettings) => void
  lifecycle.mockReturnValueOnce(
    new Promise(resolve => {
      finishStop = resolve
    })
  )
  let stopping!: Promise<boolean>
  act(() => {
    stopping = conflictMount.result.current.stop()
  })
  try {
    await waitFor(() =>
      expect(lifecycle).toHaveBeenLastCalledWith(1, 'cloud-1', 'stop', runningProfile.version)
    )
    latestAccount = {
      ...makeAccount('cloud-2', 'rev-4'),
      stopIntents: latestAccount.stopIntents,
      stopIntentGenerations: latestAccount.stopIntentGenerations,
    }
    clientAccount = latestAccount
    conflictMount.rerender()
  } finally {
    await act(async () => {
      finishStop({ ...runningProfile, version: 2, lifecycle: { status: 'stopped' } })
      await stopping
    })
  }
  await waitFor(() =>
    expect(conflictMount.result.current.binding?.target?.deviceId).toBe('cloud-2')
  )
  expect(conflictMount.result.current.binding?.status).toBe('active')
})

it('preserves the next target Stop intent while refreshing a previously bound account', async () => {
  const original = makeAccount('electron-next')
  let latest = original
  let observedDevices = [localDevice()]
  const started = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<PersonalAssistantAccount>()
  const getAccount = vi.fn(async () => latest)
  const lifecycle = vi.fn<StandInExecutorApi['lifecycle']>()
  const services = {
    standInApi: {
      binding: makeBindingStore(),
      lifecycle,
      personalGet: async (_userId: number, deviceId: string) => ({
        userId: 1,
        executionDeviceId: deviceId,
        version: 1,
        roles: [],
      }),
    },
    personalAssistantAccountApi: { get: getAccount },
    getLocalRuntimeSidebarIdentity: async () => localIdentity(),
  } as unknown as WorkbenchServices
  const source = createStandInInstanceSource({
    services,
    api: services.standInApi,
    userId: 1,
    backendUrl: account.backendUrl,
    accountMode: true,
    accountNavigationOnly: true,
    initialDeviceId: 'local-device',
  })
  const owner = () => ({ account: latest, active: true, connected: true, devices: observedDevices })
  const listener = () => {}
  let unsubscribe = source.subscribe(owner(), listener)
  try {
    await waitFor(() =>
      expect(source.getSnapshot().binding).toMatchObject({
        status: 'active',
        target: { deviceId: 'local' },
      })
    )
    getAccount.mockImplementationOnce(() => {
      started.resolve()
      return pending.promise
    })
    void source.reload()
    await started.promise
    const intent = { deviceId: 'electron-next', requestId: 'next-target-stop', expectedVersion: 1 }
    latest = {
      ...original,
      stopIntents: [intent],
      stopIntentGenerations: { 'electron-next': intent.requestId },
    }
    observedDevices = [localDevice(), cloudDevice('electron-next')]
    unsubscribe()
    unsubscribe = source.subscribe(owner(), listener)
    pending.resolve(original)
    await waitFor(() =>
      expect(source.getSnapshot().binding).toMatchObject({
        status: 'stopping',
        target: { deviceId: 'electron-next' },
      })
    )
    expect(latest.stopIntents).toEqual([intent])
    expect(lifecycle).not.toHaveBeenCalled()
  } finally {
    pending.resolve(original)
    unsubscribe()
    await Promise.resolve()
  }
})
