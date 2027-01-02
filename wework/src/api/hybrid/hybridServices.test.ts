import { afterEach, expect, test, vi } from 'vitest'
import type { Attachment, DeviceInfo } from '@/types/api'
import { renderHook } from '@testing-library/react'
import * as runtimeMode from '@/lib/runtime-mode'
import { mapWorkbenchDeviceMetadata, readRegisteredDeviceNames } from '@/lib/workbench-device'
import { DISCONNECTED_STATE } from '@/features/cloud-connection/CloudConnectionContext'
import { useResolvedWorkbenchServices } from '@/features/workbench/useWorkbenchServiceGraph'
import { WORKBENCH_AUTOMATIONS_CHANGED_EVENT } from '@/features/workbench/workbenchCloudDataEvents'
import { formatOperationError } from '@/lib/operation-error'
import { createHybridWorkbenchServices } from './hybridServices'
import { getScheduleCatalog } from '../../../dsh/ui-automations/src/scheduleDirectory'
import { scheduleOwnerKey } from '../../../dsh/ui-automations/src/contract'
import {
  createRemoteDeviceCatalogRegistry,
  type RemoteRunnerCatalogPayload,
} from './remoteDeviceCatalog'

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
  const schedules = result.current.automationApi!
  request.mockResolvedValueOnce({ items: [] })
  await schedules.listAutomations()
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
  await expect(schedules.listAutomations({ cached: true })).rejects.toMatchObject({
    name: 'AbortError',
  })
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

test('pauses a previous device’s schedule even after the new executor lists the same ID', async () => {
  const identity = { userId: 1, roleId: 'review' }
  const member = { ...identity, deviceId: 'cloud', name: 'Review' }
  const members = new Map([[scheduleOwnerKey(member), member]])
  const directory = { userId: 1, members, deviceIds: [member.deviceId] }
  const devices: DeviceInfo[] = [
    {
      id: 0,
      device_id: 'desktop',
      name: 'Desktop',
      device_type: 'local',
      status: 'online',
      is_default: true,
    },
  ]
  const row = (deviceId: string) => ({
    id: 'shared',
    enabled: true,
    sourceDeviceId: 'cloud',
    schedule: { type: 'interval', value: 1, unit: 'days' },
    taskRequest: { deviceId, standInOwner: identity, standInCalendar: {} },
  })
  const local = row('desktop')
  const cloud = row('cloud')
  const executor = (item: typeof local) => async (method: string, params: { enabled: boolean }) => {
    if (method === 'runtime.automations.list') return { items: [item] }
    if (method === 'runtime.automations.toggle') {
      item.enabled = params.enabled
      return { automation: item }
    }
    throw new Error(method)
  }
  request.mockImplementation(executor(local))
  remoteRequest.mockImplementation(executor(cloud))
  const services = createServices()
  const api = services.automationApi!
  const { items } = await api.listAutomations()
  const [schedule] = items
  const catalog = getScheduleCatalog(directory, items, devices, 'Independent')
  const names = catalog.deviceNames(devices, 'Current device')
  const entry = catalog.targetFor(schedule, names)
  expect(entry?.group.items).toEqual([schedule])
  const target = entry?.owner
  expect(target).toMatchObject({ ...identity, deviceId: 'local-device', name: 'Review · Desktop' })
  const renamed = mapWorkbenchDeviceMetadata(devices, device => ({
    ...device,
    name: 'Office',
    status: 'busy',
  }))
  expect(getScheduleCatalog(directory, items, renamed, 'Independent')).toBe(catalog)
  const updated = catalog.deviceNames(renamed, 'Current device')
  expect(catalog.targetFor(schedule, updated)?.owner?.name).toBe('Review · Office')
  const idle = mapWorkbenchDeviceMetadata(renamed, device => ({ ...device, status: 'online' }))
  expect(catalog.deviceNames(idle, 'Current device')).toBe(updated)
  const ambiguous = [...devices, { ...devices[0], id: 1, device_type: 'cloud' }]
  const visible = (rows: typeof items, sources = devices) =>
    Array.from(getScheduleCatalog(directory, rows, sources, 'Independent').groups.values()).flatMap(
      group => group.items
    )
  expect(visible(items, ambiguous)).toEqual([])
  expect([...members.values()]).toEqual([{ ...identity, deviceId: 'cloud', name: 'Review' }])
  for (const overrides of [
    { deviceId: undefined },
    { deviceId: 'cloud' },
    { standInOwner: { ...identity, userId: 2 } },
    { standInOwner: { ...identity, roleId: 'retired' } },
  ]) {
    const other = { ...schedule, taskRequest: { ...schedule.taskRequest!, ...overrides } }
    expect(visible([other])).toEqual([])
  }
  status.mockResolvedValue({ running: true, ready: true, deviceId: 'desktop' })
  const remote = {
    id: 1,
    device_type: 'cloud',
    device_id: 'cloud',
    name: 'Cloud',
    status: 'online',
  }
  vi.stubGlobal('fetch', async () => Response.json({ items: [remote] }))
  await services.cloudBackgroundApi!.listDevices!()
  expect((await api.listAutomations({ deviceId: member.deviceId })).items).toMatchObject([
    { id: schedule.id, sourceDeviceId: member.deviceId },
  ])
  await api.toggleAutomation(schedule, false)
  expect(local.enabled).toBe(false)
  expect(cloud.enabled).toBe(true)
})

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

test('keeps same-ID calendars on their own devices and drops revoked peer snapshots', async () => {
  status.mockResolvedValue({ running: true, ready: true, deviceId: task.deviceId })
  const peer = {
    id: 2,
    device_type: 'app',
    device_id: 'peer',
    app_device_id: 'peer-alias',
    execution_target_id: 'peer-target',
    name: 'Studio',
    status: 'online',
    runtime_features: { remoteTaskAccess: { version: 1, enabled: true } },
  }
  vi.stubGlobal('fetch', async () => Response.json({ items: [peer] }))
  const calendar = {
    id: 'stand-in-weekly-review-1',
    version: 1,
    schedule: { type: 'cron', expression: '0 9 * * 1' },
    taskRequest: { standInCalendar: {}, standInOwner: { userId: 1, roleId: '@primary' } },
  }
  request.mockResolvedValue({ items: [calendar] })
  remoteRequest.mockResolvedValue({ items: [calendar] })
  const { cloudBackgroundApi, automationApi } = createServices()
  const api = automationApi!
  const started = Promise.withResolvers<void>()
  const local = Promise.withResolvers<{ items: (typeof calendar)[] }>()
  request.mockImplementationOnce(() => {
    started.resolve()
    return local.promise
  })
  const cold = api.listAutomations({ deviceId: task.deviceId })
  await started.promise
  expect(remoteRequest).not.toHaveBeenCalled()
  await cloudBackgroundApi!.listDevices!()
  const assistantDeviceIds = ['peer-alias', 'peer-target']
  const read = () => api.listAutomations({ assistantDeviceIds, cached: true })
  const changed = () =>
    new Promise(resolve =>
      window.addEventListener(WORKBENCH_AUTOMATIONS_CHANGED_EVENT, resolve, { once: true })
    )
  const remoteReady = changed()
  expect(await api.listAutomations({ assistantDeviceIds })).toEqual({ items: [], pending: true })
  await remoteReady
  const partial = await read()
  expect(partial).toMatchObject({ pending: true, items: [{ sourceDeviceId: 'peer-target' }] })
  const localReady = changed()
  local.resolve({ items: [calendar] })
  await localReady
  const { items } = await read()
  expect(items.map(item => item.sourceDeviceId)).toEqual(['desktop', 'peer-target'])
  expect(items[0]).toBe((await cold).items[0])
  expect(items[1]).toBe(partial.items[0])
  expect(remoteRequest).toHaveBeenCalledTimes(1)
  const independent = await api.listAutomations()
  expect(independent.items).toHaveLength(1)
  expect(independent.items[0]).toBe(items[0])
  await api.listAutomationRuns(items[0])
  expect(remoteRequest).toHaveBeenCalledTimes(1)
  await api.listAutomationRuns(items[1])
  expect(remoteRequest).toHaveBeenLastCalledWith(
    'runtime.automation_runs.list',
    { automationId: calendar.id },
    'peer-target'
  )

  remoteRequest.mockResolvedValueOnce({ automation: { ...calendar, version: 2, enabled: false } })
  await api.toggleAutomation(items[1], false)
  expect((await read()).items.map(item => [item.sourceDeviceId, item.version])).toEqual([
    ['desktop', 1],
    ['peer-target', 2],
  ])
  expect(remoteRequest).toHaveBeenLastCalledWith(
    'runtime.automations.toggle',
    { automationId: calendar.id, enabled: false },
    'peer-target'
  )

  // A scheduled attempt can leave the version and next occurrence unchanged.
  const ranAt = '2026-12-28T09:00:00Z'
  request.mockResolvedValueOnce({ items: [{ ...calendar, lastRunAt: ranAt, updatedAt: ranAt }] })
  await api.listAutomations()
  expect((await read()).items[0]).toMatchObject({ lastRunAt: ranAt, updatedAt: ranAt })

  peer.runtime_features.remoteTaskAccess.enabled = false
  await cloudBackgroundApi!.listDevices!()
  expect((await read()).items.map(item => item.sourceDeviceId)).toEqual(['desktop'])
  await expect(api.listAutomationRuns(items[1])).rejects.toMatchObject({
    code: 'remote_control_disabled',
  })
  expect(remoteRequest).toHaveBeenCalledTimes(3)

  request.mockRejectedValueOnce(new Error('Executor disconnected'))
  expect(await api.listAutomations()).toMatchObject({
    failed: true,
    items: [{ sourceDeviceId: 'desktop', id: calendar.id }],
  })
  request.mockRejectedValueOnce({ code: 'permission_denied' })
  expect(await api.listAutomations()).toEqual({ failed: true, items: [] })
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

test('keeps distinct registration names without granting access through a shared alias', async () => {
  status.mockResolvedValue({ running: true, ready: true, deviceId: 'desktop' })
  const peer = {
    id: 2,
    device_type: 'app',
    device_id: 'peer',
    app_device_id: 'shared',
    execution_target_id: 'peer-route',
    name: 'Studio',
    status: 'online',
    runtime_features: { remoteTaskAccess: { version: 1, enabled: false } },
  }
  const other = {
    ...peer,
    id: 3,
    device_id: 'other',
    execution_target_id: 'other-route',
    name: 'Laptop',
  }
  vi.stubGlobal('fetch', async () => Response.json({ items: [peer, other] }))
  const { cloudBackgroundApi, runtimeWorkApi } = createServices()
  const devices = await cloudBackgroundApi!.listDevices!()
  const names = readRegisteredDeviceNames(devices)
  expect(names.get('shared')).toBeNull()
  expect(names.get('peer-route')).toBe('Studio')
  expect(names.get('other-route')).toBe('Laptop')
  expect(devices.some(device => device.device_type === 'app')).toBe(false)
  const address = { ...task, deviceId: 'peer-route' }
  await expect(
    runtimeWorkApi!.sendRuntimeMessage({ address, message: 'resume' })
  ).rejects.toMatchObject({
    code: 'remote_control_disabled',
  })
  peer.name = 'Renamed'
  const refreshed = await cloudBackgroundApi!.listDevices!()
  expect(readRegisteredDeviceNames(refreshed).get('peer-route')).toBe('Renamed')
  expect(names.get('peer-route')).toBe('Studio')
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

test('sends image-only turns through both peer App HTTP endpoints', async () => {
  status.mockResolvedValue({ running: true, ready: true, deviceId: 'desktop' })
  const app = {
    id: 2,
    device_type: 'app',
    device_id: 'peer',
    name: 'Peer',
    status: 'online',
    execution_target_id: 'peer-target',
    runtime_features: { remoteTaskAccess: { version: 1, enabled: true } },
  }
  const sent = new Map<string, unknown>()
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!init.body) return Response.json({ items: [app] })
    sent.set(new URL(url).pathname.split('/').at(-1)!, JSON.parse(String(init.body)))
    return Response.json({ accepted: true })
  })
  const { runtimeWorkApi, cloudBackgroundApi } = createServices()
  await cloudBackgroundApi!.listDevices!()
  const turn = {
    address: { ...task, deviceId: app.execution_target_id },
    message: '',
    attachmentIds: [42],
  }
  await runtimeWorkApi!.sendRuntimeMessage(turn)
  await runtimeWorkApi!.interruptAndSendRuntimeMessage(turn)
  for (const endpoint of ['send', 'interrupt-and-send']) {
    expect(sent.get(endpoint)).toMatchObject({ ...turn, message: expect.stringMatching(/\S/) })
  }
  await runtimeWorkApi!.sendRuntimeMessage({ ...turn, message: 'Describe it' })
  expect(sent.get('send')).toMatchObject({ ...turn, message: 'Describe it' })
})

test('routes peer App composer requests to the registration while preserving executor identity', async () => {
  status.mockResolvedValue({ running: true, ready: true, deviceId: 'desktop' })
  const app = {
    id: 2,
    device_id: 'remote',
    app_device_id: 'remote-alias',
    device_type: 'app',
    name: 'Remote',
    status: 'online',
    execution_target_id: 'remote-runtime',
    runtime_features: { remoteTaskAccess: { version: 1, enabled: true } },
  }
  const fetch = vi.fn(async (url: string) =>
    url.includes('/plugins/installed')
      ? Response.json({ items: [] })
      : Response.json({ items: [app] })
  )
  vi.stubGlobal('fetch', fetch)
  remoteRequest.mockImplementation(async (method: string) => {
    if (method === 'runtime.composer.catalog.read') {
      return {
        taskId: 'peer-task',
        workspacePath: '/peer-workspace',
        projectPluginIds: [],
        apps: [],
        skills: [],
        marketplaces: [],
        store: { storePath: '/store', plugins: [] },
      }
    }
    if (method === 'runtime.composer.plugin_image.read') {
      return { mimeType: 'image/png', bytesBase64: 'AA==' }
    }
    return {}
  })
  const { composerCatalogApi, cloudBackgroundApi } = createServices()
  await cloudBackgroundApi!.listDevices!()

  await expect(
    composerCatalogApi!.readCatalog({ deviceId: 'remote-alias', taskId: 'peer-task' }, true)
  ).resolves.toMatchObject({
    taskId: 'peer-task',
    workspacePath: '/peer-workspace',
    cloudInventoryDeviceId: 'remote-runtime',
  })
  expect(remoteRequest).toHaveBeenCalledWith(
    'runtime.composer.catalog.read',
    { taskId: 'peer-task', forceRefresh: true },
    'remote-runtime'
  )

  const change = { revision: 'revision', changes: { speed: true } }
  for (const update of [undefined, change]) {
    await composerCatalogApi!.sessionConfig!(
      update ? 'remote-alias' : 'remote-runtime',
      'peer-task',
      update
    )
    expect(remoteRequest).toHaveBeenLastCalledWith(
      'runtime.tasks.acp_config',
      { deviceId: 'remote-alias', taskId: 'peer-task', ...update },
      'remote-runtime'
    )
  }

  await expect(
    composerCatalogApi!.readPluginImage!('remote-alias', '/plugins/pdf/icon.png')
  ).resolves.toEqual({ mimeType: 'image/png', bytesBase64: 'AA==' })
  expect(remoteRequest).toHaveBeenCalledWith(
    'runtime.composer.plugin_image.read',
    { path: '/plugins/pdf/icon.png' },
    'remote-runtime'
  )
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
  const { signal } = new AbortController()
  await cloudBackgroundApi!.listDevices!({ signal, deletedDeviceIds: ['old-host'] })
  await expect(cloudBackgroundApi!.listRuntimeWork!({ signal })).resolves.toMatchObject({
    projects: [],
  })
  expect(devices).toHaveBeenCalledTimes(1)

  const address = { ...task, deviceId: remote.device_id }
  for (const message of ['resume', 'continue']) {
    await expect(runtimeWorkApi!.sendRuntimeMessage({ address, message })).resolves.toMatchObject({
      accepted: true,
    })
  }
  await expect(
    runtimeWorkApi!.sendRuntimeMessage({
      address,
      message: 'Transfer',
      handoffTarget: { runtime: 'codex' },
    })
  ).resolves.toMatchObject({ accepted: false, code: 'handoff_not_allowed' })

  expect(devices).toHaveBeenCalledTimes(2)
  expect(
    remoteRequest.mock.calls.filter(([method]) => method === 'runtime.tasks.send')
  ).toHaveLength(2)
})

test('binds plugin changes to the selected marketplace and observed device lifetime', async () => {
  status.mockResolvedValue({ running: false, deviceId: 'desktop' })
  const remote = {
    id: 2,
    device_id: 'remote',
    device_type: 'remote',
    name: 'Remote',
    status: 'online',
    runtime_instance_id: 'first',
  }
  vi.stubGlobal('fetch', async () => Response.json({ items: [remote] }))
  const enabled = new Map([
    ['alpha', true],
    ['beta', true],
    ['wegent', true],
  ])
  remoteRequest.mockImplementation(async (rpc, { method, params, pluginsOnly }, deviceId) => {
    if (deviceId !== 'remote') throw new Error('Wrong device')
    if (rpc === 'runtime.composer.catalog.read' && pluginsOnly)
      return {
        scope: 'workspace',
        runtime: 'codex',
        taskId: null,
        workspacePath: '',
        projectPluginIds: [],
        apps: [],
        skills: [],
        store: {
          storePath: '/store',
          plugins: [
            {
              name: 'extra',
              marketplace: 'wegent',
              enabled: true,
              pluginPath: '/store/extra',
              packageId: 'extra',
              installedPluginId: 19,
              cloudPluginId: 31,
            },
          ],
        },
        marketplaces: Array.from(enabled, ([name, active]) => ({
          name,
          plugins: [{ name: 'search', enabled: active }],
        })),
      }
    if (method !== 'config/value/write') throw new Error('Unexpected marketplace discovery')
    const market = /^plugins\."search@([^"]+)"\.enabled$/.exec(params.keyPath)?.[1]
    if (!market) throw new Error('Missing marketplace')
    enabled.set(market, params.value)
    return {}
  })
  const { cloudBackgroundApi, projectDevicePluginApi } = createServices()
  await cloudBackgroundApi!.listDevices!()
  const api = projectDevicePluginApi!('remote')
  const [, beta, managed, store] = (await api.readInstalledPlugins()).items
  expect(store?.spec.source.pluginKey).toBe('extra')
  expect(store?.spec.sourcePayload?.cloudPluginId).toBe(31)
  await expect(api.setPluginEnabled(store!, false)).rejects.toThrow()
  await expect(api.setPluginEnabled(managed!, false)).rejects.toThrow()
  await api.setPluginEnabled(beta!, false)
  const refreshed = (await api.readInstalledPlugins()).items
  expect(refreshed.map(plugin => plugin.spec.enabled)).toEqual([true, false, true, true])
  remote.runtime_instance_id = 'replacement'
  await cloudBackgroundApi!.listDevices!()
  await expect(api.setPluginEnabled(refreshed[0]!, false)).rejects.toThrow()
  expect(enabled.get('alpha')).toBe(true)
  expect(request).not.toHaveBeenCalled()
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
  resubB()
  const unsubBlocked = machineB.subscribe(() => {})
  await machineB.loadIfNeeded()
  expect(machineB.getState().authBlocked).toBe(true)

  await machineB.refresh()
  expect(machineB.getState().authBlocked).toBe(false)
  expect(machineB.getState().error).toBeNull()

  unsubBlocked()
  unsubCloud()
})

const remoteRunnerCatalog: RemoteRunnerCatalogPayload = {
  models: [
    {
      runtime: 'codex',
      provider: 'openai',
      model_id: 'native',
      local_model_id: 'native',
      label: 'Native',
      account_label: 'OpenAI',
      is_default: true,
    },
  ],
}

test('an open model picker recovers its first offline catalog when the device returns', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  status.mockResolvedValue({ running: false, deviceId: 'desktop' })
  const device = {
    id: 2,
    device_id: 'remote',
    device_type: 'remote',
    name: 'Remote',
    status: 'offline',
  }
  vi.stubGlobal('fetch', async () => Response.json({ items: [device], data: [] }))
  remoteRequest.mockResolvedValue(remoteRunnerCatalog)
  const { modelApi, cloudBackgroundApi } = createServices()
  const target = { deviceId: device.device_id }
  const release = modelApi.subscribe?.(() => {}, target)
  await modelApi.listModels(target)
  await vi.waitFor(async () =>
    expect((await modelApi.listModels(target)).deviceCatalogError?.code).toBe('device_disconnected')
  )
  device.status = 'online'
  await cloudBackgroundApi!.listDevices!()
  await vi.waitFor(async () => {
    const catalog = await modelApi.listModels(target)
    expect(catalog.deviceCatalogLoading).toBe(false)
    expect(catalog.deviceCatalogError).toBeNull()
    expect(catalog.data).toContainEqual(expect.objectContaining({ name: 'native' }))
  })
  await cloudBackgroundApi!.listDevices!()
  expect(
    remoteRequest.mock.calls.filter(([method]) => method === 'runtime.runner.catalog')
  ).toHaveLength(1)
  release?.()
})

test.each(['reopen', 'detach during read', 'reconnect during read'])(
  'a failed first catalog load recovers once on %s',
  async boundary => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const readCatalog = vi
      .fn<() => Promise<RemoteRunnerCatalogPayload>>()
      .mockRejectedValueOnce(new Error('executor-offline:remote'))
      .mockResolvedValue(remoteRunnerCatalog)
    const entry = createRemoteDeviceCatalogRegistry(readCatalog).getOrCreate('remote')
    const unsubscribe = entry.subscribe(() => void entry.loadIfNeeded())
    const pending = entry.loadIfNeeded()
    if (boundary === 'detach during read') unsubscribe()
    if (boundary === 'reconnect during read') {
      entry.reconnect()
      entry.reconnect()
    }
    await pending
    if (boundary === 'reopen') {
      await entry.loadIfNeeded()
      expect(entry.getState().error).toMatchObject({ code: 'device_disconnected' })
      expect(readCatalog).toHaveBeenCalledTimes(1)
      unsubscribe()
      await Promise.resolve()
    }

    const detach = entry.subscribe(() => void entry.loadIfNeeded())
    await Promise.all([entry.loadIfNeeded(), entry.loadIfNeeded()])
    expect(entry.getState().models.map(model => model.name)).toEqual(['native'])
    expect(entry.getState().error).toBeNull()
    expect(readCatalog).toHaveBeenCalledTimes(2)
    if (boundary === 'reconnect during read') unsubscribe()
    detach()
  }
)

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

test('a failed supervisor catalog lookup is retried by the next explicit lookup', async () => {
  const cloudModel = { name: 'restored', type: 'public', config: { protocol: 'openai-responses' } }
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response('{}', { status: 503 }))
    .mockResolvedValueOnce(Response.json({ data: [cloudModel] }))
  vi.stubGlobal('fetch', fetch)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const { modelApi } = createServices()
  const lookup = () => modelApi.listModels({ waitForCatalogs: 'all' })
  await expect(lookup()).rejects.toMatchObject({ status: 503 })
  await expect(lookup()).resolves.toEqual({ data: [localModel, cloudModel] })
  expect(fetch).toHaveBeenCalledTimes(2)
})

test('local model identities remain available while name resolution waits for the cloud catalog', async () => {
  let release!: (response: Response) => void
  const pending = new Promise<Response>(resolve => {
    release = resolve
  })
  vi.stubGlobal('fetch', vi.fn().mockReturnValue(pending))
  const { modelApi } = createServices()
  const both = modelApi.listModels({ waitForCatalogs: 'all' })
  const cloudModel = {
    name: localModel.name,
    type: 'public',
    config: { protocol: 'openai-responses' },
  }
  try {
    await expect(modelApi.listModels({ waitForCatalogs: 'local' })).resolves.toEqual({
      data: [localModel],
    })
  } finally {
    release(Response.json({ data: [cloudModel] }))
  }
  expect((await both).data).toEqual([localModel, cloudModel])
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
  const { modelApi } = createServices()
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

test('names the local file that can no longer be read for a cloud upload', async () => {
  const services = createServices()

  const error = await services.attachmentApi!.uploadLocalAttachmentToCloud!({
    id: -1,
    filename: '报表.xlsx',
    local_path: 'C:/moved/报表.xlsx',
  } as Attachment).catch(cause => cause)

  expect(formatOperationError(error, 'fallback')).toContain('报表.xlsx')
})
