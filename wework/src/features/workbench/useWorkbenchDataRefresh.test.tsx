import { act, renderHook, waitFor } from '@testing-library/react'
import { useState, useSyncExternalStore } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { ExecutorClient } from '@/api/executorAccess'
import { LOCAL_USER } from '@/api/local/localSession'
import type { DeviceInfo, RuntimeWorkListResponse, User } from '@/types/api'
import type { WorkbenchServices } from './workbenchServices'
import { useWorkbenchDataRefresh } from './useWorkbenchDataRefresh'
import { createWorkbenchSessionState } from './workbenchSessionState'
import { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle'
import { readCachedDeviceList } from './workbenchCloudStatus'
import { qualifyLocalRuntimeWork } from '@/lib/local-runtime-sidebar-identity'
import {
  AmbiguousExecutorIdentityError,
  attachDeletedDeviceIds,
  attachRegisteredDeviceIds,
  readDeletedDeviceIds,
} from '@/lib/workbench-device'
import { createDeviceApi } from '@/api/devices'
import { runtimeProjectUiId, standaloneRuntimeProjectKey } from '@/lib/runtime-project'
import { buildRuntimeTaskRoute, navigateTo, parseRuntimeTaskRoute } from '@/lib/navigation'
import * as refreshHelpers from './workbenchDataRefreshHelpers'
import {
  readCachedRemoteRuntimeWork,
  writeCachedRemoteRuntimeWork,
  workbenchCacheScope,
} from './remoteRuntimeWorkCache'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept
    reject = fail
  })
  return { promise, resolve, reject }
}

const work: RuntimeWorkListResponse = {
  projects: [],
  chats: [
    {
      deviceId: 'local-device',
      workspacePath: '/workspace',
      available: true,
      tasks: [{ taskId: 'task-1', workspacePath: '/workspace', title: 'Task', runtime: 'codex' }],
    },
  ],
  totalTasks: 1,
}
const devices: DeviceInfo[] = [
  {
    id: 1,
    device_id: 'local-device',
    name: 'Local',
    status: 'online',
    device_type: 'local',
    is_default: true,
  },
]
const services = {} as WorkbenchServices

function setup(
  listRuntimeWork = vi.fn().mockResolvedValue(work),
  listDevices = vi.fn().mockResolvedValue(devices),
  workbenchServices = services,
  ownershipKey?: string,
  canNavigate?: () => boolean,
  lifecycleEnabled = false
) {
  const executorClient = {
    runtime: { listRuntimeWork },
    commands: { listDevices },
  } as unknown as ExecutorClient
  const hook = renderHook(
    ({
      user,
      client,
      ownershipKey,
    }: {
      user: User
      client: ExecutorClient
      ownershipKey?: string
    }) => {
      const [stateSource] = useState(() =>
        createWorkbenchSessionState(
          user,
          new RuntimeTaskLifecycleStore('data-refresh-fixture'),
          lifecycleEnabled
        )
      )
      const { state } = useSyncExternalStore(stateSource.subscribe, stateSource.getSnapshot)
      const dispatch = stateSource.dispatch
      const actions = useWorkbenchDataRefresh({
        user,
        ownershipKey,
        executorClient: client,
        services: workbenchServices,
        stateSource,
        canNavigate,
      })
      return { state, dispatch, lifecycleStore: stateSource.lifecycleStore, ...actions }
    },
    {
      initialProps: { user: LOCAL_USER, client: executorClient, ownershipKey } as {
        user: User
        client: ExecutorClient
        ownershipKey?: string
      },
    }
  )
  return { ...hook, executorClient, listRuntimeWork, listDevices }
}

describe('useWorkbenchDataRefresh', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
  })

  test('refreshes Goal and settlement snapshots by address without reloading the catalog', async () => {
    const hook = setup(undefined, undefined, services, undefined, undefined, true)
    await waitFor(() => expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('ready'))
    const task = { ...work.chats[0].tasks[0], running: true, optimistic: true }
    const getTask = vi.fn().mockResolvedValue(task)
    hook.executorClient.runtime.getRuntimeTask = getTask
    hook.listRuntimeWork.mockClear()
    const address = { deviceId: 'local-device', taskId: 'task-1', workspacePath: '/workspace' }
    await act(async () => {
      for (let index = 0; index < 8; index++) {
        expect(await hook.result.current.refreshRuntimeTask(address)).toEqual({
          ...task,
          optimistic: false,
        })
      }
    })
    expect(getTask).toHaveBeenCalledTimes(8)
    expect(getTask).toHaveBeenLastCalledWith(address)
    expect(hook.listRuntimeWork).not.toHaveBeenCalled()
    act(() => {
      hook.result.current.lifecycleStore.syncRuntimeTask(address, {
        ...work.chats[0].tasks[0],
        running: false,
        executionState: {
          revision: '2',
          phase: 'idle',
          turnId: null,
          latestTurnId: 'finished',
          outcome: 'succeeded',
        },
      })
    })
    getTask.mockClear()
    expect(await hook.result.current.refreshRuntimeTask(address, 'finished')).toMatchObject({
      running: false,
      executionState: { latestTurnId: 'finished' },
    })
    expect(getTask).not.toHaveBeenCalled()
    expect(await hook.result.current.refreshRuntimeTask(address, 'other')).toMatchObject({
      running: true,
    })
    act(() => hook.result.current.updateLocalRuntimeTaskSupervisor(address, null))
    getTask.mockResolvedValue({ ...task, running: false, supervisor: null })
    expect(await hook.result.current.refreshRuntimeTask(address, 'finished')).toMatchObject({
      supervisor: null,
    })
    getTask.mockResolvedValue(null)
    expect(await hook.result.current.refreshRuntimeTask(address)).toBeNull()
    expect(hook.listRuntimeWork).not.toHaveBeenCalled()
    getTask.mockRejectedValue(new Error('owner unavailable'))
    await expect(hook.result.current.refreshRuntimeTask(address)).rejects.toThrow(
      'owner unavailable'
    )
    expect(hook.listRuntimeWork).not.toHaveBeenCalled()
  })

  test('preserves newer title and supervisor events while a point snapshot is pending', async () => {
    const hook = setup()
    await waitFor(() => expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('ready'))
    const pending = deferred<RuntimeWorkListResponse['chats'][number]['tasks'][number]>()
    hook.executorClient.runtime.getRuntimeTask = vi.fn().mockReturnValue(pending.promise)
    const address = { deviceId: 'local-device', taskId: 'task-1', workspacePath: '/workspace' }
    let refresh!: ReturnType<typeof hook.result.current.refreshRuntimeTask>
    act(() => {
      refresh = hook.result.current.refreshRuntimeTask(address)
      hook.result.current.updateLocalRuntimeTaskTitle(
        { ...address, workspacePath: '/moved' },
        'New title'
      )
      hook.result.current.updateLocalRuntimeTaskPinned({
        deviceId: address.deviceId,
        threadId: address.taskId,
        pinned: false,
      })
      hook.result.current.updateLocalRuntimeTaskSupervisor(address, null)
    })
    await act(async () => {
      pending.resolve({
        ...work.chats[0].tasks[0],
        pinned: true,
        pinnedOrder: 7,
        supervisor: {
          mode: 'auto',
          status: 'active',
          instructions: '',
          intervalSeconds: 30,
          suggestions: [],
        },
      })
      expect(await refresh).toMatchObject({
        title: 'New title',
        supervisor: null,
        pinned: false,
        pinnedOrder: undefined,
        optimistic: false,
      })
    })
  })

  test('refreshes a project session from its scoped snapshot without reading the personal inventory', async () => {
    const readProjectRuntimeTaskSnapshot = vi.fn().mockResolvedValue({
      taskId: 'canonical-owner-task',
      running: false,
      lastTurnId: 'finished-turn',
      snapshotRevision: '5',
    })
    const hook = setup(
      undefined,
      undefined,
      { ...services, readProjectRuntimeTaskSnapshot },
      undefined,
      undefined,
      true
    )
    await waitFor(() => expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('ready'))
    const getTask = vi.fn()
    hook.executorClient.runtime.getRuntimeTask = getTask
    hook.listRuntimeWork.mockClear()
    const address = {
      deviceId: 'local-device',
      taskId: 'task-1',
      projectSession: { projectId: 'project-1', issueId: 'issue-1' },
    }

    expect(await hook.result.current.refreshRuntimeTask(address)).toMatchObject({
      ...work.chats[0].tasks[0],
      running: false,
      runtimeHandle: { lastTurnId: 'finished-turn' },
      snapshotRevision: '5',
    })
    expect(readProjectRuntimeTaskSnapshot).toHaveBeenCalledExactlyOnceWith(address)
    readProjectRuntimeTaskSnapshot.mockRejectedValue(new Error('Project binding revoked'))
    await expect(hook.result.current.refreshRuntimeTask(address)).rejects.toThrow(
      'Project binding revoked'
    )
    expect(getTask).not.toHaveBeenCalled()
    expect(hook.listRuntimeWork).not.toHaveBeenCalled()
  })

  test('refreshes changed work without rediscovering unchanged devices', async () => {
    const hook = setup()
    await waitFor(() => expect(hook.result.current.state.devices).toHaveLength(1))
    await waitFor(() => expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(1))
    hook.listRuntimeWork.mockResolvedValue({ projects: [], chats: [], totalTasks: 0 })

    await act(async () => hook.result.current.refreshWorkLists({ refreshDevices: false }))

    expect(hook.listDevices).toHaveBeenCalledOnce()
    expect(hook.listRuntimeWork).toHaveBeenCalledTimes(2)
    expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(0)
    expect(hook.result.current.state.devices).toEqual(devices)
    await act(async () => hook.result.current.refreshWorkLists())
    expect(hook.listDevices).toHaveBeenCalledTimes(2)
  })

  test('does not invalidate pending bootstrap discovery during a work-only refresh', async () => {
    const pendingDevices = deferred<DeviceInfo[]>()
    const hook = setup(undefined, vi.fn().mockReturnValue(pendingDevices.promise))
    await waitFor(() => expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(1))
    let refresh!: Promise<void>
    act(() => {
      refresh = hook.result.current.refreshWorkLists({ refreshDevices: false })
    })
    await act(async () => {
      pendingDevices.resolve(devices)
      await refresh
    })
    expect(hook.listDevices).toHaveBeenCalledOnce()
    expect(hook.result.current.state.devices).toEqual(devices)
    expect(hook.result.current.state.isBootstrapping).toBe(false)
  })

  test('publishes the first inventory while a newer refresh is still pending', async () => {
    const initial = deferred<RuntimeWorkListResponse>()
    const refreshed = deferred<RuntimeWorkListResponse>()
    const hook = setup(
      vi.fn().mockReturnValueOnce(initial.promise).mockReturnValueOnce(refreshed.promise)
    )
    let refresh!: Promise<void>
    act(() => {
      refresh = hook.result.current.refreshWorkLists({ refreshDevices: false })
    })
    await act(async () => initial.resolve(work))
    expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(1)
    expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('refreshing')

    await act(async () => {
      refreshed.resolve({ projects: [], chats: [], totalTasks: 0 })
      await refresh
    })
    expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(0)
    expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('ready')
  })

  test.each(['remote', 'app'] as const)(
    'preserves %s devices during a local refresh until cloud inventory removes them',
    async deviceType => {
      const pendingDevices = deferred<DeviceInfo[]>()
      const remoteDevice: DeviceInfo = {
        ...devices[0],
        device_id: 'remote-device',
        device_type: deviceType,
        is_default: false,
        execution_target_id: 'remote-device',
        runtime_features: {
          schemaVersion: 4,
          remoteTaskAccess: { version: 1, enabled: true },
        },
      }
      const cloudApi = {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi
          .fn()
          .mockResolvedValueOnce([remoteDevice])
          .mockReturnValue(pendingDevices.promise),
        listRuntimeWork: vi.fn().mockResolvedValue({ projects: [], chats: [], totalTasks: 0 }),
      }
      const hook = setup(undefined, undefined, {
        cloudBackgroundApi: cloudApi,
      } as WorkbenchServices)
      await waitFor(() =>
        expect(hook.result.current.cloudWorkStatus.availability).toBe('available')
      )

      await act(async () => hook.result.current.refreshDevices())
      await waitFor(() => expect(cloudApi.listDevices).toHaveBeenCalledTimes(2))
      expect(hook.result.current.state.devices.map(device => device.device_id)).toContain(
        'remote-device'
      )

      await act(async () => pendingDevices.resolve([]))
      await waitFor(() =>
        expect(hook.result.current.state.devices.map(device => device.device_id)).not.toContain(
          'remote-device'
        )
      )
    }
  )

  test('merges accepted point summaries into a pending cloud refresh without replacing local membership', async () => {
    const pendingCloudWork = deferred<RuntimeWorkListResponse>()
    const empty = { projects: [], chats: [], totalTasks: 0 }
    const cloudApi = {
      listTeams: vi.fn().mockResolvedValue([]),
      listDevices: vi
        .fn()
        .mockResolvedValue([
          { ...devices[0], device_id: 'remote-device', device_type: 'remote', is_default: false },
        ]),
      listRuntimeWork: vi
        .fn()
        .mockResolvedValueOnce(empty)
        .mockReturnValue(pendingCloudWork.promise),
    }
    const task = work.chats[0].tasks[0]
    const sibling = { ...task, taskId: 'sibling', title: 'Sibling' }
    const localWork = {
      ...work,
      chats: [{ ...work.chats[0], tasks: [task, sibling] }],
      totalTasks: 2,
    }
    const hook = setup(
      vi.fn().mockResolvedValue(localWork),
      undefined,
      { cloudBackgroundApi: cloudApi } as WorkbenchServices,
      undefined,
      undefined,
      true
    )
    await waitFor(() => expect(hook.result.current.cloudWorkStatus.availability).toBe('available'))
    await act(async () => hook.result.current.refreshDevices())
    await waitFor(() => expect(cloudApi.listRuntimeWork).toHaveBeenCalledTimes(2))
    act(() => {
      const address = { deviceId: 'local-device', taskId: task.taskId }
      const { lifecycleStore } = hook.result.current
      hook.result.current.updateLocalRuntimeTaskSnapshot(
        address,
        { ...task, running: false, status: 'done', pinned: true },
        lifecycleStore.getTask(address)
      )
      expect(lifecycleStore.getTask(address)?.task).toMatchObject({ pinned: true, status: 'done' })
      hook.result.current.updateLocalRuntimeTaskSnapshot(
        { ...address, taskId: 'unlisted' },
        { ...task, taskId: 'unlisted' },
        null
      )
    })
    await act(async () => pendingCloudWork.resolve(empty))
    await waitFor(() => expect(hook.result.current.cloudWorkStatus.availability).toBe('available'))
    expect(hook.result.current.state.runtimeWork?.chats[0].tasks).toEqual([
      expect.objectContaining({ taskId: task.taskId, status: 'done', pinned: true }),
      expect.objectContaining({ taskId: sibling.taskId, title: sibling.title }),
    ])
  })

  test('retains fresh cloud device status while the task inventory is pending', async () => {
    const remoteDevice: DeviceInfo = {
      ...devices[0],
      device_id: 'remote-device',
      device_type: 'remote',
      execution_target_id: 'remote-device',
      is_default: false,
      runtime_features: {
        schemaVersion: 4,
        remoteTaskAccess: { version: 1, enabled: true },
      },
    }
    const pendingWork = deferred<RuntimeWorkListResponse>()
    const pendingInventory = deferred<DeviceInfo[]>()
    const cloudApi = {
      listTeams: vi.fn().mockResolvedValue([]),
      listDevices: vi.fn().mockResolvedValue([remoteDevice]),
      listRuntimeWork: vi.fn().mockResolvedValue({ projects: [], chats: [], totalTasks: 0 }),
    }
    const hook = setup(undefined, undefined, { cloudBackgroundApi: cloudApi } as WorkbenchServices)
    await waitFor(() => expect(hook.result.current.cloudWorkStatus.availability).toBe('available'))
    cloudApi.listDevices
      .mockResolvedValueOnce([{ ...remoteDevice, status: 'offline' }])
      .mockReturnValue(pendingInventory.promise)
    cloudApi.listRuntimeWork.mockReturnValue(pendingWork.promise)

    await act(async () => hook.result.current.refreshDevices())
    const remoteStatus = () =>
      hook.result.current.state.devices.find(device => device.device_id === 'remote-device')?.status
    await waitFor(() => expect(remoteStatus()).toBe('offline'))

    await act(async () => hook.result.current.refreshDevices())
    expect(remoteStatus()).toBe('offline')

    await act(async () => {
      pendingInventory.resolve([{ ...remoteDevice, status: 'offline' }])
      pendingWork.resolve({ projects: [], chats: [], totalTasks: 0 })
    })
    await waitFor(() => expect(hook.result.current.cloudWorkStatus.availability).toBe('available'))
    expect(remoteStatus()).toBe('offline')
  })

  test('retries only cloud device discovery while task inventory is pending', async () => {
    const cloudDevice: DeviceInfo = {
      ...devices[0],
      device_id: 'cloud-device',
      device_type: 'cloud',
    }
    const pendingLocalWork = deferred<RuntimeWorkListResponse>()
    const pendingCloudWork = deferred<RuntimeWorkListResponse>()
    const pendingDevices = deferred<DeviceInfo[]>()
    const cloudApi = {
      listTeams: vi.fn().mockResolvedValue([]),
      listDevices: vi
        .fn()
        .mockRejectedValueOnce(new Error('Cloud devices unavailable'))
        .mockReturnValueOnce(pendingDevices.promise),
      listRuntimeWork: vi.fn().mockReturnValue(pendingCloudWork.promise),
    }
    const hook = setup(vi.fn().mockReturnValue(pendingLocalWork.promise), undefined, {
      cloudBackgroundApi: cloudApi,
    } as WorkbenchServices)

    await waitFor(() =>
      expect(hook.result.current.cloudWorkStatus.deviceInventory).toBe('unavailable')
    )
    expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('loading')
    let retry!: Promise<void>
    act(() => {
      retry = hook.result.current.refreshDevices({ cloudOnly: true })
    })
    expect(hook.result.current.cloudWorkStatus.deviceInventory).toBe('syncing')
    await act(async () => {
      pendingDevices.resolve([cloudDevice])
      await retry
    })
    expect(hook.result.current.state.devices).toContainEqual(expect.objectContaining(cloudDevice))
    expect(hook.result.current.cloudWorkStatus.deviceInventory).toBe('available')
    expect(hook.listDevices).toHaveBeenCalledOnce()
    expect(cloudApi.listTeams).not.toHaveBeenCalled()
    expect(cloudApi.listRuntimeWork).not.toHaveBeenCalled()

    await act(async () => {
      pendingLocalWork.resolve(work)
      pendingCloudWork.resolve({ projects: [], chats: [], totalTasks: 0 })
    })
    expect(cloudApi.listTeams).toHaveBeenCalledOnce()
    expect(cloudApi.listRuntimeWork).toHaveBeenCalledOnce()
    expect(hook.result.current.state.devices).toContainEqual(expect.objectContaining(cloudDevice))
  })

  test('restores the device failure state when a background read replaces a retry and is cancelled', async () => {
    const pendingRetry = deferred<DeviceInfo[]>()
    const pendingBackground = deferred<DeviceInfo[]>()
    const listCloudDevices = vi
      .fn()
      .mockRejectedValueOnce(new Error('Cloud devices unavailable'))
      .mockReturnValueOnce(pendingRetry.promise)
      .mockReturnValueOnce(pendingBackground.promise)
    const hook = setup(undefined, undefined, {
      cloudBackgroundApi: { listDevices: listCloudDevices },
    } as WorkbenchServices)
    const inventoryStatus = () => hook.result.current.cloudWorkStatus.deviceInventory
    await waitFor(() => expect(inventoryStatus()).toBe('unavailable'))

    let retry!: Promise<void>
    act(() => {
      retry = hook.result.current.refreshDevices({ cloudOnly: true })
    })
    await act(async () => hook.result.current.refreshDevices())
    await waitFor(() => expect(listCloudDevices).toHaveBeenCalledTimes(3))
    expect(inventoryStatus()).toBe('syncing')

    act(() => {
      hook.result.current.markRuntimeProjectRemoved(1, {
        deviceId: 'local-device',
        workspacePath: '/workspace',
      })
    })
    await act(async () => {
      pendingRetry.resolve([])
      pendingBackground.resolve([])
      await retry
    })
    expect(inventoryStatus()).toBe('unavailable')
  })

  test('keeps devices read during bootstrap when a later device refresh fails before tasks finish', async () => {
    const cloudDevice: DeviceInfo = {
      ...devices[0],
      device_id: 'cloud-device',
      device_type: 'cloud',
    }
    const pendingCloudWork = deferred<RuntimeWorkListResponse>()
    const cloudApi = {
      listDevices: vi
        .fn()
        .mockResolvedValueOnce([cloudDevice])
        .mockRejectedValueOnce(new Error('Cloud devices unavailable')),
      listRuntimeWork: vi.fn().mockReturnValue(pendingCloudWork.promise),
    }
    const hook = setup(undefined, undefined, { cloudBackgroundApi: cloudApi } as WorkbenchServices)
    const visibleDevice = () =>
      hook.result.current.state.devices.find(device => device.device_id === 'cloud-device')
    await waitFor(() => expect(visibleDevice()).toMatchObject(cloudDevice))
    await act(async () => hook.result.current.refreshDevices({ cloudOnly: true }))
    expect(hook.result.current.cloudWorkStatus.deviceInventory).toBe('unavailable')

    await act(async () => pendingCloudWork.resolve({ projects: [], chats: [], totalTasks: 0 }))
    expect(visibleDevice()).toMatchObject(cloudDevice)
  })

  test('retries backend device discovery and removes the last device on an authoritative empty response', async () => {
    const cloudDevice: DeviceInfo = {
      ...devices[0],
      device_id: 'cloud-device',
      device_type: 'cloud',
    }
    const listDevices = vi
      .fn()
      .mockRejectedValueOnce(new Error('Devices unavailable'))
      .mockResolvedValueOnce([cloudDevice])
      .mockResolvedValueOnce([])
    const hook = setup(undefined, listDevices)
    await waitFor(() =>
      expect(hook.result.current.cloudWorkStatus.deviceInventory).toBe('unavailable')
    )
    await act(async () => hook.result.current.refreshDevices({ cloudOnly: true }))
    expect(hook.result.current.state.devices).toEqual([expect.objectContaining(cloudDevice)])
    await act(async () => hook.result.current.refreshDevices({ cloudOnly: true }))
    expect(hook.result.current.state.devices).toEqual([])
    expect(hook.result.current.cloudWorkStatus.deviceInventory).toBe('empty')
  })

  test('keeps cloud navigation while refreshing only the changed work inventory', async () => {
    const cloudDevice = {
      ...devices[0],
      device_id: 'remote-device',
      device_type: 'remote' as const,
      app_device_id: null,
      socket_device_id: null,
      runtime_instance_id: null,
    }
    const cloudApi = {
      listTeams: vi.fn().mockResolvedValue([]),
      listDevices: vi.fn().mockResolvedValue([cloudDevice]),
      listRuntimeWork: vi.fn().mockResolvedValue({ projects: [], chats: [], totalTasks: 0 }),
    }
    const hook = setup(undefined, undefined, { cloudBackgroundApi: cloudApi } as WorkbenchServices)
    await waitFor(() => expect(hook.result.current.cloudWorkStatus.availability).toBe('available'))
    const initialDevices = hook.result.current.state.devices
    expect(initialDevices.some(device => device.device_id === 'remote-device')).toBe(true)

    await act(async () => hook.result.current.refreshWorkLists({ refreshDevices: false }))
    await waitFor(() => expect(cloudApi.listRuntimeWork).toHaveBeenCalledTimes(2))

    expect(hook.listDevices).toHaveBeenCalledOnce()
    expect(cloudApi.listDevices).toHaveBeenCalledOnce()
    expect(cloudApi.listTeams).toHaveBeenCalledOnce()
    expect(hook.result.current.state.devices).toEqual(initialDevices)
  })

  test('retains an independent same-path local project after removal and a cloud-only refresh', async () => {
    const localProject = {
      project: {
        id: 2,
        key: 'local-project',
        name: 'Local',
        source: 'local_project' as const,
        stateDeviceId: 'local-device',
      },
      deviceWorkspaces: [
        {
          deviceId: 'local-device',
          workspacePath: '/workspace/shared',
          available: true,
          mapped: true,
          tasks: [],
        },
      ],
      totalTasks: 0,
    }
    const remoteProject = {
      project: {
        id: 1,
        key: 'remote-project',
        name: 'Remote',
        source: 'remote_project' as const,
        stateDeviceId: 'local-device',
        sidebarStateKey: 'remote-sidebar',
      },
      deviceWorkspaces: [
        {
          deviceId: 'remote-device',
          remoteHostId: 'remote-device',
          workspacePath: '/workspace/shared',
          available: true,
          mapped: true,
          tasks: [],
        },
      ],
      totalTasks: 0,
    }
    const localWork = { projects: [localProject, remoteProject], chats: [], totalTasks: 0 }
    const emptyWork = { projects: [], chats: [], totalTasks: 0 }
    const pendingCloudRefresh = deferred<RuntimeWorkListResponse>()
    const cloudApi = {
      listTeams: vi.fn().mockResolvedValue([]),
      listDevices: vi
        .fn()
        .mockResolvedValue([
          { ...devices[0], id: 2, device_id: 'remote-device', device_type: 'remote' },
        ]),
      listRuntimeWork: vi.fn().mockResolvedValue(emptyWork),
    }
    const hook = setup(vi.fn().mockResolvedValue(localWork), undefined, {
      cloudBackgroundApi: cloudApi,
    } as unknown as WorkbenchServices)
    await waitFor(() => expect(hook.result.current.cloudWorkStatus.availability).toBe('available'))
    expect(hook.result.current.state.runtimeWork?.projects).toHaveLength(2)

    act(() => {
      hook.result.current.markRuntimeProjectRemoved(1, {
        deviceId: 'remote-device',
        workspacePath: '/workspace/shared',
      })
    })
    cloudApi.listRuntimeWork.mockReturnValue(pendingCloudRefresh.promise)
    await act(async () => hook.result.current.refreshDevices())
    await waitFor(() => expect(cloudApi.listRuntimeWork).toHaveBeenCalledTimes(2))
    const freshProject = {
      ...remoteProject,
      project: { ...remoteProject.project, id: 3, key: 'fresh-remote', sidebarStateKey: 'fresh' },
      deviceWorkspaces: [
        { ...remoteProject.deviceWorkspaces[0], workspacePath: '/workspace/fresh' },
      ],
    }
    await act(async () => pendingCloudRefresh.resolve({ ...emptyWork, projects: [freshProject] }))
    await waitFor(() =>
      expect(
        hook.result.current.state.runtimeWork?.projects.map(item => item.project.key).sort()
      ).toEqual(['fresh-remote', 'local-project'])
    )

    expect(
      hook.result.current.state.runtimeWork?.projects.find(
        item => item.project.key === 'local-project'
      )
    ).toMatchObject(localProject)
    expect(hook.listRuntimeWork).toHaveBeenCalledTimes(1)
    hook.unmount()
  })

  test('cancels initial cloud checks and removes native chat projections without catalog runtime metadata', async () => {
    const nativeWork = qualifyLocalRuntimeWork(
      {
        ...work,
        projects: [
          {
            project: {
              id: 1,
              key: 'native-project',
              name: 'Native',
              source: 'local_project',
              stateDeviceId: 'local-device',
            },
            deviceWorkspaces: work.chats,
            totalTasks: 1,
          },
        ],
      },
      { deviceId: 'local-device', runtimeInstanceId: 'native-runtime', provenance: 'local-ipc' }
    )
    const pendingCloudWork = deferred<RuntimeWorkListResponse>()
    const cloudApi = {
      listTeams: vi.fn().mockResolvedValue([]),
      listDevices: vi.fn().mockResolvedValue([]),
      listRuntimeWork: vi.fn().mockReturnValue(pendingCloudWork.promise),
    }
    const hook = setup(vi.fn().mockResolvedValue(nativeWork), undefined, {
      cloudBackgroundApi: cloudApi,
    } as unknown as WorkbenchServices)
    await waitFor(() => expect(hook.result.current.state.runtimeWork?.projects).toHaveLength(1))
    await waitFor(() => expect(hook.result.current.cloudWorkStatus.availability).toBe('syncing'))
    act(() => {
      hook.result.current.markRuntimeProjectRemoved(1, {
        deviceId: 'local-device',
        workspacePath: '/workspace',
      })
    })
    expect(hook.result.current.cloudWorkStatus.availability).toBe('idle')
    expect(Object.values(hook.result.current.cloudWorkStatus.checks)).not.toContain('syncing')

    const emptyWork = { projects: [], chats: [], totalTasks: 0 }
    cloudApi.listRuntimeWork.mockResolvedValue(emptyWork)
    await act(async () => {
      pendingCloudWork.resolve(nativeWork)
      await hook.result.current.refreshDevices()
    })
    await waitFor(() => expect(hook.result.current.cloudWorkStatus.availability).toBe('empty'))
    expect(hook.result.current.state.runtimeWork).toMatchObject(emptyWork)
    expect(hook.listRuntimeWork).toHaveBeenCalledTimes(1)
    hook.unmount()
  })

  test.each(['cloud', 'visible'] as const)(
    'keeps the active cloud request and all snapshots when the %s removal projection rejects',
    async projectionStage => {
      const remoteProject = {
        project: {
          id: 7,
          key: 'remote-project',
          name: 'Remote',
          source: 'remote_project' as const,
          stateDeviceId: 'local-device',
          sidebarStateKey: 'remote-sidebar',
        },
        deviceWorkspaces: [
          {
            deviceId: 'remote-device',
            remoteHostId: 'remote-device',
            workspacePath: '/remote',
            available: true,
            mapped: true,
            tasks: [],
          },
        ],
        totalTasks: 0,
      }
      const initialWork = { projects: [remoteProject], chats: [], totalTasks: 0 }
      const pendingCloudWork = deferred<RuntimeWorkListResponse>()
      let cloudSignal: AbortSignal | undefined
      const cloudApi = {
        listTeams: vi.fn().mockResolvedValue([]),
        listDevices: vi
          .fn()
          .mockResolvedValue([
            { ...devices[0], id: 2, device_id: 'remote-device', device_type: 'remote' },
          ]),
        listRuntimeWork: vi.fn().mockResolvedValue(initialWork),
      }
      const hook = setup(
        vi.fn().mockResolvedValue({ ...work, projects: [remoteProject] }),
        undefined,
        {
          cloudBackgroundApi: cloudApi,
        } as unknown as WorkbenchServices
      )
      const cacheScope = workbenchCacheScope('', LOCAL_USER.id)
      await waitFor(() =>
        expect(hook.result.current.cloudWorkStatus.availability).toBe('available')
      )
      cloudApi.listRuntimeWork.mockImplementation(({ signal }: { signal?: AbortSignal }) => {
        cloudSignal = signal
        return pendingCloudWork.promise
      })
      await act(async () => hook.result.current.refreshDevices())
      await waitFor(() => expect(cloudApi.listRuntimeWork).toHaveBeenCalledTimes(2))
      const beforeWork = hook.result.current.state.runtimeWork
      const beforeCache = readCachedRemoteRuntimeWork(cacheScope)
      const beforeStatus = hook.result.current.cloudWorkStatus
      const rejection = new AmbiguousExecutorIdentityError('remote-device', [])
      const removeRuntimeProject = refreshHelpers.removeRuntimeProject
      const projection =
        projectionStage === 'cloud'
          ? vi
              .spyOn(refreshHelpers, 'removeRuntimeProjectFromCloudState')
              .mockImplementationOnce(() => {
                throw rejection
              })
          : vi
              .spyOn(refreshHelpers, 'removeRuntimeProject')
              .mockImplementation((snapshot, ...args) => {
                if (snapshot === beforeWork) throw rejection
                return removeRuntimeProject(snapshot, ...args)
              })
      try {
        expect(() =>
          hook.result.current.markRuntimeProjectRemoved(7, {
            deviceId: 'remote-device',
            workspacePath: '/remote',
          })
        ).toThrow(rejection)
        expect(cloudSignal?.aborted).toBe(false)
        expect(readCachedRemoteRuntimeWork(cacheScope)).toEqual(beforeCache)
        expect(hook.result.current.state.runtimeWork).toBe(beforeWork)
        expect(hook.result.current.getRuntimeWorkSnapshot()).toBe(beforeWork)
        expect(hook.result.current.cloudWorkStatus).toBe(beforeStatus)
      } finally {
        projection.mockRestore()
      }
      const freshProject = {
        ...remoteProject,
        project: {
          ...remoteProject.project,
          id: 8,
          key: 'fresh-project',
          sidebarStateKey: 'fresh-sidebar',
        },
        deviceWorkspaces: [{ ...remoteProject.deviceWorkspaces[0], workspacePath: '/fresh' }],
      }
      await act(async () =>
        pendingCloudWork.resolve({ projects: [freshProject], chats: [], totalTasks: 0 })
      )
      await waitFor(() =>
        expect(
          hook.result.current.state.runtimeWork?.projects.map(item => item.project.key).sort()
        ).toEqual(['fresh-project', 'remote-project'])
      )
      expect(hook.result.current.state.runtimeWork?.chats[0].tasks[0].taskId).toBe('task-1')
      expect(hook.listRuntimeWork).toHaveBeenCalledTimes(1)
      expect(cloudSignal?.aborted).toBe(true)
      hook.unmount()
    }
  )

  test.each([
    [true, false],
    [false, false],
    [true, true],
    [false, true],
  ])(
    'publishes removed listed=%s workspace projections while preserving same-batch optimistic=%s tasks',
    async (listed, optimistic) => {
      const independentWorkspace = {
        ...work.chats[0],
        deviceId: 'independent-device',
        tasks: [{ ...work.chats[0].tasks[0], taskId: 'independent-task' }],
      }
      const independentProject = {
        project: {
          id: 2,
          key: 'independent',
          name: 'Independent',
          source: 'local_project' as const,
          stateDeviceId: 'independent-device',
        },
        deviceWorkspaces: [independentWorkspace],
        totalTasks: 1,
      }
      const nativeProject = {
        project: {
          id: 1,
          key: 'native',
          name: 'Native',
          source: 'local_project' as const,
          stateDeviceId: 'local-device',
        },
        deviceWorkspaces: work.chats,
        totalTasks: 1,
      }
      const directory = {
        ...nativeProject,
        project: {
          ...nativeProject.project,
          id: 3,
          key: 'old-directory',
          source: 'legacy_root' as const,
        },
      }
      const nativeWork = qualifyLocalRuntimeWork(
        {
          projects: [...(listed ? [nativeProject] : []), directory, independentProject],
          chats: work.chats,
          totalTasks: listed ? 4 : 3,
        },
        { deviceId: 'local-device', runtimeInstanceId: 'native-runtime', provenance: 'local-ipc' }
      )
      const hook = setup(
        vi.fn().mockResolvedValue(nativeWork),
        vi.fn().mockResolvedValue([
          { ...devices[0], runtime_instance_id: 'native-runtime' },
          {
            ...devices[0],
            id: 2,
            device_id: 'independent-device',
            runtime_instance_id: 'independent-runtime',
            device_type: 'remote',
          },
        ])
      )
      await waitFor(() => expect(hook.result.current.state.runtimeWork?.chats).toHaveLength(1))
      await waitFor(() => expect(hook.result.current.state.devices).toHaveLength(2))
      const projectId = listed
        ? 1
        : runtimeProjectUiId({
            key: standaloneRuntimeProjectKey('/workspace'),
            stateDeviceId: 'local-device',
            name: '/workspace',
          })
      act(() =>
        hook.result.current.dispatch({
          type: 'project_cleared',
          standaloneDeviceId: 'local-device',
          standaloneWorkspacePath: '/workspace',
        })
      )
      if (!listed)
        act(() =>
          hook.result.current.dispatch({
            type: 'runtime_task_opened',
            project: null,
            address: {
              deviceId: 'local-device',
              workspacePath: '/workspace',
              taskId: 'task-1',
            },
          })
        )
      act(() => {
        if (optimistic)
          hook.result.current.dispatch({
            type: 'runtime_task_optimistic_upserted',
            project: { id: 2, name: 'Independent', tasks: [] },
            workspace: independentWorkspace,
            task: {
              ...independentWorkspace.tasks[0],
              taskId: 'independent-new-task',
              optimistic: true,
            },
          })
        hook.result.current.markRuntimeProjectRemoved(projectId, {
          deviceId: 'local-device',
          workspacePath: '/workspace',
        })
        if (!listed)
          hook.result.current.dispatch({
            type: 'project_cleared',
            standaloneWorkspacePath: null,
            startFreshChat: true,
          })
      })
      expect(hook.result.current.state.runtimeWork?.projects.map(item => item.project.id)).toEqual([
        2,
      ])
      expect(hook.result.current.state.runtimeWork?.chats).toEqual([])
      expect(hook.result.current.state.currentRuntimeTask).toBeNull()
      expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(optimistic ? 2 : 1)
      expect(
        hook.result.current.state.runtimeWork?.projects[0].deviceWorkspaces[0].tasks.map(
          task => task.taskId
        )
      ).toEqual(optimistic ? ['independent-new-task', 'independent-task'] : ['independent-task'])
      expect(hook.result.current.getRuntimeWorkSnapshot()).toMatchObject({
        projects: [{ project: { id: 2 } }],
        chats: [],
        totalTasks: optimistic ? 2 : 1,
      })
      expect(hook.listRuntimeWork).toHaveBeenCalledTimes(1)
      expect(hook.listDevices).toHaveBeenCalledTimes(1)
      hook.unmount()
    }
  )

  test.each(['removed-task', 'new-selection', 'inactive-tab'] as const)(
    'navigates after removal only while the active route still belongs to the removed task: %s',
    async scenario => {
      const removedAddress = {
        deviceId: 'local-device',
        workspacePath: '/workspace',
        taskId: 'task-1',
      }
      const independentAddress = {
        deviceId: 'local-device',
        workspacePath: '/independent',
        taskId: 'independent-task',
      }
      const removedProject = { id: 7, key: 'removed', name: 'Removed', tasks: [] }
      const independentProject = { id: 8, key: 'independent', name: 'Independent', tasks: [] }
      const initialWork = {
        projects: [
          { project: removedProject, deviceWorkspaces: work.chats },
          {
            project: independentProject,
            deviceWorkspaces: [
              {
                ...work.chats[0],
                workspacePath: '/independent',
                tasks: [{ ...work.chats[0].tasks[0], ...independentAddress }],
              },
            ],
          },
        ],
        chats: [],
        totalTasks: 2,
      }
      const hook = setup(
        vi.fn().mockResolvedValue(initialWork),
        undefined,
        undefined,
        undefined,
        () => scenario !== 'inactive-tab'
      )
      const previousLocation = `${window.location.pathname}${window.location.search}`
      try {
        await waitFor(() => expect(hook.result.current.state.runtimeWork?.projects).toHaveLength(2))
        act(() => {
          hook.result.current.dispatch({
            type: 'runtime_task_opened',
            project: removedProject,
            address: removedAddress,
          })
          navigateTo(buildRuntimeTaskRoute(removedAddress))
        })
        act(() => {
          if (scenario === 'new-selection') {
            hook.result.current.dispatch({
              type: 'runtime_task_opened',
              project: independentProject,
              address: independentAddress,
            })
            navigateTo(buildRuntimeTaskRoute(independentAddress))
          }
          hook.result.current.markRuntimeProjectRemoved(7, removedAddress)
        })
        expect(hook.result.current.state.currentProject?.id ?? null).toBe(
          scenario === 'new-selection' ? 8 : null
        )
        expect(hook.result.current.state.currentRuntimeTask).toEqual(
          scenario === 'new-selection' ? independentAddress : null
        )
        const route = parseRuntimeTaskRoute(window.location.pathname, window.location.search)
        expect(route?.taskId ?? null).toBe(
          scenario === 'new-selection'
            ? 'independent-task'
            : scenario === 'inactive-tab'
              ? 'task-1'
              : null
        )
        expect(hook.listRuntimeWork).toHaveBeenCalledTimes(1)
      } finally {
        hook.unmount()
        window.history.replaceState({}, '', previousLocation)
      }
    }
  )

  test('uses one committed snapshot when removal runs before passive runtime-work synchronization', async () => {
    const removedProject = { id: 7, key: 'removed', name: 'Removed', tasks: [] }
    const independentProject = { id: 8, key: 'independent', name: 'Independent', tasks: [] }
    const independentAddress = {
      deviceId: 'local-device',
      workspacePath: '/independent',
      taskId: 'independent-task',
    }
    const initialWork = {
      projects: [{ project: removedProject, deviceWorkspaces: work.chats }],
      chats: [],
      totalTasks: 1,
    }
    const nextWork = {
      ...initialWork,
      projects: [
        ...initialWork.projects,
        {
          project: independentProject,
          deviceWorkspaces: [
            {
              ...work.chats[0],
              workspacePath: '/independent',
              tasks: [{ ...work.chats[0].tasks[0], ...independentAddress }],
            },
          ],
        },
      ],
      totalTasks: 2,
    }
    const listRuntimeWork = vi.fn().mockResolvedValue(initialWork)
    const executorClient = {
      runtime: { listRuntimeWork },
      commands: { listDevices: vi.fn().mockResolvedValue(devices) },
    } as unknown as ExecutorClient
    const previousLocation = `${window.location.pathname}${window.location.search}`
    let removed = false
    const hook = renderHook(() => {
      const [stateSource] = useState(() =>
        createWorkbenchSessionState(
          LOCAL_USER,
          new RuntimeTaskLifecycleStore('project-removal-fixture'),
          false
        )
      )
      const { state } = useSyncExternalStore(stateSource.subscribe, stateSource.getSnapshot)
      const actions = useWorkbenchDataRefresh({
        user: LOCAL_USER,
        executorClient,
        services,
        stateSource,
      })
      const dispatch: typeof stateSource.dispatch = action => {
        stateSource.dispatch(action)
        if (!removed && stateSource.getSnapshot().state.currentProject?.id === 8) {
          removed = true
          actions.markRuntimeProjectRemoved(7, {
            deviceId: 'local-device',
            workspacePath: '/workspace',
          })
        }
      }
      return { state, dispatch, ...actions }
    })
    try {
      await waitFor(() => expect(hook.result.current.state.runtimeWork?.projects).toHaveLength(1))
      act(() => {
        hook.result.current.dispatch({ type: 'runtime_work_refreshed', runtimeWork: nextWork })
        hook.result.current.dispatch({
          type: 'runtime_task_opened',
          project: independentProject,
          address: independentAddress,
        })
        navigateTo(buildRuntimeTaskRoute(independentAddress))
      })
      expect(hook.result.current.state.runtimeWork?.projects.map(item => item.project.id)).toEqual([
        8,
      ])
      expect(hook.result.current.state.currentProject?.id).toBe(8)
      expect(hook.result.current.state.currentRuntimeTask).toEqual(independentAddress)
      expect(parseRuntimeTaskRoute(window.location.pathname, window.location.search)?.taskId).toBe(
        'independent-task'
      )
      expect(
        hook.result.current.getRuntimeWorkSnapshot()?.projects.map(item => item.project.id)
      ).toEqual([8])
      expect(listRuntimeWork).toHaveBeenCalledTimes(1)
    } finally {
      hook.unmount()
      window.history.replaceState({}, '', previousLocation)
    }
  })

  test('completes initial cloud inventory after a work event supersedes bootstrap work', async () => {
    const pendingDevices = deferred<DeviceInfo[]>()
    const remoteDevice = {
      ...devices[0],
      device_id: 'remote-device',
      device_type: 'remote' as const,
    }
    const cloudApi = {
      listTeams: vi.fn().mockResolvedValue([]),
      listDevices: vi.fn().mockResolvedValue([remoteDevice]),
      listRuntimeWork: vi.fn().mockResolvedValue({ projects: [], chats: [], totalTasks: 0 }),
    }
    const hook = setup(undefined, vi.fn().mockReturnValue(pendingDevices.promise), {
      cloudBackgroundApi: cloudApi,
    } as WorkbenchServices)
    await waitFor(() => expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(1))
    await act(async () => hook.result.current.refreshWorkLists({ refreshDevices: false }))
    await act(async () => pendingDevices.resolve(devices))

    await waitFor(() => expect(cloudApi.listDevices).toHaveBeenCalledOnce())
    await waitFor(() => expect(hook.result.current.cloudWorkStatus.availability).toBe('available'))
    expect(cloudApi.listTeams).toHaveBeenCalledOnce()
    expect(hook.listDevices).toHaveBeenCalledOnce()
    expect(
      hook.result.current.state.devices.some(device => device.device_id === 'remote-device')
    ).toBe(true)
  })

  test('preserves pending cloud inventory and follows it with the latest work-only refresh', async () => {
    const pendingDevices = deferred<DeviceInfo[]>()
    const pendingTeams = deferred<never[]>()
    const pendingWork = deferred<RuntimeWorkListResponse>()
    const remoteDevice = {
      ...devices[0],
      device_id: 'remote-device',
      device_type: 'remote' as const,
    }
    const cloudApi = {
      listTeams: vi.fn().mockReturnValue(pendingTeams.promise),
      listDevices: vi.fn().mockReturnValue(pendingDevices.promise),
      listRuntimeWork: vi
        .fn()
        .mockReturnValueOnce(pendingWork.promise)
        .mockResolvedValue({ projects: [], chats: [], totalTasks: 0 }),
    }
    const hook = setup(undefined, undefined, { cloudBackgroundApi: cloudApi } as WorkbenchServices)
    await waitFor(() => expect(cloudApi.listDevices).toHaveBeenCalledOnce())
    const signal = cloudApi.listDevices.mock.calls[0]?.[0]?.signal as AbortSignal

    await act(async () => hook.result.current.refreshWorkLists({ refreshDevices: false }))
    await act(async () => hook.result.current.refreshWorkLists({ refreshDevices: false }))
    const inventoryAborted = signal.aborted
    const workCallsBeforeInventory = cloudApi.listRuntimeWork.mock.calls.length
    await act(async () => {
      pendingDevices.resolve([remoteDevice])
      pendingTeams.resolve([])
      pendingWork.resolve({ projects: [], chats: [], totalTasks: 0 })
    })

    expect(inventoryAborted).toBe(false)
    expect(workCallsBeforeInventory).toBe(1)
    await waitFor(() => expect(cloudApi.listRuntimeWork).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(hook.result.current.cloudWorkStatus.availability).toBe('available'))
    expect(cloudApi.listDevices).toHaveBeenCalledOnce()
    expect(cloudApi.listTeams).toHaveBeenCalledOnce()
    expect(
      hook.result.current.state.devices.some(device => device.device_id === 'remote-device')
    ).toBe(true)
  })

  test('publishes initial tasks without waiting for device discovery', async () => {
    const pendingDevices = deferred<DeviceInfo[]>()
    const hook = setup(undefined, vi.fn().mockReturnValue(pendingDevices.promise))
    await waitFor(() => expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(1))
    expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('ready')
    expect(hook.result.current.state.devices).toEqual([])
    await act(async () => pendingDevices.resolve(devices))
    expect(hook.result.current.state.devices[0]?.device_id).toBe('local-device')
  })

  test('keeps the active draft device when bootstrap and cloud inventories arrive', async () => {
    const pendingDevices = deferred<DeviceInfo[]>()
    const pendingCloudWork = deferred<RuntimeWorkListResponse>()
    const cloudBackgroundApi = {
      listRuntimeWork: vi.fn().mockReturnValue(pendingCloudWork.promise),
    }
    const hook = setup(undefined, vi.fn().mockReturnValue(pendingDevices.promise), {
      cloudBackgroundApi,
    } as WorkbenchServices)
    const firstDevice = { ...devices[0], executor_version: '2.0.21' }
    const secondDevice = { ...firstDevice, id: 2, device_id: 'second-device', is_default: false }
    const selectDraftDevice = (standaloneDeviceId: string) =>
      act(() =>
        hook.result.current.dispatch({
          type: 'project_cleared',
          standaloneDeviceId,
          startFreshChat: true,
        })
      )
    const draftDevice = () => hook.result.current.state.standaloneDeviceId

    selectDraftDevice(secondDevice.device_id)
    await act(async () => pendingDevices.resolve([firstDevice, secondDevice]))
    expect(draftDevice()).toBe(secondDevice.device_id)
    await waitFor(() => expect(cloudBackgroundApi.listRuntimeWork).toHaveBeenCalledOnce())

    selectDraftDevice('local-device')
    await act(async () => pendingCloudWork.resolve({ projects: [], chats: [], totalTasks: 0 }))
    expect(hook.result.current.cloudWorkStatus.availability).toBe('available')
    expect(draftDevice()).toBe('local-device')
  })

  test('publishes devices while initial task loading is pending', async () => {
    const pendingWork = deferred<RuntimeWorkListResponse>()
    const hook = setup(vi.fn().mockReturnValue(pendingWork.promise))
    await waitFor(() => expect(hook.result.current.state.devices).toHaveLength(1))
    expect(hook.result.current.state.runtimeWork).toBeNull()
    expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('loading')
    await act(async () => pendingWork.resolve({ projects: [], chats: [], totalTasks: 0 }))
    expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('ready')
    expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(0)
  })

  test('finishes shell bootstrap with the latest device response and ignores late discovery', async () => {
    const initialDevices = deferred<DeviceInfo[]>()
    const latestDevices = devices.map(device => ({ ...device, name: 'Refreshed device' }))
    const listDevices = vi
      .fn()
      .mockReturnValueOnce(initialDevices.promise)
      .mockResolvedValueOnce(latestDevices)
    const hook = setup(undefined, listDevices)
    await waitFor(() => expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(1))
    await act(async () => hook.result.current.refreshWorkLists())
    expect(hook.result.current.state.isBootstrapping).toBe(false)
    expect(hook.result.current.state.user?.id).toBe(LOCAL_USER.id)
    await act(async () => initialDevices.resolve(devices))
    expect(hook.result.current.state.devices[0]?.name).toBe('Refreshed device')
  })

  test('exposes an initial failure and recovers through an explicit refresh', async () => {
    const listWork = vi
      .fn()
      .mockRejectedValueOnce(new Error('History busy'))
      .mockResolvedValue(work)
    const hook = setup(listWork)
    await waitFor(() => expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('error'))
    expect(hook.result.current.state.runtimeWork).toBeNull()
    expect(hook.result.current.state.runtimeWorkLoad.error).toBe('History busy')
    await act(async () => hook.result.current.refreshWorkLists())
    expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(1)
    expect(hook.result.current.state.runtimeWorkLoad).toEqual({ phase: 'ready', error: null })
  })

  test('keeps the last task snapshot visible during refresh and failure', async () => {
    const pendingWork = deferred<RuntimeWorkListResponse>()
    const listWork = vi.fn().mockResolvedValueOnce(work).mockReturnValueOnce(pendingWork.promise)
    const hook = setup(listWork)
    await waitFor(() => expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(1))
    let refresh!: Promise<void>
    act(() => {
      refresh = hook.result.current.refreshWorkLists()
    })
    expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('refreshing')
    expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(1)
    await act(async () => {
      pendingWork.reject(new Error('Request timed out'))
      await refresh
    })
    expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(1)
    expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('error')
  })

  test('publishes refreshed task data before an unrelated device refresh settles', async () => {
    const pendingDevices = deferred<DeviceInfo[]>()
    const listDevices = vi
      .fn()
      .mockResolvedValueOnce(devices)
      .mockReturnValueOnce(pendingDevices.promise)
    const listWork = vi
      .fn()
      .mockResolvedValueOnce(work)
      .mockResolvedValueOnce({ projects: [], chats: [], totalTasks: 0 })
    const hook = setup(listWork, listDevices)
    await waitFor(() => expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(1))
    let refresh!: Promise<void>
    act(() => {
      refresh = hook.result.current.refreshWorkLists()
    })
    await waitFor(() => expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(0))
    expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('ready')
    await act(async () => {
      pendingDevices.resolve(devices)
      await refresh
    })
  })

  test('ignores an older task response after a newer refresh succeeds', async () => {
    const oldWork = deferred<RuntimeWorkListResponse>()
    const listWork = vi
      .fn()
      .mockReturnValueOnce(oldWork.promise)
      .mockResolvedValueOnce({ projects: [], chats: [], totalTasks: 0 })
    const hook = setup(listWork)
    await act(async () => hook.result.current.refreshWorkLists())
    await act(async () => oldWork.resolve(work))
    expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(0)
    expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('ready')
  })

  test('does not reload shared navigation for a same-account profile or preference update', async () => {
    const hook = setup()
    await waitFor(() => expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('ready'))
    hook.rerender({
      user: { ...LOCAL_USER, user_name: 'Updated profile' },
      client: hook.executorClient,
    })
    expect(hook.listRuntimeWork).toHaveBeenCalledOnce()
    expect(hook.listDevices).toHaveBeenCalledOnce()
    expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(1)
  })

  test('clears the previous runtime snapshot and rejects late responses after a scope change', async () => {
    const oldRefresh = deferred<RuntimeWorkListResponse>()
    const hook = setup(vi.fn().mockResolvedValueOnce(work).mockReturnValueOnce(oldRefresh.promise))
    await waitFor(() => expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(1))
    let refresh!: Promise<void>
    act(() => {
      refresh = hook.result.current.refreshWorkLists()
    })
    const nextWork = deferred<RuntimeWorkListResponse>()
    const nextClient = {
      runtime: { listRuntimeWork: vi.fn().mockReturnValue(nextWork.promise) },
      commands: { listDevices: vi.fn().mockResolvedValue(devices) },
    } as unknown as ExecutorClient
    hook.rerender({ user: { ...LOCAL_USER, id: LOCAL_USER.id + 1 }, client: nextClient })
    expect(hook.result.current.state.runtimeWork).toBeNull()
    await act(async () => {
      oldRefresh.resolve(work)
      await refresh
    })
    expect(hook.result.current.state.runtimeWork).toBeNull()
    await act(async () => nextWork.resolve({ projects: [], chats: [], totalTasks: 0 }))
    expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(0)
  })

  test('preserves same-owner navigation across transport replacement and rejects its old responses', async () => {
    const oldWork = deferred<RuntimeWorkListResponse>()
    const hook = setup(vi.fn().mockResolvedValueOnce(work).mockReturnValueOnce(oldWork.promise))
    await waitFor(() => expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('ready'))
    const address = { deviceId: 'local-device', taskId: 'task-1', workspacePath: '/workspace' }
    act(() => hook.result.current.dispatch({ type: 'runtime_task_opened', address, project: null }))
    let oldRefresh!: Promise<void>
    act(() => {
      oldRefresh = hook.result.current.refreshWorkLists()
    })
    const nextWork = deferred<RuntimeWorkListResponse>()
    const nextDevices = deferred<DeviceInfo[]>()
    const nextClient = {
      runtime: { listRuntimeWork: vi.fn().mockReturnValue(nextWork.promise) },
      commands: { listDevices: vi.fn().mockReturnValue(nextDevices.promise) },
    } as unknown as ExecutorClient
    hook.rerender({ user: LOCAL_USER, client: nextClient })
    expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(1)
    expect(hook.result.current.state.currentRuntimeTask).toEqual(address)
    expect(hook.result.current.state.isBootstrapping).toBe(false)
    expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('refreshing')
    await act(async () => {
      oldWork.resolve({ projects: [], chats: [], totalTasks: 0 })
      await oldRefresh
    })
    expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(1)
    await act(async () => {
      nextDevices.resolve(devices)
      nextWork.resolve(work)
    })
    expect(hook.result.current.state.currentRuntimeTask).toEqual(address)
    expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('ready')
  })

  test('clears a previous backend snapshot even when the user ID and client are unchanged', async () => {
    const nextWork = deferred<RuntimeWorkListResponse>()
    const hook = setup(vi.fn().mockResolvedValueOnce(work).mockReturnValueOnce(nextWork.promise))
    await waitFor(() => expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('ready'))
    hook.rerender({ user: LOCAL_USER, client: hook.executorClient, ownershipKey: 'backend-b' })
    expect(hook.result.current.state.runtimeWork).toBeNull()
    expect(hook.result.current.state.currentRuntimeTask).toBeNull()
    await act(async () => nextWork.resolve({ projects: [], chats: [], totalTasks: 0 }))
    expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('ready')
  })

  test('isolates cached and live cloud snapshots across backends with the same user ID', async () => {
    const ownerA = JSON.stringify(['https://backend-a.example/api', LOCAL_USER.id])
    const ownerB = JSON.stringify(['https://backend-b.example/api', LOCAL_USER.id])
    const remoteDevice = (id: string): DeviceInfo => ({
      ...devices[0],
      device_id: id,
      device_type: 'remote',
      bind_shell: 'claudecode',
      is_default: false,
    })
    const remoteWork = (id: string): RuntimeWorkListResponse => ({
      projects: [],
      chats: [
        { ...work.chats[0], deviceId: id, tasks: [{ ...work.chats[0].tasks[0], taskId: id }] },
      ],
      totalTasks: 1,
    })
    const workA = remoteWork('remote-a')
    const workB = remoteWork('remote-b')
    writeCachedRemoteRuntimeWork(workbenchCacheScope(ownerA, LOCAL_USER.id), workA, [
      remoteDevice('remote-a'),
    ])
    const pendingLocalB = deferred<RuntimeWorkListResponse>()
    const pendingCloudB = deferred<RuntimeWorkListResponse>()
    const cloudApi = {
      listTeams: vi.fn().mockResolvedValue([]),
      listDevices: vi
        .fn()
        .mockResolvedValueOnce([remoteDevice('remote-a')])
        .mockResolvedValueOnce([remoteDevice('remote-b')])
        .mockResolvedValueOnce([remoteDevice('remote-b')])
        .mockRejectedValue(new Error('Cloud unavailable')),
      listRuntimeWork: vi
        .fn()
        .mockResolvedValueOnce(workA)
        .mockReturnValueOnce(pendingCloudB.promise)
        .mockResolvedValueOnce(workB)
        .mockRejectedValue(new Error('Cloud unavailable')),
    }
    const hook = setup(
      vi
        .fn()
        .mockResolvedValueOnce(work)
        .mockReturnValueOnce(pendingLocalB.promise)
        .mockResolvedValue(work),
      undefined,
      { cloudBackgroundApi: cloudApi } as WorkbenchServices,
      ownerA
    )
    const taskIds = () =>
      hook.result.current.state.runtimeWork?.chats.flatMap(row =>
        row.tasks.map(task => task.taskId)
      )
    await waitFor(() => expect(taskIds()).toContain('remote-a'))
    await waitFor(() => expect(hook.result.current.cloudWorkStatus.availability).toBe('available'))

    hook.rerender({ user: LOCAL_USER, client: hook.executorClient, ownershipKey: ownerB })
    expect(hook.result.current.state.runtimeWork).toBeNull()
    await act(async () => pendingLocalB.resolve(work))
    await waitFor(() => expect(cloudApi.listRuntimeWork).toHaveBeenCalledTimes(2))
    expect(taskIds()).toEqual(['task-1'])
    expect(hook.result.current.state.devices.some(device => device.device_id === 'remote-a')).toBe(
      false
    )
    await act(async () => pendingCloudB.reject(new Error('Backend B unavailable')))
    expect(taskIds()).not.toContain('remote-a')
    expect(
      readCachedRemoteRuntimeWork(workbenchCacheScope(ownerA, LOCAL_USER.id)).chats[0].tasks[0]
        .taskId
    ).toBe('remote-a')
    expect(readCachedRemoteRuntimeWork(workbenchCacheScope(ownerB, LOCAL_USER.id)).totalTasks).toBe(
      0
    )

    await act(async () => hook.result.current.refreshWorkLists())
    await waitFor(() => expect(taskIds()).toContain('remote-b'))
    const previousOwnerArchive = hook.result.current.markRuntimeTasksArchived
    hook.rerender({ user: LOCAL_USER, client: hook.executorClient, ownershipKey: ownerA })
    await waitFor(() => expect(taskIds()).toContain('remote-a'))
    expect(taskIds()).not.toContain('remote-b')
    act(() => previousOwnerArchive([{ deviceId: 'remote-b', taskId: 'remote-b' }]))
    expect(
      readCachedRemoteRuntimeWork(workbenchCacheScope(ownerA, LOCAL_USER.id)).chats[0].tasks[0]
        .taskId
    ).toBe('remote-a')
    expect(
      readCachedRemoteRuntimeWork(workbenchCacheScope(ownerB, LOCAL_USER.id)).chats[0].tasks[0]
        .taskId
    ).toBe('remote-b')
  })

  test('old cloud completion cannot abandon the new owner sync with the same revision', async () => {
    const previousCloud = deferred<RuntimeWorkListResponse>()
    const currentCloud = deferred<RuntimeWorkListResponse>()
    const cloudApi = {
      listRuntimeWork: vi
        .fn()
        .mockReturnValueOnce(previousCloud.promise)
        .mockReturnValueOnce(currentCloud.promise),
    }
    const hook = setup(
      undefined,
      undefined,
      { cloudBackgroundApi: cloudApi } as WorkbenchServices,
      'backend-a'
    )
    await waitFor(() => expect(cloudApi.listRuntimeWork).toHaveBeenCalledTimes(1))
    hook.rerender({ user: LOCAL_USER, client: hook.executorClient, ownershipKey: 'backend-b' })
    await waitFor(() => expect(cloudApi.listRuntimeWork).toHaveBeenCalledTimes(2))
    expect(hook.result.current.cloudWorkStatus.availability).toBe('syncing')
    await act(async () => previousCloud.resolve({ projects: [], chats: [], totalTasks: 0 }))
    expect(hook.result.current.cloudWorkStatus.availability).toBe('syncing')
    await act(async () => currentCloud.resolve({ projects: [], chats: [], totalTasks: 0 }))
    expect(hook.result.current.cloudWorkStatus.availability).not.toBe('syncing')
  })

  test('keeps account caches separate when the backend ownership key stays unchanged', async () => {
    const ownershipKey = 'https://backend.example/api'
    const oldUser = LOCAL_USER
    const newUser = { ...LOCAL_USER, id: LOCAL_USER.id + 1 }
    const remote = {
      ...work,
      chats: [{ ...work.chats[0], deviceId: 'old-owner-remote' }],
    }
    writeCachedRemoteRuntimeWork(workbenchCacheScope(ownershipKey, oldUser.id), remote)
    const cloudApi = { listRuntimeWork: vi.fn().mockRejectedValue(new Error('Unavailable')) }
    const hook = setup(
      undefined,
      undefined,
      { cloudBackgroundApi: cloudApi } as WorkbenchServices,
      ownershipKey
    )
    await waitFor(() => expect(hook.result.current.state.runtimeWork?.totalTasks).toBe(2))

    hook.rerender({ user: newUser, client: hook.executorClient, ownershipKey })
    expect(hook.result.current.state.runtimeWork).toBeNull()
    await waitFor(() => expect(hook.result.current.state.runtimeWorkLoad.phase).toBe('ready'))
    expect(hook.result.current.state.runtimeWork?.chats.map(row => row.deviceId)).toEqual([
      'local-device',
    ])
    expect(
      readCachedRemoteRuntimeWork(workbenchCacheScope(ownershipKey, newUser.id)).totalTasks
    ).toBe(0)
    expect(
      readCachedRemoteRuntimeWork(workbenchCacheScope(ownershipKey, oldUser.id)).totalTasks
    ).toBe(1)
  })

  test('ignores stale device refreshes before they can overwrite the current owner cache', async () => {
    const oldDevices = deferred<DeviceInfo[]>()
    const hook = setup(
      undefined,
      vi.fn().mockResolvedValueOnce(devices).mockReturnValueOnce(oldDevices.promise)
    )
    await waitFor(() => expect(hook.result.current.state.devices).toHaveLength(1))
    let previousRefresh!: Promise<void>
    act(() => {
      previousRefresh = hook.result.current.refreshDevices()
    })
    const currentDevices = [{ ...devices[0], name: 'Current transport' }]
    const nextClient = {
      runtime: { listRuntimeWork: vi.fn().mockResolvedValue(work) },
      commands: { listDevices: vi.fn().mockResolvedValue(currentDevices) },
    } as unknown as ExecutorClient
    hook.rerender({ user: LOCAL_USER, client: nextClient })
    await waitFor(() => expect(hook.result.current.state.devices[0].name).toBe('Current transport'))
    await act(async () => {
      oldDevices.resolve([{ ...devices[0], name: 'Obsolete transport' }])
      await previousRefresh
    })
    expect(hook.result.current.state.devices[0].name).toBe('Current transport')
    expect(readCachedDeviceList(workbenchCacheScope('', LOCAL_USER.id))[0].name).toBe(
      'Current transport'
    )
  })

  test('drops merged remote aliases when cloud device is deleted, disables pruning immediately on device failure, and skips redundant work refreshes when unchanged', async () => {
    const scope = workbenchCacheScope('', LOCAL_USER.id)
    const localDevice: DeviceInfo = {
      id: 1,
      device_id: 'local-device',
      name: 'Local Executor',
      status: 'online',
      is_default: true,
      device_type: 'local',
      runtime_instance_id: 'shared-runtime',
    }
    const mergedCloudDevice: DeviceInfo = {
      id: 2,
      device_id: 'cloud-alias',
      app_device_id: 'app-alias',
      socket_device_id: 'socket-alias',
      name: 'Cloud Alias',
      status: 'online',
      is_default: false,
      device_type: 'cloud',
      runtime_instance_id: 'shared-runtime',
    }
    const localWorkWithMergedRemote: RuntimeWorkListResponse = {
      projects: [
        {
          project: {
            key: '/repo/merged',
            name: 'Merged Remote',
            kind: 'remote',
            source: 'remote_project',
          },
          deviceWorkspaces: [
            {
              deviceId: 'cloud-alias',
              remoteHostId: 'cloud-alias',
              remoteAccountScope: scope,
              deviceName: 'Cloud Alias',
              deviceStatus: 'offline',
              workspacePath: '/repo/merged',
              workspaceSource: 'remote',
              available: false,
              mapped: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      chats: [],
      totalTasks: 0,
    }
    let currentCloudDevices: DeviceInfo[] = [mergedCloudDevice]
    let pendingTeams: ReturnType<typeof deferred<never[]>> | null = null
    let pendingWork: ReturnType<typeof deferred<RuntimeWorkListResponse>> | null = null
    let failNextCloudDevices = false
    const cloudBackgroundApi = {
      listTeams: vi
        .fn()
        .mockImplementation(() => (pendingTeams ? pendingTeams.promise : Promise.resolve([]))),
      listDevices: vi.fn().mockImplementation(async () => {
        if (failNextCloudDevices) throw new Error('cloud devices down')
        return currentCloudDevices
      }),
      listRuntimeWork: vi
        .fn()
        .mockImplementation(() =>
          pendingWork
            ? pendingWork.promise
            : Promise.resolve({ projects: [], chats: [], totalTasks: 0 })
        ),
    }
    const hook = setup(
      vi.fn().mockResolvedValue(localWorkWithMergedRemote),
      vi.fn().mockResolvedValue([localDevice]),
      { cloudBackgroundApi } as WorkbenchServices
    )
    await waitFor(() =>
      expect(
        hook.result.current.state.devices[0]?.runtime_routes?.map(route => route.kind)
      ).toEqual(['local-ipc', 'cloud-relay'])
    )
    expect(hook.result.current.state.runtimeWork?.projects.map(item => item.project.name)).toEqual([
      'Merged Remote',
    ])

    // Unchanged cloud device refresh must not dispatch a new runtimeWork reference.
    const runtimeWorkBeforeNoOp = hook.result.current.state.runtimeWork
    await act(async () => {
      await hook.result.current.refreshDevices({ cloudOnly: true })
    })
    expect(hook.result.current.state.runtimeWork).toBe(runtimeWorkBeforeNoOp)

    // Deleting the merged cloud device drops its stale remote aliases from the local record
    // and marks the remote project for pruning.
    currentCloudDevices = []
    await act(async () => {
      await hook.result.current.refreshDevices({ cloudOnly: true })
    })
    expect(hook.result.current.state.devices[0]?.runtime_routes?.map(route => route.kind)).toEqual([
      'local-ipc',
    ])
    expect(hook.result.current.state.runtimeWork?.projects).toEqual([])
    expect(hook.result.current.getRemoteHostRetention()).toEqual({
      accountScope: scope,
      retainedHostIds: [],
      removedHostIds: ['cloud-alias'],
    })

    // When a full refresh encounters a device discovery failure, pruning is disabled immediately
    // even while teams and runtimeWork requests are still pending.
    pendingTeams = deferred()
    pendingWork = deferred()
    failNextCloudDevices = true
    let refreshPromise!: Promise<void>
    act(() => {
      refreshPromise = hook.result.current.refreshWorkLists()
    })
    await waitFor(() =>
      expect(hook.result.current.cloudWorkStatus.deviceInventory).toBe('unavailable')
    )
    expect(hook.result.current.getRemoteHostRetention()).toBeUndefined()
    await act(async () => {
      pendingTeams!.resolve([])
      pendingWork!.resolve({ projects: [], chats: [], totalTasks: 0 })
      await refreshPromise
    })
  })

  test('prunes deleted hosts despite stale cloud cache, honors authoritative deletedDeviceIds for unscoped legacy mirrors, and preserves unscoped mirrors across cache-less account switches', async () => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    const scope = workbenchCacheScope('', LOCAL_USER.id)
    // Seed stale cached remote runtime work for cloud-cached-deleted BEFORE bootstrap:
    // stale cache must not prevent initial deletion confirmation.
    writeCachedRemoteRuntimeWork(scope, {
      projects: [
        {
          project: {
            key: '/repo/cached-deleted',
            name: 'Stale Cached Deleted Project',
            kind: 'remote',
            source: 'remote_project',
          },
          deviceWorkspaces: [
            {
              deviceId: 'cloud-cached-deleted',
              remoteHostId: 'cloud-cached-deleted',
              remoteAccountScope: scope,
              deviceName: 'Cached Deleted Cloud',
              deviceStatus: 'offline',
              workspacePath: '/repo/cached-deleted',
              workspaceSource: 'remote',
              available: false,
              mapped: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      chats: [],
      totalTasks: 0,
    })
    const localDevice: DeviceInfo = {
      id: 1,
      device_id: 'local-device',
      name: 'Local Executor',
      status: 'online',
      is_default: true,
      device_type: 'local',
    }
    const existingCloudDevice: DeviceInfo = {
      id: 2,
      device_id: 'cloud-existing',
      name: 'Existing Cloud',
      status: 'online',
      is_default: false,
      device_type: 'cloud',
    }
    let localWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: {
            key: '/repo/existing',
            name: 'Existing Remote',
            kind: 'remote',
            source: 'remote_project',
          },
          deviceWorkspaces: [
            {
              deviceId: 'cloud-existing',
              remoteHostId: 'cloud-existing',
              remoteAccountScope: scope,
              deviceName: 'Existing Cloud',
              deviceStatus: 'online',
              workspacePath: '/repo/existing',
              workspaceSource: 'remote',
              available: true,
              mapped: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
        {
          project: {
            key: '/repo/cached-deleted',
            name: 'Stale Cached Deleted Project',
            kind: 'remote',
            source: 'remote_project',
          },
          deviceWorkspaces: [
            {
              deviceId: 'cloud-cached-deleted',
              remoteHostId: 'cloud-cached-deleted',
              remoteAccountScope: scope,
              deviceName: 'Cached Deleted Cloud',
              deviceStatus: 'offline',
              workspacePath: '/repo/cached-deleted',
              workspaceSource: 'remote',
              available: false,
              mapped: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
        {
          project: {
            key: '/repo/legacy',
            name: 'Legacy Unscoped Remote',
            kind: 'remote',
            source: 'remote_project',
          },
          deviceWorkspaces: [
            {
              deviceId: 'legacy-deleted-host',
              remoteHostId: 'legacy-deleted-host',
              deviceName: 'Legacy Deleted',
              deviceStatus: 'offline',
              workspacePath: '/repo/legacy',
              workspaceSource: 'remote',
              available: false,
              mapped: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      chats: [],
      totalTasks: 0,
    }
    let pendingDevices: ReturnType<typeof deferred<DeviceInfo[]>> | null = null
    const cloudBackgroundApi = {
      listTeams: vi.fn().mockResolvedValue([]),
      listDevices: vi
        .fn()
        .mockImplementation(() =>
          pendingDevices
            ? pendingDevices.promise
            : Promise.resolve(
                attachDeletedDeviceIds([existingCloudDevice], ['legacy-deleted-host'])
              )
        ),
      listRuntimeWork: vi.fn().mockResolvedValue({ projects: [], chats: [], totalTasks: 0 }),
    }
    const hook = setup(
      vi.fn().mockImplementation(async () => localWork),
      vi.fn().mockResolvedValue([localDevice]),
      { cloudBackgroundApi } as WorkbenchServices
    )
    // Authoritative deletedDeviceIds prunes owned legacy unscoped mirror AND stale cloud cache
    // does not block initial deletion confirmation of cloud-cached-deleted.
    await waitFor(() =>
      expect(hook.result.current.getRemoteHostRetention()).toEqual({
        accountScope: scope,
        retainedHostIds: ['cloud-existing'],
        removedHostIds: ['cloud-cached-deleted', 'legacy-deleted-host'],
      })
    )
    expect(
      readCachedRemoteRuntimeWork(scope).projects.map(project => project.project.key)
    ).not.toContain('/repo/cached-deleted')

    // Remove pruned projects from local work and simulate a stale device fetch racing with a newly registered device.
    localWork = {
      ...localWork,
      projects: localWork.projects.filter(
        item => item.project.key !== '/repo/legacy' && item.project.key !== '/repo/cached-deleted'
      ),
    }
    await act(async () => {
      await hook.result.current.refreshWorkLists({ refreshDevices: false, syncCloud: false })
    })
    expect(hook.result.current.getRemoteHostRetention()).toBeUndefined()

    pendingDevices = deferred<DeviceInfo[]>()
    let staleDeviceRefresh!: Promise<void>
    act(() => {
      staleDeviceRefresh = hook.result.current.refreshDevices({ cloudOnly: true })
    })
    // While the stale device snapshot (without cloud-new) is in flight, cloud-new registers locally.
    localWork = {
      ...localWork,
      projects: [
        ...localWork.projects,
        {
          project: {
            key: '/repo/new-device',
            name: 'New Device Project',
            kind: 'remote',
            source: 'remote_project',
          },
          deviceWorkspaces: [
            {
              deviceId: 'cloud-new',
              remoteHostId: 'cloud-new',
              remoteAccountScope: scope,
              deviceName: 'New Cloud',
              deviceStatus: 'online',
              workspacePath: '/repo/new-device',
              workspaceSource: 'remote',
              available: true,
              mapped: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
    }
    await act(async () => {
      await hook.result.current.refreshWorkLists({ refreshDevices: false, syncCloud: false })
    })
    await act(async () => {
      pendingDevices!.resolve([existingCloudDevice])
      pendingDevices = null
      await staleDeviceRefresh
    })
    // Stale snapshot predated cloud-new, so cloud-new must NOT be marked confirmed deleted.
    expect(hook.result.current.getRemoteHostRetention()).toBeUndefined()
    hook.unmount()

    // Cache-less cross-account switch: clear ALL localStorage and sessionStorage, then log into
    // another account whose authoritative deletedDeviceIds does not include other-legacy-host.
    // The unscoped legacy mirror belonging to the previous account must NOT be marked for pruning.
    window.localStorage.clear()
    window.sessionStorage.clear()
    const multiAccountWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: {
            key: '/repo/unscoped-other',
            name: 'Unscoped Legacy Other',
            kind: 'remote',
            source: 'remote_project',
          },
          deviceWorkspaces: [
            {
              deviceId: 'other-legacy-host',
              remoteHostId: 'other-legacy-host',
              deviceName: 'Other Legacy',
              deviceStatus: 'offline',
              workspacePath: '/repo/unscoped-other',
              workspaceSource: 'remote',
              available: false,
              mapped: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      chats: [],
      totalTasks: 0,
    }
    const multiHook = setup(
      vi.fn().mockResolvedValue(multiAccountWork),
      vi.fn().mockResolvedValue([localDevice]),
      {
        cloudBackgroundApi: {
          listTeams: vi.fn().mockResolvedValue([]),
          listDevices: vi
            .fn()
            .mockImplementation(async () => attachDeletedDeviceIds([], ['unrelated-deleted-host'])),
          listRuntimeWork: vi.fn().mockResolvedValue({ projects: [], chats: [], totalTasks: 0 }),
        },
      } as WorkbenchServices
    )
    await waitFor(() =>
      expect(multiHook.result.current.cloudWorkStatus.deviceInventory).toBe('empty')
    )
    expect(multiHook.result.current.state.runtimeWork?.projects).toEqual([])
    expect(multiHook.result.current.getRemoteHostRetention()).toBeUndefined()
    multiHook.unmount()
  })

  test('hides previous-account scoped remote projects even when device discovery fails and requests deletedDeviceIds only for unscoped mirrors', async () => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    const currentScope = workbenchCacheScope('', LOCAL_USER.id)
    const previousAccountScope = workbenchCacheScope('', LOCAL_USER.id + 99)
    const localDevice: DeviceInfo = {
      id: 1,
      device_id: 'local-device',
      name: 'Local Executor',
      status: 'online',
      is_default: true,
      device_type: 'local',
    }
    const workWithForeignAndLocal: RuntimeWorkListResponse = {
      projects: [
        {
          project: { key: '/repo/local', name: 'Local Project' },
          deviceWorkspaces: [
            {
              deviceId: 'local-device',
              deviceName: 'Local Executor',
              deviceStatus: 'online',
              workspacePath: '/repo/local',
              available: true,
              mapped: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
        {
          project: {
            key: '/repo/prev-account',
            name: 'Previous Account Cloud',
            kind: 'remote',
            source: 'remote_project',
          },
          deviceWorkspaces: [
            {
              deviceId: 'cloud-prev-account',
              remoteHostId: 'cloud-prev-account',
              remoteAccountScope: previousAccountScope,
              deviceName: 'Previous Cloud',
              deviceStatus: 'offline',
              workspacePath: '/repo/prev-account',
              workspaceSource: 'remote',
              available: false,
              mapped: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
        {
          project: {
            key: '/repo/current-account',
            name: 'Current Account Cloud',
            kind: 'remote',
            source: 'remote_project',
          },
          deviceWorkspaces: [
            {
              deviceId: 'cloud-current-account',
              remoteHostId: 'cloud-current-account',
              remoteAccountScope: currentScope,
              deviceName: 'Current Cloud',
              deviceStatus: 'offline',
              workspacePath: '/repo/current-account',
              workspaceSource: 'remote',
              available: false,
              mapped: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      chats: [],
      totalTasks: 0,
    }
    const failingListDevices = vi.fn().mockRejectedValue(new Error('gateway unavailable'))
    const failingHook = setup(
      vi.fn().mockResolvedValue(workWithForeignAndLocal),
      vi.fn().mockResolvedValue([localDevice]),
      {
        cloudBackgroundApi: {
          listTeams: vi.fn().mockResolvedValue([]),
          listDevices: failingListDevices,
          listRuntimeWork: vi.fn().mockRejectedValue(new Error('gateway unavailable')),
        },
      } as WorkbenchServices
    )
    await waitFor(() =>
      expect(failingHook.result.current.cloudWorkStatus.deviceInventory).toBe('unavailable')
    )
    expect(failingHook.result.current.state.runtimeWork?.projects.map(p => p.project.key)).toEqual([
      '/repo/local',
      '/repo/current-account',
    ])
    // Steady state with no unscoped legacy mirrors must not pass deletedDeviceIds.
    expect(failingListDevices).toHaveBeenCalled()
    expect(failingListDevices.mock.calls[0]?.[0]?.deletedDeviceIds).toBeUndefined()
    expect(failingHook.result.current.getRemoteHostRetention()).toBeUndefined()
    failingHook.unmount()

    // Bootstrap race: local work resolves AFTER initial cloud device discovery and carries an
    // unscoped legacy host, triggering one targeted follow-up lookup with only that host ID.
    const delayedLocalWork = deferred<RuntimeWorkListResponse>()
    const targetedListDevices = vi
      .fn()
      .mockImplementation(async (options?: { deletedDeviceIds?: readonly string[] }) => {
        if (options?.deletedDeviceIds?.includes('legacy-old-host')) {
          return attachDeletedDeviceIds([], ['legacy-old-host'])
        }
        return []
      })
    const raceHook = setup(
      vi.fn().mockImplementation(() => delayedLocalWork.promise),
      vi.fn().mockResolvedValue([localDevice]),
      {
        cloudBackgroundApi: {
          listTeams: vi.fn().mockResolvedValue([]),
          listDevices: targetedListDevices,
          listRuntimeWork: vi.fn().mockResolvedValue({ projects: [], chats: [], totalTasks: 0 }),
        },
      } as WorkbenchServices
    )
    await waitFor(() => expect(targetedListDevices).toHaveBeenCalledTimes(1))
    expect(targetedListDevices.mock.calls[0]?.[0]?.deletedDeviceIds).toBeUndefined()

    act(() => {
      delayedLocalWork.resolve({
        projects: [
          {
            project: {
              key: '/repo/legacy-old',
              name: 'Legacy Old Remote',
              kind: 'remote',
              source: 'remote_project',
            },
            deviceWorkspaces: [
              {
                deviceId: 'legacy-old-host',
                remoteHostId: 'legacy-old-host',
                deviceName: 'Legacy Old',
                deviceStatus: 'offline',
                workspacePath: '/repo/legacy-old',
                workspaceSource: 'remote',
                available: false,
                mapped: true,
                tasks: [],
              },
            ],
            totalTasks: 0,
          },
        ],
        chats: [],
        totalTasks: 0,
      })
    })

    await waitFor(() =>
      expect(raceHook.result.current.getRemoteHostRetention()).toEqual({
        accountScope: currentScope,
        retainedHostIds: [],
        removedHostIds: ['legacy-old-host'],
      })
    )
    expect(targetedListDevices).toHaveBeenCalledTimes(2)
    expect(targetedListDevices.mock.calls[1]?.[0]?.deletedDeviceIds).toEqual(['legacy-old-host'])
    raceHook.unmount()
  })

  test('retains projects of registered App devices with disabled remote access and batches extra deletedDeviceIds with deleted_only=true', async () => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    const currentScope = workbenchCacheScope('', LOCAL_USER.id)
    const localDevice: DeviceInfo = {
      id: 1,
      device_id: 'local-device',
      name: 'Local Executor',
      status: 'online',
      is_default: true,
      device_type: 'local',
    }
    const localWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: {
            key: '/repo/app-peer',
            name: 'App Peer Project',
            kind: 'remote',
            source: 'remote_project',
          },
          deviceWorkspaces: [
            {
              deviceId: 'app-record-42',
              remoteHostId: 'app-record-42',
              remoteAccountScope: currentScope,
              deviceName: 'Peer Desktop',
              deviceStatus: 'offline',
              workspacePath: '/repo/app-peer',
              workspaceSource: 'remote',
              available: false,
              mapped: true,
              tasks: [],
            },
          ],
          totalTasks: 0,
        },
      ],
      chats: [],
      totalTasks: 0,
    }

    let appDeviceRegistered = true
    const listDevices = vi.fn().mockImplementation(async () => {
      const visible: DeviceInfo[] = []
      if (appDeviceRegistered) {
        // App device disabled remote access: filtered from selectable devices,
        // but still registered on the backend.
        attachRegisteredDeviceIds(visible, ['app-record-42', 'peer-app-logical'])
      }
      return visible
    })
    const hook = setup(
      vi.fn().mockResolvedValue(localWork),
      vi.fn().mockResolvedValue([localDevice]),
      {
        cloudBackgroundApi: {
          listTeams: vi.fn().mockResolvedValue([]),
          listDevices,
          listRuntimeWork: vi.fn().mockResolvedValue({ projects: [], chats: [], totalTasks: 0 }),
        },
      } as WorkbenchServices
    )

    await waitFor(() => expect(hook.result.current.cloudWorkStatus.deviceInventory).toBe('empty'))
    expect(hook.result.current.state.runtimeWork?.projects.map(p => p.project.key)).toEqual([
      '/repo/app-peer',
    ])
    expect(hook.result.current.getRemoteHostRetention()).toBeUndefined()

    // Once the App device is genuinely deleted on the backend, it disappears from
    // registeredDeviceIds and gets confirmed for pruning.
    appDeviceRegistered = false
    await act(async () => {
      await hook.result.current.refreshDevices({ cloudOnly: true })
    })
    await waitFor(() =>
      expect(hook.result.current.getRemoteHostRetention()).toEqual({
        accountScope: currentScope,
        retainedHostIds: [],
        removedHostIds: ['app-record-42'],
      })
    )
    hook.unmount()

    // Verify createDeviceApi reuses the first full device inventory and sends only
    // deleted_only=true queries for subsequent candidate batches, skipping active aliases.
    const requestedPaths: string[] = []
    const activeAppDevice: DeviceInfo = {
      id: 77,
      device_id: 'cand-070',
      execution_target_id: 'app-record-77',
      socket_device_id: 'app-record-77',
      name: 'Active App Peer',
      status: 'online',
      is_default: false,
      device_type: 'app',
      bind_shell: 'claudecode',
    }
    const mockClient = {
      get: vi.fn(async (path: string) => {
        requestedPaths.push(path)
        const query = new URLSearchParams(path.split('?')[1] ?? '')
        const ids = (query.get('deleted_device_ids') ?? '').split(',').filter(Boolean)
        if (query.get('deleted_only') === 'true') {
          return {
            items: [],
            total: 0,
            deleted_device_ids: ids.filter(id => id === 'cand-120' || id === 'cand-070'),
          }
        }
        return {
          items: [activeAppDevice],
          total: 1,
          deleted_device_ids: ids.filter(id => id === 'cand-001'),
        }
      }),
    }
    const deviceApi = createDeviceApi(
      mockClient as unknown as Parameters<typeof createDeviceApi>[0]
    )
    const candidates = Array.from(
      { length: 140 },
      (_, idx) => `cand-${String(idx).padStart(3, '0')}`
    )
    const fetched = await deviceApi.listDevices({ deletedDeviceIds: candidates })

    expect(fetched).toHaveLength(1)
    expect(fetched[0].device_id).toBe('cand-070')
    expect(readDeletedDeviceIds(fetched)).toEqual(['cand-001', 'cand-120'])
    expect(requestedPaths).toHaveLength(3)
    expect(requestedPaths[0]).not.toContain('deleted_only=true')
    expect(requestedPaths[1]).toContain('deleted_only=true')
    expect(requestedPaths[2]).toContain('deleted_only=true')
    // Active alias cand-070 discovered in the first full response must not be re-queried.
    expect(requestedPaths.slice(1).join('&')).not.toContain('cand-070')
  })
})
