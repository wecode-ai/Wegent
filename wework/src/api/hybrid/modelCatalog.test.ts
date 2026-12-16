import { afterEach, expect, test, vi } from 'vitest'
import { createHybridWorkbenchServices } from './hybridServices'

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
