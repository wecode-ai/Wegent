import { afterEach, expect, test, vi } from 'vitest'
import { createHybridWorkbenchServices } from './hybridServices'
import {
  createRemoteDeviceCatalogRegistry,
  type RemoteRunnerCatalogPayload,
} from './remoteDeviceCatalog'

const { localModel } = vi.hoisted(() => ({
  localModel: { name: 'local-model', type: 'runtime' },
}))

vi.mock('@/api/local/localServices', async importOriginal => {
  const services = await importOriginal<typeof import('@/api/local/localServices')>()
  return {
    ...services,
    createLocalAppServices: (options: Parameters<typeof services.createLocalAppServices>[0]) => ({
      ...services.createLocalAppServices({ ...options, subscribe: async () => () => {} }),
      modelApi: { listModels: async () => ({ data: [localModel] }) },
    }),
  }
})

vi.mock('@/api/backend/runtimeIpc', async importOriginal => {
  const runtime = await importOriginal<typeof import('@/api/backend/runtimeIpc')>()
  return {
    ...runtime,
    createCloudRuntimeIpcClient: (
      options: Parameters<typeof runtime.createCloudRuntimeIpcClient>[0]
    ) => ({
      ...runtime.createCloudRuntimeIpcClient(options),
      subscribe: () => () => {},
    }),
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

test('reports cloud catalog failures, shares a retry, and removes revoked models from the mixed catalog', async () => {
  const cloudModel = {
    name: 'cloud-model',
    type: 'public',
    config: { protocol: 'openai-responses' },
  }
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response('{}', { status: 503 }))
    .mockResolvedValueOnce(Response.json({ data: [cloudModel] }))
    .mockResolvedValueOnce(new Response('{}', { status: 403 }))
  vi.stubGlobal('fetch', fetch)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const { modelApi } = createHybridWorkbenchServices({
    apiBaseUrl: 'https://cloud.example.test/api',
    socketBaseUrl: 'https://cloud.example.test',
    socketPath: '/socket.io',
    token: 'test-token',
    user: { id: 1, user_name: 'tester', email: 'tester@example.test' },
  })

  await expect(modelApi.listModels({ cloudOnly: true })).rejects.toMatchObject({ status: 503 })
  let unsubscribe: (() => void) | undefined
  const localReady = new Promise<void>(resolve => {
    unsubscribe = modelApi.subscribe?.(resolve)
  })
  await modelApi.listModels()
  await localReady
  unsubscribe?.()
  await expect(modelApi.listModels()).resolves.toEqual({ data: [localModel] })

  modelApi.refresh?.({ scope: 'cloud' })
  const retry = modelApi.listModels({ cloudOnly: true, forceRefresh: true })
  const concurrentRead = modelApi.listModels({ cloudOnly: true })
  await expect(Promise.all([retry, concurrentRead])).resolves.toEqual([
    { data: [cloudModel] },
    { data: [cloudModel] },
  ])
  expect(fetch).toHaveBeenCalledTimes(2)
  await expect(modelApi.listModels()).resolves.toEqual({ data: [localModel, cloudModel] })

  await expect(modelApi.listModels({ cloudOnly: true, forceRefresh: true })).rejects.toMatchObject({
    status: 403,
  })
  await expect(modelApi.listModels()).resolves.toEqual({ data: [localModel] })
  expect(fetch).toHaveBeenCalledTimes(3)
})

test('remote device catalog isolates devices, converts Antigravity models, and clears models on remote_control_disabled', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  let machineBResponses = 0
  const registry = createRemoteDeviceCatalogRegistry(async deviceId => {
    if (deviceId === 'machine-b') {
      machineBResponses += 1
      if (machineBResponses === 1) {
        return {
          models: [
            {
              runtime: 'acp',
              provider: 'antigravity',
              provider_instance_id: 'antigravity',
              model_id: 'gemini-4-hydrogen-thinking-high',
              label: 'Gemini 4 Hydrogen (High)',
              account_label: 'Antigravity',
              is_default: true,
            },
          ],
          provider_instances: [
            {
              id: 'antigravity',
              label: 'Antigravity',
              runtime: 'acp',
              available: true,
              managed_model_available: true,
            },
          ],
        }
      }
      if (machineBResponses === 2 || machineBResponses === 4) {
        throw Object.assign(new Error('network blip'), { code: 'runtime_rpc_timeout' })
      }
      if (machineBResponses === 3) {
        throw Object.assign(new Error('Remote control is disabled for this app device'), {
          code: 'remote_control_disabled',
        })
      }
      return { models: [], provider_instances: [] }
    }
    return { models: [], provider_instances: [] }
  })

  const machineB = registry.getOrCreate('machine-b')
  const cloudDevice = registry.getOrCreate('cloud-device')
  const unsubB = machineB.subscribe(() => {})
  const unsubCloud = cloudDevice.subscribe(() => {})

  await Promise.all([machineB.loadIfNeeded(), cloudDevice.loadIfNeeded()])

  expect(machineB.getState().models).toEqual([
    expect.objectContaining({
      type: 'runtime',
      runtime: { family: 'acp', provider: 'antigravity' },
      config: expect.objectContaining({
        providerInstanceId: 'antigravity',
        nativeModelId: 'gemini-4-hydrogen-thinking-high',
      }),
    }),
  ])
  expect(machineB.getState().providerInstances).toHaveLength(1)
  expect(machineB.getState().error).toBeNull()
  expect(cloudDevice.getState().models).toEqual([])

  // Detaching and reattaching a settled entry preserves the warm LRU cache without re-fetching.
  unsubB()
  await Promise.resolve()
  const resubB = machineB.subscribe(() => {})
  await machineB.loadIfNeeded()
  expect(machineBResponses).toBe(1)

  // Transient timeout retains previously loaded models while surfacing the error.
  await machineB.refresh()
  expect(machineB.getState().models).toHaveLength(1)
  expect(machineB.getState().error).toMatchObject({ code: 'runtime_rpc_timeout' })

  // Authorization revocation clears cached remote models and marks authBlocked immediately.
  await machineB.refresh()
  expect(machineB.getState().models).toEqual([])
  expect(machineB.getState().providerInstances).toBeUndefined()
  expect(machineB.getState().authBlocked).toBe(true)
  expect(machineB.getState().error).toMatchObject({ code: 'remote_control_disabled' })

  // A timed-out retry after revocation keeps authBlocked until a catalog read succeeds.
  await machineB.refresh()
  expect(machineB.getState().authBlocked).toBe(true)
  expect(machineB.getState().error).toMatchObject({ code: 'runtime_rpc_timeout' })

  await machineB.refresh()
  expect(machineB.getState().authBlocked).toBe(false)
  expect(machineB.getState().error).toBeNull()

  resubB()
  unsubCloud()
})

test('reuses an in-flight remote catalog request when switching away and back before completion', async () => {
  let resolveCatalog: ((payload: RemoteRunnerCatalogPayload) => void) | null = null
  const readCatalog = vi.fn(
    () =>
      new Promise<RemoteRunnerCatalogPayload>(resolve => {
        resolveCatalog = resolve
      })
  )
  const registry = createRemoteDeviceCatalogRegistry(readCatalog)
  const entry = registry.getOrCreate('machine-b')

  const unsub1 = entry.subscribe(() => {})
  const firstLoad = entry.loadIfNeeded()
  await Promise.resolve()
  expect(readCatalog).toHaveBeenCalledTimes(1)

  // Switch away to another device while the first request is still in flight.
  unsub1()
  await Promise.resolve()

  // Switch back before the request settles: must reuse the in-flight request without re-fetching.
  const notifications = vi.fn()
  const unsub2 = entry.subscribe(notifications)
  const secondLoad = entry.loadIfNeeded()
  await Promise.resolve()
  expect(secondLoad).toBe(firstLoad)
  expect(readCatalog).toHaveBeenCalledTimes(1)

  resolveCatalog!({
    models: [
      {
        runtime: 'acp',
        provider: 'antigravity',
        provider_instance_id: 'antigravity',
        model_id: 'gemini-4-carbon',
        label: 'Gemini 4 Carbon',
        account_label: 'Antigravity',
        is_default: true,
      },
    ],
  })
  await Promise.all([firstLoad, secondLoad])

  expect(readCatalog).toHaveBeenCalledTimes(1)
  expect(notifications).toHaveBeenCalled()
  expect(entry.getState().models).toHaveLength(1)
  unsub2()
})

test('remote device catalog registry stays bounded at 64 entries even with active subscriptions', () => {
  const registry = createRemoteDeviceCatalogRegistry(async () => ({ models: [] }))
  const unsubscribers: Array<() => void> = []
  for (let index = 0; index < 70; index += 1) {
    const entry = registry.getOrCreate(`device-${index}`)
    unsubscribers.push(entry.subscribe(() => {}))
  }
  expect(registry.size()).toBe(64)
  expect(registry.get('device-0')).toBeUndefined()
  expect(registry.get('device-69')).toBeDefined()

  // Idle entries are evicted before subscribed ones when a new device arrives.
  unsubscribers[69]()
  registry.getOrCreate('device-70')
  expect(registry.size()).toBe(64)
  expect(registry.get('device-69')).toBeUndefined()
  expect(registry.get('device-70')).toBeDefined()

  for (const unsubscribe of unsubscribers) unsubscribe()
})

test('shares merged model arrays across panes until an underlying source changes', async () => {
  const cloudModel = {
    name: 'cloud-model',
    type: 'public',
    config: { protocol: 'openai-responses' },
  }
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async () => Response.json({ data: [cloudModel] }))
  )
  const { modelApi } = createHybridWorkbenchServices({
    apiBaseUrl: 'https://cloud.example.test/api',
    socketBaseUrl: 'https://cloud.example.test',
    socketPath: '/socket.io',
    token: 'test-token',
    user: { id: 1, user_name: 'tester', email: 'tester@example.test' },
  })
  await modelApi.listModels({ cloudOnly: true })
  let unsubscribe: (() => void) | undefined
  const localReady = new Promise<void>(resolve => {
    unsubscribe = modelApi.subscribe?.(resolve)
  })
  await modelApi.listModels()
  await localReady
  unsubscribe?.()
  const first = await modelApi.listModels()
  const second = await modelApi.listModels()
  expect(first.data).toEqual([localModel, cloudModel])
  expect(second.data).toBe(first.data)
})
