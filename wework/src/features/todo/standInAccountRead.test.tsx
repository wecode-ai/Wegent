import { act, renderHook, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { PersonalAssistantAccount } from '@/api/personalAssistantAccount'
import { ApiError } from '@/api/http'
import { publishPersonalStandIn, type PersonalStandInSettings } from '@/api/personalStandIn'
import { type StandInExecutorApi, type StandInInstanceBinding } from '@/api/standIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { DeviceInfo } from '@/types/api'
import { useStandInInstance } from './useStandInInstance'
import { createStandInInstanceSource } from './standInInstanceSource'
import { createStandInDeviceCatalog } from './standInAccountDevices'
import { getStandInAccountStopIntent } from './standInLocalInstanceSource'
import {
  account,
  cloudDevice,
  localDevice,
  localIdentity,
  makeAccount,
  makeBindingStore,
} from './standInConnectionFixtures'

it('keeps a configured desktop with remote access disabled selected without reading its profile', async () => {
  const configured = makeAccount('peer-runtime')
  const peer: DeviceInfo = {
    ...cloudDevice('peer-app'),
    device_type: 'app',
    execution_target_id: 'peer-runtime',
    runtime_features: { remoteTaskAccess: { version: 1, enabled: false } },
  }
  const personalGet = vi.fn()
  const services = {
    standInApi: { personalGet, binding: makeBindingStore() },
    personalAssistantAccountApi: { get: async () => configured },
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
      account: configured,
      active: true,
      connected: true,
      devices: [peer, cloudDevice('cloud-1')],
    },
    () => {}
  )
  try {
    await waitFor(() =>
      expect(source.getSnapshot()).toMatchObject({
        binding: { status: 'unavailable', target: { deviceId: 'peer-runtime' } },
        error: { cause: { code: 'remote_control_disabled' } },
      })
    )
    expect(personalGet).not.toHaveBeenCalled()
  } finally {
    unsubscribe()
  }
})

it('does not adopt a stale first account read after a concurrent Stop intent arrives', async () => {
  const original = makeAccount('cloud-1')
  const intent = { deviceId: 'cloud-1', requestId: 'initial-peer-stop', expectedVersion: 1 }
  let latest = original
  const started = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<PersonalAssistantAccount>()
  const getAccount = vi.fn(async () => latest)
  getAccount.mockImplementationOnce(() => {
    started.resolve()
    return pending.promise
  })
  const lifecycle = vi.fn<StandInExecutorApi['lifecycle']>()
  const services = {
    standInApi: {
      personalGet: async () => ({ userId: 1, executionDeviceId: 'cloud-1', version: 1, roles: [] }),
      lifecycle,
      binding: makeBindingStore(),
    },
    personalAssistantAccountApi: { get: getAccount },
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
  const owner = () => ({
    account: latest,
    active: true,
    connected: true,
    devices: [cloudDevice('cloud-1')],
  })
  const listener = () => {}
  let unsubscribe = source.subscribe(owner(), listener)
  try {
    await started.promise
    latest = {
      ...original,
      stopIntents: [intent],
      stopIntentGenerations: { 'cloud-1': intent.requestId },
    }
    unsubscribe()
    unsubscribe = source.subscribe(owner(), listener)
    pending.resolve(original)
    await waitFor(() => expect(source.getSnapshot().binding?.status).toBe('stopping'))
    expect(latest.stopIntents).toEqual([intent])
    expect(lifecycle).not.toHaveBeenCalled()
  } finally {
    pending.resolve(original)
    unsubscribe()
    await Promise.resolve()
  }
})

it('preserves first stop intent and ambiguous alias matching while indexing the current catalog', () => {
  const route = (deviceId: string): NonNullable<DeviceInfo['runtime_routes']>[number] => ({
    kind: 'cloud-relay',
    device_id: deviceId,
    runtime_device_id: deviceId,
    status: 'online',
  })
  let listed = [
    { ...cloudDevice('cloud-1'), runtime_routes: [route('shared'), route('route-only')] },
    { ...cloudDevice('cloud-2'), runtime_routes: [route('shared')] },
    { ...cloudDevice('duplicate'), id: 3, runtime_instance_id: 'runtime-3' },
    { ...cloudDevice('duplicate'), id: 4, runtime_instance_id: 'runtime-4' },
  ]
  let currentAccount = {
    ...makeAccount('cloud-1'),
    stopIntents: [
      { deviceId: 'shared', requestId: 'first' },
      { deviceId: 'cloud-1', requestId: 'second' },
      { deviceId: 'unknown', requestId: 'unknown' },
      { deviceId: 'duplicate', requestId: 'ambiguous' },
    ],
  }
  const catalog = createStandInDeviceCatalog()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    catalog.observe(listed, undefined, 'local')
    expect(catalog.available('cloud-1')).toBe(true)
    expect(catalog.available('route-only')).toBe(false)
    for (const target of [
      'cloud-1',
      'cloud-2',
      'route-only',
      'shared',
      'duplicate',
      'unknown',
      'missing',
    ]) {
      expect(catalog.stopIntent(currentAccount, target)).toBe(
        getStandInAccountStopIntent(currentAccount, target, listed)
      )
    }
    expect(catalog.stopIntent(currentAccount, 'cloud-1')?.requestId).toBe('first')
    currentAccount = { ...currentAccount, stopIntents: [...currentAccount.stopIntents].reverse() }
    expect(catalog.stopIntent(currentAccount, 'cloud-1')).toBe(
      getStandInAccountStopIntent(currentAccount, 'cloud-1', listed)
    )
    const selected = { deviceId: 'cloud-1', configuredDevice: 'cloud-1' }
    listed = [
      { ...listed[0], runtime_routes: [...listed[0].runtime_routes!].reverse() },
      ...listed.slice(1),
    ]
    expect(catalog.observe(listed, selected, 'local')).toBe(false)
    listed = [{ ...listed[0], runtime_routes: [route('route-only')] }, ...listed.slice(1)]
    expect(catalog.observe(listed, selected, 'local')).toBe(true)
    expect(catalog.stopIntent(currentAccount, 'cloud-1')).toBe(
      getStandInAccountStopIntent(currentAccount, 'cloud-1', listed)
    )
  } finally {
    catalog.reset()
    warn.mockRestore()
  }
})

it.each(['before', 'before-account-update', 'after'] as const)(
  'adopts a saved profile %s opening Stop confirmation without weakening version protection',
  async timing => {
    const initialAccount = makeAccount('cloud-1')
    let latest = initialAccount
    let profile: PersonalStandInSettings = {
      userId: 1,
      executionDeviceId: 'cloud-1',
      version: 1,
      roles: [],
    }
    let reads = 0
    const refreshed = Promise.withResolvers<void>()
    const personalGet = vi.fn(async () => {
      reads++
      return profile
    })
    const lifecycle = vi.fn<StandInExecutorApi['lifecycle']>().mockImplementation(async () => ({
      ...profile,
      version: profile.version + 1,
      lifecycle: { status: 'stopped' },
    }))
    const updateStopIntent: NonNullable<
      WorkbenchServices['personalAssistantAccountApi']
    >['updateStopIntent'] = async (deviceId, operation, requestId, _expected, expectedVersion) => {
      latest = {
        ...latest,
        stopIntents: operation === 'mark' ? [{ deviceId, requestId, expectedVersion }] : [],
        stopIntentGenerations: { [deviceId]: requestId },
      }
      return latest
    }
    const services = {
      standInApi: { personalGet, lifecycle, binding: makeBindingStore() },
      personalAssistantAccountApi: {
        get: async () => latest,
        updateStopIntent,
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
    const observedDevices = [cloudDevice('cloud-1')]
    const owner = () => ({
      account: latest,
      readAccount: () => latest,
      active: true,
      connected: true,
      devices: observedDevices,
    })
    const listener = () => {
      if (reads === 2 && !source.getSnapshot().busy) refreshed.resolve()
    }
    let unsubscribe = source.subscribe(owner(), listener)
    try {
      await waitFor(() => expect(source.getSnapshot().binding?.status).toBe('active'))
      const original = source.getSnapshot().binding!
      profile = { ...profile, version: 2 }
      for (const unrelated of [
        { ...profile, userId: 2 },
        { ...profile, executionDeviceId: 'cloud-2' },
        { ...profile, version: 0 },
      ])
        publishPersonalStandIn(unrelated)
      expect(source.getSnapshot().binding).toBe(original)
      latest = makeAccount('cloud-2')
      publishPersonalStandIn(profile)
      expect(source.getSnapshot().binding).toBe(original)
      latest = initialAccount
      if (timing === 'before') publishPersonalStandIn(profile)
      if (timing === 'before-account-update') {
        latest = makeAccount('cloud-1', 'rev-2')
        publishPersonalStandIn(profile)
        expect(source.getSnapshot().binding).toBe(original)
        unsubscribe()
        unsubscribe = source.subscribe(owner(), listener)
      }
      const confirmed = source.getSnapshot().binding!
      if (timing === 'after') publishPersonalStandIn(profile)
      const adopted = source.getSnapshot().binding!
      publishPersonalStandIn({ ...profile, version: 1 })
      expect(source.getSnapshot().binding).toBe(adopted)

      // The same-version refresh may finish between opening and confirming the dialog.
      source.reload()
      await refreshed.promise
      expect(reads).toBe(2)
      const accepted = await source.stop(confirmed.target!, confirmed.version)

      expect(accepted).toBe(timing !== 'after')
      if (timing !== 'after') {
        expect(source.getSnapshot().binding?.status).toBe('stopped')
        expect(source.getSnapshot().stoppedProfile?.version).toBe(3)
        expect(lifecycle).toHaveBeenCalledExactlyOnceWith(1, 'cloud-1', 'stop', 2)
      } else {
        expect(lifecycle).not.toHaveBeenCalled()
        expect(source.getSnapshot().binding?.status).toBe('active')
        expect(source.getSnapshot().error?.cause).toMatchObject({ code: 'version_conflict' })
      }
    } finally {
      unsubscribe()
      await Promise.resolve()
    }
  }
)

it.each([1, 5])(
  'reconciles a matching stop intent after %i saves supersede its identity read',
  async saves => {
    let latest = makeAccount('cloud-1')
    let profile: PersonalStandInSettings = {
      userId: 1,
      executionDeviceId: 'cloud-1',
      version: 1,
      roles: [],
    }
    const identityStarted = Promise.withResolvers<void>()
    const identity = Promise.withResolvers<{ deviceId: string }>()
    const lifecycle = vi.fn<StandInExecutorApi['lifecycle']>()
    const updateStopIntent = vi.fn()
    const getAccount = vi.fn(async () => latest)
    const getIdentity = vi.fn().mockResolvedValue({ deviceId: 'local' })
    const services = {
      standInApi: { personalGet: async () => profile, lifecycle, binding: makeBindingStore() },
      personalAssistantAccountApi: { get: getAccount, updateStopIntent },
      getLocalRuntimeSidebarIdentity: getIdentity,
    } as unknown as WorkbenchServices
    const source = createStandInInstanceSource({
      services,
      api: services.standInApi,
      userId: 1,
      backendUrl: account.backendUrl,
      accountMode: true,
      accountNavigationOnly: true,
    })
    const observedDevices = [cloudDevice('cloud-1')]
    const owner = () => ({
      account: latest,
      readAccount: () => latest,
      active: true,
      connected: true,
      devices: observedDevices,
    })
    const listener = () => {}
    let unsubscribe = source.subscribe(owner(), listener)
    try {
      await waitFor(() => expect(source.getSnapshot().binding?.status).toBe('active'))
      const confirmed = source.getSnapshot().binding!
      profile = { ...profile, version: saves + 1 }
      const intent = {
        deviceId: 'cloud-1',
        requestId: 'peer-stop',
        expectedVersion: profile.version,
      }
      latest = {
        ...latest,
        stopIntents: [intent],
        stopIntentGenerations: { 'cloud-1': 'peer-stop' },
      }
      getIdentity.mockImplementationOnce(() => {
        identityStarted.resolve()
        return identity.promise
      })
      unsubscribe()
      unsubscribe = source.subscribe(owner(), listener)
      await identityStarted.promise

      for (let version = 2; version <= profile.version; version++)
        publishPersonalStandIn({ ...profile, version })
      expect(source.getSnapshot().binding!.version).toBeGreaterThan(confirmed.version)
      expect(getIdentity).toHaveBeenCalledTimes(2)
      identity.resolve({ deviceId: 'local' })

      await waitFor(() => expect(source.getSnapshot().binding?.status).toBe('stopping'))
      expect(getIdentity).toHaveBeenCalledTimes(3)
      expect(getAccount).toHaveBeenCalledTimes(2)
      expect(lifecycle).not.toHaveBeenCalled()
      expect(updateStopIntent).not.toHaveBeenCalled()
      expect(latest.stopIntents).toEqual([intent])
      expect(await source.stop(confirmed.target!, confirmed.version)).toBe(false)
      expect(lifecycle).not.toHaveBeenCalled()
    } finally {
      identity.resolve({ deviceId: 'local' })
      unsubscribe()
      await Promise.resolve()
    }
  }
)

it.each([
  { stage: 'identity', targetOffline: false },
  { stage: 'account', targetOffline: false },
  { stage: 'binding', targetOffline: false },
  { stage: 'identity', targetOffline: true },
  { stage: 'account', targetOffline: true },
])(
  'retains the first $stage read and latest catalog (targetOffline=$targetOffline)',
  async ({ stage, targetOffline }) => {
    const currentAccount = makeAccount('cloud-1')
    const profile = { userId: 1, executionDeviceId: 'cloud-1', version: 1, roles: [] }
    const pending = Array.from({ length: 3 }, () => Promise.withResolvers<StandInInstanceBinding>())
    const started = Array.from({ length: 3 }, () => Promise.withResolvers<void>())
    let reads = 0
    const stageStarted = Promise.withResolvers<void>()
    const stageReleased = Promise.withResolvers<void>()
    const waitForStage = async (name: string) => {
      if (stage !== name) return
      stageStarted.resolve()
      await stageReleased.promise
    }
    const getIdentity = vi.fn(async () => {
      await waitForStage('identity')
      return localIdentity()
    })
    const getAccount = vi.fn(async () => {
      await waitForStage('account')
      return currentAccount
    })
    const getProfile = vi.fn(async () => profile)
    const lifecycle = vi.fn<StandInExecutorApi['lifecycle']>()
    const services = {
      standInApi: {
        personalGet: getProfile,
        lifecycle,
        binding: async () => {
          const index = reads++
          started[index]?.resolve()
          return pending[index]?.promise ?? { version: 0, status: 'unbound', target: null }
        },
      },
      personalAssistantAccountApi: { get: getAccount },
      getLocalRuntimeSidebarIdentity: getIdentity,
    } as unknown as WorkbenchServices
    const source = createStandInInstanceSource({
      services,
      api: services.standInApi,
      userId: 1,
      backendUrl: account.backendUrl,
      accountMode: true,
      accountNavigationOnly: true,
    })
    let observedDevices = [cloudDevice('cloud-1'), cloudDevice('cloud-2'), localDevice()]
    const owner = () => ({
      account: currentAccount,
      active: true,
      connected: true,
      devices: observedDevices,
    })
    const listener = () => {}
    let unsubscribe = source.subscribe(owner(), listener)
    try {
      await (stage === 'binding' ? started[0].promise : stageStarted.promise)
      observedDevices = [...observedDevices]
      unsubscribe()
      unsubscribe = source.subscribe(owner(), listener)
      observedDevices = [observedDevices[0], cloudDevice('cloud-2', 'offline'), observedDevices[2]]
      unsubscribe()
      unsubscribe = source.subscribe(owner(), listener)
      if (targetOffline) {
        observedDevices = [
          cloudDevice('cloud-1', 'offline'),
          observedDevices[1],
          observedDevices[2],
        ]
        unsubscribe()
        unsubscribe = source.subscribe(owner(), listener)
      }
      stageReleased.resolve()
      await started[0].promise
      pending[0].resolve({ version: 0, status: 'unbound', target: null })
      await waitFor(() =>
        expect(source.getSnapshot().binding).toMatchObject({
          status: targetOffline ? 'unavailable' : 'active',
          target: { deviceId: 'cloud-1' },
        })
      )
      expect(reads).toBe(1)
      expect(getIdentity).toHaveBeenCalledTimes(1)
      expect(getAccount).toHaveBeenCalledTimes(1)
      expect(getProfile).toHaveBeenCalledTimes(targetOffline ? 0 : 1)
      expect(lifecycle).not.toHaveBeenCalled()
    } finally {
      stageReleased.resolve()
      for (const read of pending) read.resolve({ version: 0, status: 'unbound', target: null })
      unsubscribe()
      await Promise.resolve()
    }
  }
)

it.each(['target-offline', 'configured-device'] as const)(
  'discards a pending account binding after %s changes',
  async change => {
    let currentAccount = makeAccount('cloud-1')
    let observedDevices = [cloudDevice('cloud-1'), cloudDevice('cloud-2')]
    const pending = Array.from({ length: 2 }, () => Promise.withResolvers<StandInInstanceBinding>())
    const started = Array.from({ length: 2 }, () => Promise.withResolvers<void>())
    let reads = 0
    const lifecycle = vi.fn<StandInExecutorApi['lifecycle']>()
    const services = {
      standInApi: {
        personalGet: async (_userId: number, deviceId: string) => ({
          userId: 1,
          executionDeviceId: deviceId,
          version: 1,
          roles: [],
        }),
        lifecycle,
        binding: async () => {
          const index = reads++
          started[index]?.resolve()
          return pending[index]?.promise ?? { version: 0, status: 'unbound', target: null }
        },
      },
      personalAssistantAccountApi: { get: async () => currentAccount },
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
    const owner = () => ({
      account: currentAccount,
      active: true,
      connected: true,
      devices: observedDevices,
    })
    const listener = () => {}
    let unsubscribe = source.subscribe(owner(), listener)
    try {
      await started[0].promise
      if (change === 'target-offline') {
        observedDevices = [cloudDevice('cloud-1', 'offline'), observedDevices[1]]
      } else {
        currentAccount = makeAccount('cloud-2')
      }
      unsubscribe()
      unsubscribe = source.subscribe(owner(), listener)
      await started[1].promise
      pending[0].resolve({ version: 0, status: 'unbound', target: null })
      await Promise.resolve()
      expect(source.getSnapshot().binding).toBeUndefined()
      pending[1].resolve({ version: 0, status: 'unbound', target: null })
      await waitFor(() =>
        expect(source.getSnapshot().binding).toMatchObject({
          status: change === 'target-offline' ? 'unavailable' : 'active',
          target: { deviceId: change === 'target-offline' ? 'cloud-1' : 'cloud-2' },
        })
      )
      expect(lifecycle).not.toHaveBeenCalled()
    } finally {
      for (const read of pending) read.resolve({ version: 0, status: 'unbound', target: null })
      unsubscribe()
      await Promise.resolve()
    }
  }
)

it('shares cloud primary execution device across clients and falls back cleanly for foreign local desktop IDs', async () => {
  const foreignDesktopId = `electron-${'a'.repeat(64)}`
  let currentDesktopId = `electron-${'b'.repeat(64)}`
  let freshAccount = makeAccount('cloud-1')
  const getAccount = vi.fn(async () => freshAccount)
  const emptyLocal: PersonalStandInSettings = {
    version: 0,
    executionDeviceId: currentDesktopId,
    userId: 1,
    roles: [],
  }
  const activeCloud: PersonalStandInSettings = {
    version: 2,
    executionDeviceId: 'cloud-1',
    userId: 1,
    roles: [],
  }
  const personalGet = vi
    .fn<StandInExecutorApi['personalGet']>()
    .mockImplementation(async (_userId, deviceId) =>
      deviceId === 'cloud-1' ? activeCloud : emptyLocal
    )
  const updateDefinitions = vi.fn()
  const services = {
    standInApi: { personalGet, binding: makeBindingStore() } as unknown as StandInExecutorApi,
    personalAssistantAccountApi: {
      updateDefinitions,
      get: getAccount,
    } as unknown as NonNullable<WorkbenchServices['personalAssistantAccountApi']>,
    getLocalRuntimeSidebarIdentity: async () =>
      ({
        deviceId: currentDesktopId,
        runtimeInstanceId: 'instance',
        provenance: 'local-ipc',
      }) as const,
  } satisfies Partial<WorkbenchServices>
  const devices = [cloudDevice('cloud-1'), cloudDevice('cloud-2')]

  const { result, rerender } = renderHook(
    ({ account, userId, devices }) =>
      useStandInInstance(
        services as WorkbenchServices,
        userId,
        devices,
        true,
        true,
        'https://cloud.example/api',
        { account, accountNavigationOnly: true, newAccount: true }
      ),
    { initialProps: { account: freshAccount, userId: 1, devices } }
  )

  await waitFor(() => expect(result.current.binding?.target?.deviceId).toBe('cloud-1'))
  expect(result.current.binding?.status).toBe('active')
  expect(result.current.setupTarget).toBeUndefined()

  // When another desktop saved its private electron-* IPC ID (either current sha256 or legacy UUID),
  // this client resolves an available cloud device without overwriting the other desktop's setting.
  freshAccount = makeAccount(`electron-${'c'.repeat(64)}`)
  rerender({ account: freshAccount, userId: 1, devices: [] })
  await waitFor(() => expect(result.current.binding?.target?.deviceId).toBe(currentDesktopId))
  rerender({ account: freshAccount, userId: 1, devices })
  await waitFor(() => expect(result.current.binding?.target?.deviceId).toBe('cloud-1'))

  for (const desktopId of [foreignDesktopId, 'electron-11111111-1111-4111-8111-111111111111']) {
    const previousVersion = result.current.binding!.version
    freshAccount = makeAccount(desktopId)
    rerender({ account: freshAccount, userId: 1, devices })
    await waitFor(() => expect(result.current.binding?.version).toBeGreaterThan(previousVersion))
    expect(result.current.binding?.target?.deviceId).toBe('cloud-1')
    expect(updateDefinitions).not.toHaveBeenCalled()
  }

  // A configured local alias follows the current IPC identity, even when the account is unchanged.
  freshAccount = makeAccount('local-device')
  rerender({ account: freshAccount, userId: 1, devices })
  await waitFor(() => expect(result.current.binding?.target?.deviceId).toBe(currentDesktopId))
  currentDesktopId = `electron-${'d'.repeat(64)}`
  act(() => result.current.reload())
  await waitFor(() => expect(result.current.binding?.target?.deviceId).toBe(currentDesktopId))

  // A fresh account response and a newly registered peer both invalidate the old pin.
  freshAccount = makeAccount(foreignDesktopId, 'rev-2')
  act(() => result.current.reload())
  await waitFor(() => expect(result.current.binding?.target?.deviceId).toBe('cloud-1'))
  rerender({
    account: freshAccount,
    userId: 1,
    devices: [...devices, cloudDevice(foreignDesktopId)],
  })
  await waitFor(() => expect(result.current.binding?.target?.deviceId).toBe(foreignDesktopId))
  freshAccount = makeAccount('cloud-2', 'rev-3')
  getAccount.mockClear()
  act(() => result.current.reload())
  await waitFor(() => expect(result.current.binding?.target?.deviceId).toBe('cloud-2'))
  expect(getAccount).toHaveBeenCalledTimes(1)

  freshAccount = makeAccount(undefined, 'rev-4')
  act(() => result.current.reload())
  await waitFor(() =>
    expect(result.current.binding).toMatchObject({ status: 'unbound', target: null })
  )
  expect(result.current.setupTarget).toBeUndefined()
  freshAccount = makeAccount('cloud-2', 'rev-5')

  const denied = new ApiError('Access denied', 403)
  getAccount.mockRejectedValueOnce(denied)
  act(() => result.current.reload())
  await waitFor(() => expect(result.current.errorCause).toBe(denied))
  expect(result.current.binding).toBeUndefined()
  expect(result.current.setupTarget).toBeUndefined()
  act(() => result.current.reload())
  await waitFor(() => expect(result.current.binding?.target?.deviceId).toBe('cloud-2'))

  // Switching accounts immediately resolves the new account without owner-mismatch lockouts.
  rerender({ account: freshAccount, userId: 2, devices })
  await waitFor(() =>
    expect(result.current.binding?.target).toEqual({
      userId: 2,
      backendUrl: 'https://cloud.example/api',
      deviceId: 'cloud-2',
    })
  )
})

it('switches primary execution device directly without stopping and allows switching away while an offline device stops', async () => {
  const localId = `electron-${'c'.repeat(64)}`
  let latestAccount = makeAccount('cloud-1', 'rev-1')
  const runningCloud: PersonalStandInSettings = {
    version: 1,
    executionDeviceId: 'cloud-1',
    userId: 1,
    roles: [],
  }
  const personalGet = vi.fn<StandInExecutorApi['personalGet']>().mockResolvedValue(runningCloud)
  const lifecycle = vi
    .fn<StandInExecutorApi['lifecycle']>()
    .mockResolvedValueOnce(runningCloud)
    .mockRejectedValueOnce(new Error('executor-offline:cloud-2'))
    .mockResolvedValueOnce({ ...runningCloud, executionDeviceId: localId })
  const updateDefinitions = vi.fn(async (_revision, definitions) => {
    const nextDevice = definitions.find(
      (entry: { roleId: string }) => entry.roleId === '@primary'
    )?.executionDeviceId
    latestAccount = {
      ...makeAccount(nextDevice, 'rev-2'),
      stopIntents: latestAccount.stopIntents,
      stopIntentGenerations: latestAccount.stopIntentGenerations,
    }
    return latestAccount
  })
  const publishAccount = vi.fn((next: PersonalAssistantAccount) => {
    latestAccount = next
  })
  const binding = makeBindingStore()
  const getAccount = vi.fn(async () => latestAccount)
  const updateStopIntent = vi.fn(
    async (
      deviceId: string,
      operation: 'mark' | 'clear',
      requestId: string,
      expectedRequestId?: string | null,
      expectedVersion?: number
    ) => {
      const intents = latestAccount.stopIntents ?? []
      if (operation === 'mark') {
        expect(expectedRequestId).toBe(latestAccount.stopIntentGenerations?.[deviceId] ?? null)
      }
      latestAccount = {
        ...latestAccount,
        stopIntentGenerations:
          operation === 'mark'
            ? { ...latestAccount.stopIntentGenerations, [deviceId]: requestId }
            : latestAccount.stopIntentGenerations,
        stopIntents:
          operation === 'mark'
            ? [
                ...intents.filter(intent => intent.deviceId !== deviceId),
                { deviceId, requestId, expectedVersion },
              ]
            : intents.filter(intent => intent.deviceId !== deviceId),
      }
      return latestAccount
    }
  )
  const services = {
    standInApi: { personalGet, lifecycle, binding } as unknown as StandInExecutorApi,
    personalAssistantAccountApi: {
      updateDefinitions,
      get: getAccount,
      updateStopIntent,
    } as unknown as NonNullable<WorkbenchServices['personalAssistantAccountApi']>,
    getLocalRuntimeSidebarIdentity: async () =>
      ({
        deviceId: localId,
        runtimeInstanceId: 'instance',
        provenance: 'local-ipc',
      }) as const,
  } satisfies Partial<WorkbenchServices>
  const devices = [cloudDevice('cloud-1'), cloudDevice('cloud-2')]

  const { result } = renderHook(() =>
    useStandInInstance(
      services as WorkbenchServices,
      1,
      devices,
      true,
      true,
      'https://cloud.example/api',
      {
        account: latestAccount,
        publishAccount,
        readAccount: () => latestAccount,
        requireSetupConfirmation: false,
      }
    )
  )

  await waitFor(() => expect(result.current.binding?.target?.deviceId).toBe('cloud-1'))

  // Switch directly from cloud-1 to cloud-2 without stopping cloud-1.
  await act(() =>
    result.current.bind({
      userId: 1,
      backendUrl: 'https://cloud.example/api',
      deviceId: 'cloud-2',
    })
  )
  expect(lifecycle).toHaveBeenCalledWith(1, 'cloud-2', 'start', runningCloud.version)
  expect(
    lifecycle.mock.calls.some(([, device, action]) => device === 'cloud-1' && action === 'stop')
  ).toBe(false)
  expect(result.current.binding?.target?.deviceId).toBe('cloud-2')

  // A failed cloud marker write cannot create a falsely recorded stop intent.
  const persistenceFailure = new Error('Stop marker storage unavailable')
  updateStopIntent.mockRejectedValueOnce(persistenceFailure)
  await act(async () => expect(await result.current.stop()).toBe(false))
  expect(updateStopIntent).toHaveBeenLastCalledWith(
    'cloud-2',
    'mark',
    expect.any(String),
    null,
    runningCloud.version
  )
  expect(latestAccount.stopIntents ?? []).toEqual([])
  expect(result.current.errorCause).toBe(persistenceFailure)
  expect(result.current.binding?.status).toBe('active')
  expect(
    lifecycle.mock.calls.some(([, device, action]) => device === 'cloud-2' && action === 'stop')
  ).toBe(false)

  // Offline stop failure keeps cloud-2 in stopping, while allowing switching to localId.
  await act(async () => expect(await result.current.stop()).toBe(true))
  expect(result.current.binding?.status).toBe('stopping')

  expect(result.current.binding?.target?.deviceId).toBe('cloud-2')

  await act(() =>
    result.current.bind({
      userId: 1,
      backendUrl: 'https://cloud.example/api',
      deviceId: localId,
    })
  )
  expect(result.current.binding).toMatchObject({
    status: 'active',
    target: { userId: 1, deviceId: localId },
  })

  // The local Executor can still stop its own assistant during an account-service outage.
  const localIntent = { deviceId: localId, requestId: 'peer-stop-local' }
  latestAccount = {
    ...latestAccount,
    stopIntents: [...(latestAccount.stopIntents ?? []), localIntent],
    stopIntentGenerations: {
      ...latestAccount.stopIntentGenerations,
      [localId]: localIntent.requestId,
    },
  }
  getAccount.mockRejectedValue(new Error('Account service unavailable'))
  const stoppedLocal: PersonalStandInSettings = {
    ...runningCloud,
    executionDeviceId: localId,
    lifecycle: { status: 'stopped' },
  }
  lifecycle.mockImplementationOnce(async () => {
    personalGet.mockImplementation(async (_user, deviceId) =>
      deviceId === localId ? stoppedLocal : runningCloud
    )
    return stoppedLocal
  })
  await act(() => result.current.stop())
  expect(result.current.binding?.status).toBe('stopped')
  expect(lifecycle).toHaveBeenLastCalledWith(1, localId, 'stop')
  expect(latestAccount.stopIntents).toContainEqual(localIntent)
  getAccount.mockImplementation(async () => latestAccount)
  lifecycle.mockResolvedValueOnce(stoppedLocal)
  act(() => result.current.reload())
  await waitFor(() => expect(latestAccount.stopIntents).not.toContainEqual(localIntent))

  // Selecting cloud-2 again cannot resume a device with an unconfirmed stop.
  lifecycle.mockClear()
  await act(() =>
    result.current.bind({
      userId: 1,
      backendUrl: 'https://cloud.example/api',
      deviceId: 'cloud-2',
    })
  )
  expect(result.current.binding).toMatchObject({
    status: 'stopping',
    target: { userId: 1, deviceId: 'cloud-2' },
  })
  expect(lifecycle).not.toHaveBeenCalled()

  // A failed local read must retain the known stopping state and expose its error.
  binding.mockRejectedValueOnce(persistenceFailure)
  act(() => result.current.reload())
  await waitFor(() => expect(result.current.errorCause).toBe(persistenceFailure))
  expect(result.current.binding?.status).toBe('stopping')
  act(() => result.current.reload())
  await waitFor(() => expect(result.current.error).toBeNull())
  expect(result.current.binding?.status).toBe('stopping')

  // A failed start may not convert a verified stopped destination into active.
  const stoppedCloud1: PersonalStandInSettings = {
    ...runningCloud,
    lifecycle: { status: 'stopped' },
    version: 3,
  }
  personalGet.mockImplementation(async (_user, deviceId) =>
    deviceId === 'cloud-1' ? stoppedCloud1 : { ...runningCloud, executionDeviceId: deviceId }
  )
  const startFailure = new Error('Start acknowledgement unavailable')
  lifecycle.mockRejectedValueOnce(startFailure)
  await expect(
    act(() =>
      result.current.bind({
        userId: 1,
        backendUrl: 'https://cloud.example/api',
        deviceId: 'cloud-1',
      })
    )
  ).rejects.toBe(startFailure)
  expect(result.current.binding).toMatchObject({
    status: 'stopped',
    target: { deviceId: 'cloud-1' },
  })
  expect(result.current.errorCause).toBe(startFailure)
})

it.each(
  (['device', 'runtime', 'missing', 'ambiguous'] as const).flatMap(change =>
    [false, true].map(refresh => ({ change, refresh }))
  )
)(
  'revalidates the native owner after $change replacement (refresh=$refresh)',
  async ({ change, refresh }) => {
    const currentAccount = makeAccount('cloud-1')
    let identity = localIdentity('native-a', 'instance-a')
    let verified = identity
    let observedDevices = [cloudDevice('cloud-1'), localDevice('native-a', 'instance-a')]
    const started = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<PersonalAssistantAccount>()
    const getAccount = vi.fn(async () => currentAccount)
    const holdAccount = () => {
      started.resolve()
      return pending.promise
    }
    if (!refresh) getAccount.mockImplementationOnce(holdAccount)
    let profileVersion = 1
    const getIdentity = vi.fn(async () => {
      verified = { ...identity }
      return verified
    })
    const services = {
      standInApi: {
        binding: async () => {
          if (verified.runtimeInstanceId !== identity.runtimeInstanceId)
            throw new Error('local-sidebar-runtime-changed')
          return { version: 0, status: 'unbound', target: null }
        },
        personalGet: async () => ({
          userId: 1,
          executionDeviceId: 'cloud-1',
          version: profileVersion,
          roles: [],
        }),
      },
      personalAssistantAccountApi: { get: getAccount },
      getLocalRuntimeSidebarIdentity: getIdentity,
    } as unknown as WorkbenchServices
    const source = createStandInInstanceSource({
      services,
      api: services.standInApi,
      userId: 1,
      backendUrl: account.backendUrl,
      accountMode: true,
      accountNavigationOnly: true,
    })
    const owner = () => ({
      account: currentAccount,
      active: true,
      connected: true,
      devices: observedDevices,
    })
    const listener = () => {}
    let unsubscribe = source.subscribe(owner(), listener)
    try {
      if (refresh) {
        await waitFor(() => expect(source.getSnapshot().binding?.status).toBe('active'))
        getAccount.mockImplementationOnce(holdAccount)
        void source.reload()
      }
      await started.promise
      const previousVersion = source.getSnapshot().binding?.version ?? 0
      profileVersion++
      if (change === 'device') identity = localIdentity('native-b', 'instance-b')
      if (change === 'runtime') identity = localIdentity('native-a', 'instance-b')
      observedDevices = [cloudDevice('cloud-1')]
      if (change !== 'missing')
        observedDevices.push(localDevice(identity.deviceId, identity.runtimeInstanceId))
      if (change === 'ambiguous') observedDevices.push(localDevice('native-b', 'instance-b'))
      unsubscribe()
      unsubscribe = source.subscribe(owner(), listener)
      pending.resolve(currentAccount)
      await waitFor(() => {
        expect(source.getSnapshot()).toMatchObject({
          localDeviceId: identity.deviceId,
          binding: { status: 'active', target: { deviceId: 'cloud-1' } },
        })
        expect(source.getSnapshot().binding!.version).toBeGreaterThan(previousVersion)
      })
      expect(getIdentity).toHaveBeenCalledTimes(refresh ? 3 : 2)
      expect(source.getSnapshot().error).toBeNull()
    } finally {
      pending.resolve(currentAccount)
      unsubscribe()
      await Promise.resolve()
    }
  }
)
