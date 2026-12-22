import { afterEach, expect, test, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import * as runtimeMode from '@/lib/runtime-mode'
import { DISCONNECTED_STATE } from '@/features/cloud-connection/CloudConnectionContext'
import { useResolvedWorkbenchServices } from '@/features/workbench/useWorkbenchServiceGraph'
import { createHybridWorkbenchServices } from './hybridServices'

const { localModel, request, remoteRequest, status } = vi.hoisted(() => ({
  request: vi.fn(),
  remoteRequest: vi.fn(),
  status: vi.fn(),
  localModel: { name: 'local-model', type: 'runtime' },
}))

vi.mock('@/api/local/localServices', async importOriginal => {
  const services = await importOriginal<typeof import('@/api/local/localServices')>()
  return {
    ...services,
    createLocalAppServices: (options: Parameters<typeof services.createLocalAppServices>[0]) => ({
      ...services.createLocalAppServices({
        ...options,
        ensure: status,
        request,
        subscribe: async () => () => {},
      }),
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
      request: remoteRequest,
      subscribe: () => () => {},
    }),
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

test('keeps open projects through rotation and invalidates their services on re-login', async () => {
  vi.spyOn(runtimeMode, 'isLocalFirstAppRuntime').mockReturnValue(true)
  const user = { id: 1, email: 'tester@example.test', user_name: 'tester' }
  let token = 'first'
  const getTokenForAccount = () => token
  const session = new AbortController()
  const account = { signal: session.signal, onRefresh: () => () => {} }
  const { result, rerender } = renderHook(
    accountSession =>
      useResolvedWorkbenchServices(user, {
        ...DISCONNECTED_STATE,
        status: 'connected',
        isConnected: true,
        apiBaseUrl: 'https://cloud.example.test/api',
        backendUrl: 'https://cloud.example.test',
        socketBaseUrl: 'https://cloud.example.test',
        socketPath: '/socket.io',
        accountSession,
        user,
        token,
        getTokenForAccount,
        serviceKey: token,
        connectWithAuthorization: vi.fn(),
        refreshUser: vi.fn(),
        disconnect: vi.fn(),
      }),
    { initialProps: account }
  )
  const active = result.current.sharedWorkspaceApi!
  token = 'second'
  rerender(account)
  expect(result.current.sharedWorkspaceApi).toBe(active)
  vi.stubGlobal('fetch', async (_url: string, options: RequestInit) =>
    new Headers(options.headers).get('Authorization') === 'Bearer second'
      ? Response.json({ id: 'project-1' })
      : new Response('{}', { status: 401 })
  )
  await expect(active.projects.get('project-1')).resolves.toMatchObject({ id: 'project-1' })
  session.abort()
  rerender({ ...account, signal: new AbortController().signal })
  expect(result.current.sharedWorkspaceApi).not.toBe(active)
  await expect(active.projects.get('project-1')).rejects.toMatchObject({ status: 401 })
})

function createServices() {
  return createHybridWorkbenchServices({
    apiBaseUrl: 'https://cloud.example.test/api',
    socketBaseUrl: 'https://cloud.example.test',
    socketPath: '/socket.io',
    getToken: () => 'test-token',
    user: { id: 1, user_name: 'tester', email: 'tester@example.test' },
  })
}

const task = {
  deviceId: 'desktop',
  taskId: 'task',
  runtime: 'claude_code',
  workspacePath: 'project',
} as const

test('shares a single local identity lookup across concurrent cold stand-in reads', async () => {
  status.mockResolvedValue({ running: true, ready: true, deviceId: task.deviceId })
  request.mockImplementation(async (_method, { taskId }) => ({ success: true, task: { taskId } }))
  const { standInApi } = createServices()
  const ids = ['first', 'second']
  const results = await Promise.all(ids.map(id => standInApi!.readTask(task.deviceId, id)))

  expect(results.map(result => result.task?.taskId)).toEqual(ids)
  expect(status).toHaveBeenCalledTimes(1)
  expect(remoteRequest).not.toHaveBeenCalled()
})

test('routes restored project turns locally even before the device catalog loads', async () => {
  status.mockResolvedValue({
    running: true,
    ready: true,
    deviceId: task.deviceId,
    runtimeInstanceId: 'instance',
  })
  request.mockImplementation(async (method: string) =>
    method === 'runtime.stand_in.device_identity'
      ? { deviceId: 'desktop', backendDeviceId: 'app-record-42' }
      : { accepted: true }
  )
  const { runtimeWorkApi } = createServices()

  for (const [field, deviceId] of [
    ['cloudProjectId', task.deviceId],
    ['cloud_project_id', 'instance'],
  ]) {
    await runtimeWorkApi!.sendRuntimeMessage({
      address: {
        ...task,
        deviceId,
        runtimeHandle: { [field]: 7, executionDeviceId: 'local-device' },
      },
      message: 'continue',
    })
  }

  const turns = request.mock.calls.filter(([method]) => method === 'runtime.tasks.send')
  expect(turns).toHaveLength(2)
  for (const [, payload] of turns) {
    expect(payload.executionRequest).toMatchObject({
      cloudProjectId: '7',
      device_id: 'desktop',
      execution_device_id: 'app-record-42',
    })
  }
  expect(remoteRequest).not.toHaveBeenCalled()
})

test('keeps an unresolved task off the relay and rediscovers the local device when it recovers', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ items: [] }))
  )
  status.mockRejectedValue(new Error('local executor unavailable'))
  const { runtimeWorkApi, deviceApi } = createServices()

  await expect(
    runtimeWorkApi!.sendRuntimeMessage({ address: task, message: 'resume' })
  ).rejects.toThrow('executor-not-found')
  expect(remoteRequest).not.toHaveBeenCalled()

  status.mockResolvedValue({ running: true, ready: true, deviceId: 'desktop' })
  request.mockResolvedValue({ accepted: true, taskId: task.taskId, deviceId: 'desktop' })
  await runtimeWorkApi!.createRuntimeTask({
    ...task,
    deviceId: 'local-device',
    executionDeviceId: 'app-record-42',
    title: 'Task',
    message: 'start',
  })
  const created = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
  expect(created.executionRequest).toMatchObject({
    device_id: 'desktop',
    execution_device_id: 'app-record-42',
  })

  status.mockResolvedValue({ running: true, ready: true, deviceId: 'replacement' })
  await deviceApi.listDevices()
  await expect(
    runtimeWorkApi!.sendRuntimeMessage({ address: task, message: 'retry' })
  ).rejects.toThrow('executor-not-found')
  expect(remoteRequest).not.toHaveBeenCalled()
})

test('rejects a side chat before the remote App HTTP transport can discard the source', async () => {
  status.mockResolvedValue({ running: true, ready: true, deviceId: 'desktop' })
  const app = {
    id: 2,
    device_id: 'remote',
    device_type: 'app',
    name: 'Remote',
    status: 'online',
    execution_target_id: 'remote-runtime',
    runtime_features: { remoteTaskAccess: { version: 1, enabled: true } },
  }
  const fetch = vi.fn(async (url: string) =>
    url.endsWith('/runtime-work/create')
      ? Response.json({ accepted: true, taskId: 'child', deviceId: app.execution_target_id })
      : Response.json({ items: [app] })
  )
  vi.stubGlobal('fetch', fetch)
  const { runtimeWorkApi, cloudBackgroundApi } = createServices()
  const devices = await cloudBackgroundApi!.listDevices!()
  expect(devices).toContainEqual(expect.objectContaining({ device_id: app.execution_target_id }))
  const source = { ...task, deviceId: app.execution_target_id, runtime: 'acp' } as const
  const create = { ...source, taskId: 'child', message: 'question', ephemeral: true }
  await expect(
    runtimeWorkApi!.createRuntimeTask({ ...create, sideSource: source })
  ).rejects.toThrow('remote-app-side-source-unsupported')
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(remoteRequest).not.toHaveBeenCalled()
  await expect(runtimeWorkApi!.createRuntimeTask(create)).resolves.toMatchObject({ accepted: true })
  expect(fetch).toHaveBeenCalledTimes(2)
})

test('refreshes an offline relay on demand and reuses the recovered route', async () => {
  status.mockResolvedValue({ running: false, deviceId: 'desktop' })
  const remote = { id: 2, device_id: 'remote', device_type: 'remote', name: 'Remote' }
  const devices = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ items: [{ ...remote, status: 'offline' }] }))
    .mockResolvedValueOnce(Response.json({ items: [{ ...remote, status: 'online' }] }))
  vi.stubGlobal('fetch', devices)
  remoteRequest.mockResolvedValue({ accepted: true })
  const { runtimeWorkApi, cloudBackgroundApi } = createServices()
  await cloudBackgroundApi!.listDevices!()

  const address = { ...task, deviceId: remote.device_id }
  for (const message of ['resume', 'continue']) {
    await expect(runtimeWorkApi!.sendRuntimeMessage({ address, message })).resolves.toMatchObject({
      accepted: true,
    })
  }

  expect(devices).toHaveBeenCalledTimes(2)
  expect(
    remoteRequest.mock.calls.filter(([method]) => method === 'runtime.tasks.send')
  ).toHaveLength(2)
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
  const { modelApi } = createServices()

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
