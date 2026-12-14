import { mergeRuntimeWorkLists } from '@/features/workbench/runtimeWorkMerge'
import type { DeviceInfo, RuntimeDeviceWorkspace, RuntimeWorkListResponse } from '@/types/api'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import {
  EMPTY_CLOUD_RUNTIME_STATE,
  filterDisconnectedRemoteRuntimeWork,
  filterForeignAccountRemoteRuntimeWork,
  filterUnknownRemoteRuntimeWork,
  finishCloudRuntimeSync,
  getRetainedRemoteHostIds,
  hasUnknownRemoteRuntimeWork,
  updateCloudRuntimeDevices,
  readCachedDeviceList,
  resolveDeviceListWithCache,
  selectCloudWorkStatus,
  selectRuntimeWorkView,
  selectVisibleDevices,
  startCloudRuntimeSync,
  timedWorkbenchBootstrapRequest,
} from './workbenchCloudStatus'

function workspace(
  deviceId: string,
  tasks: Array<{ taskId: string; title?: string }> = [{ taskId: 'task-1' }]
): RuntimeDeviceWorkspace {
  return {
    deviceId,
    deviceName: deviceId,
    deviceStatus: 'online',
    available: true,
    mapped: true,
    workspacePath: '/workspace/repo',
    workspaceKind: 'workspace',
    projectId: 7,
    tasks: tasks.map(task => ({
      taskId: task.taskId,
      workspacePath: '/workspace/repo',
      workspaceKind: 'workspace',
      title: task.title ?? task.taskId,
      runtime: 'codex',
    })),
  }
}

function runtimeWork(deviceId: string): RuntimeWorkListResponse {
  return {
    projects: [
      {
        project: { id: 7, name: 'Repo' },
        deviceWorkspaces: [workspace(deviceId)],
        totalTasks: 1,
      },
    ],
    chats: [],
    totalTasks: 1,
  }
}

describe('mergeRuntimeWorkLists', () => {
  test('keeps distinct tasks from different devices in the same project', () => {
    const localWork = {
      ...runtimeWork('local-device'),
      projects: [
        {
          project: { id: 7, name: 'Repo' },
          deviceWorkspaces: [workspace('local-device', [{ taskId: 'task-local' }])],
          totalTasks: 1,
        },
      ],
    }
    const cloudWork = {
      ...runtimeWork('remote-device'),
      projects: [
        {
          project: { id: 7, name: 'Repo' },
          deviceWorkspaces: [workspace('remote-device', [{ taskId: 'task-remote' }])],
          totalTasks: 1,
        },
      ],
    }

    const merged = mergeRuntimeWorkLists(localWork, cloudWork)

    expect(merged.totalTasks).toBe(2)
    expect(merged.projects).toHaveLength(1)
    expect(merged.projects[0].deviceWorkspaces).toHaveLength(2)
    expect(
      merged.projects[0].deviceWorkspaces.flatMap(deviceWorkspace =>
        deviceWorkspace.tasks.map(task => task.taskId)
      )
    ).toEqual(['task-local', 'task-remote'])
  })

  test('keeps the persisted sidebar project order across runtime source merges', () => {
    const localWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: { key: 'project-b', name: 'Project B', sidebarOrder: 1 },
          deviceWorkspaces: [{ ...workspace('local-device', []), workspacePath: '/workspace/b' }],
        },
        {
          project: { key: 'project-a', name: 'Project A', sidebarOrder: 0 },
          deviceWorkspaces: [{ ...workspace('local-device', []), workspacePath: '/workspace/a' }],
        },
      ],
      chats: [],
      totalTasks: 0,
    }
    const cloudWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: { key: 'project-c', name: 'Project C', sidebarOrder: 2 },
          deviceWorkspaces: [{ ...workspace('remote-device', []), workspacePath: '/workspace/c' }],
        },
      ],
      chats: [],
      totalTasks: 0,
    }

    const merged = mergeRuntimeWorkLists(localWork, cloudWork)

    expect(merged.projects.map(project => project.project.name)).toEqual([
      'Project A',
      'Project B',
      'Project C',
    ])
  })

  test('deduplicates one completed task projected through different workspace paths', () => {
    const staleProjection: RuntimeWorkListResponse = {
      projects: [
        {
          project: { key: 'remote-project', name: 'Remote descriptor' },
          deviceWorkspaces: [
            {
              ...workspace('remote-device'),
              workspacePath: '/local/mapped/repo',
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/local/mapped/repo',
                  title: 'Runtime A',
                  runtime: 'claude_code',
                  running: true,
                  status: 'active',
                  updatedAt: 1_786_686_568_000,
                },
              ],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 1,
    }
    const completedProjection: RuntimeWorkListResponse = {
      projects: [
        {
          project: { key: '/srv/repo', name: 'Remote executor project' },
          deviceWorkspaces: [
            {
              ...workspace('remote-device'),
              workspacePath: '/srv/repo',
              tasks: [
                {
                  taskId: 'runtime-a',
                  workspacePath: '/srv/repo',
                  title: 'Runtime A',
                  runtime: 'claude_code',
                  running: false,
                  status: 'active',
                  turnStatus: 'completed',
                  updatedAt: 1_786_686_568_931,
                  completedAt: 1_786_686_568_931,
                },
              ],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 1,
    }

    const merged = mergeRuntimeWorkLists(staleProjection, completedProjection)
    const tasks = merged.projects.flatMap(project =>
      project.deviceWorkspaces.flatMap(deviceWorkspace => deviceWorkspace.tasks)
    )

    expect(tasks).toEqual([
      expect.objectContaining({
        taskId: 'runtime-a',
        running: false,
        status: 'done',
        turnStatus: 'completed',
        completedAt: 1_786_686_568_931,
      }),
    ])
    expect(merged.totalTasks).toBe(1)
  })

  test('keeps completed primary lifecycle state over a stale inactive secondary projection', () => {
    const completedProjection = runtimeWork('local-device')
    completedProjection.projects[0].deviceWorkspaces[0].tasks[0] = {
      taskId: 'task-1',
      workspacePath: '/workspace/repo',
      title: 'Completed',
      runtime: 'claude_code',
      running: false,
      status: 'active',
      completedAt: 1_786_686_568_931,
      updatedAt: 1_786_686_568_931,
    }
    const staleProjection = runtimeWork('local-device')
    staleProjection.projects[0].deviceWorkspaces[0].tasks[0] = {
      taskId: 'task-1',
      workspacePath: '/workspace/repo',
      title: 'Stale',
      runtime: 'claude_code',
      running: false,
      status: 'active',
      updatedAt: 1_786_686_569_000,
    }

    const merged = mergeRuntimeWorkLists(completedProjection, staleProjection)

    expect(merged.projects[0].deviceWorkspaces[0].tasks).toEqual([
      expect.objectContaining({
        taskId: 'task-1',
        title: 'Completed',
        running: false,
        status: 'done',
        completedAt: 1_786_686_568_931,
      }),
    ])
  })
})

describe('resolveDeviceListWithCache', () => {
  beforeEach(() => sessionStorage.clear())

  test('accepts an authoritative empty device list and clears stale cache', () => {
    const cachedDevice = device({ device_id: 'stale-device' })
    resolveDeviceListWithCache('owner-a', [cachedDevice])

    expect(readCachedDeviceList('owner-a')).toHaveLength(1)
    expect(resolveDeviceListWithCache('owner-a', [], { useCacheFallback: false })).toEqual([])
    expect(readCachedDeviceList('owner-a')).toEqual([])
  })

  test('retains cached devices when the caller explicitly permits fallback', () => {
    const cachedDevice = device({ device_id: 'cached-device' })
    resolveDeviceListWithCache('owner-a', [cachedDevice])

    expect(resolveDeviceListWithCache('owner-a', []).map(item => item.device_id)).toEqual([
      'cached-device',
    ])
  })

  test('isolates fallback and authoritative removal by owner and ignores unscoped entries', () => {
    const cachedDevice = device({ device_id: 'owner-a-device' })
    resolveDeviceListWithCache('owner-a', [cachedDevice])
    sessionStorage.setItem(
      'wework.workbench.lastNonEmptyDevices',
      JSON.stringify({ devices: [cachedDevice], updatedAt: Date.now() })
    )

    expect(readCachedDeviceList('owner-b')).toEqual([])
    expect(resolveDeviceListWithCache('owner-b', [])).toEqual([])
    resolveDeviceListWithCache('owner-b', [], { useCacheFallback: false })
    expect(readCachedDeviceList('owner-a').map(device => device.device_id)).toEqual([
      'owner-a-device',
    ])
  })
})

describe('timedWorkbenchBootstrapRequest', () => {
  test('settles an unreachable background request after the configured timeout', async () => {
    vi.useFakeTimers()
    try {
      const resultPromise = timedWorkbenchBootstrapRequest(
        'cloudRuntimeWork',
        new Promise(() => undefined),
        8000
      )

      await vi.advanceTimersByTimeAsync(8000)

      await expect(resultPromise).resolves.toMatchObject({
        status: 'rejected',
        reason: new Error('cloudRuntimeWork timed out after 8000ms'),
      })
    } finally {
      vi.useRealTimers()
    }
  })

  test('preserves plain-object rejection name and message in diagnostics', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const reason = { name: 'CloudApiError', message: 'cloud unavailable' }

    try {
      const result = await timedWorkbenchBootstrapRequest(
        'cloudDevices',
        Promise.reject(reason),
        1000
      )

      expect(result).toMatchObject({ status: 'rejected', reason })
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/^\[Wework\] Workbench bootstrap cloudDevices failed after \d+ms\.$/),
        reason
      )
    } finally {
      warn.mockRestore()
    }
  })
})

function device(overrides: Partial<DeviceInfo> = {}): DeviceInfo {
  return {
    id: 1,
    device_id: 'cloud-device',
    name: 'Cloud Device',
    status: 'online',
    is_default: false,
    device_type: 'cloud',
    bind_shell: 'claudecode',
    executor_version: '1.8.5',
    ...overrides,
  }
}

describe('cloud runtime sync state', () => {
  test('keeps last good devices when a later sync fails', () => {
    const started = startCloudRuntimeSync(EMPTY_CLOUD_RUNTIME_STATE, 'bootstrap', ['devices'])
    const ready = finishCloudRuntimeSync(started, started.inFlightRevision ?? 0, {
      devices: { status: 'fulfilled', value: [device()] },
    })
    const retry = startCloudRuntimeSync(ready, 'manual-refresh', ['devices'])
    const failed = finishCloudRuntimeSync(retry, retry.inFlightRevision ?? 0, {
      devices: { status: 'rejected', reason: new Error('network down') },
    })

    expect(selectVisibleDevices([], failed).map(item => item.device_id)).toEqual(['cloud-device'])
    expect(failed.availability).toBe('partial')
    expect(failed.current?.checks.devices.status).toBe('failed')
  })

  test('merges local and cloud routes for the same runtime identity with local as primary', () => {
    const started = startCloudRuntimeSync(EMPTY_CLOUD_RUNTIME_STATE, 'bootstrap', ['devices'])
    const ready = finishCloudRuntimeSync(started, started.inFlightRevision ?? 0, {
      devices: {
        status: 'fulfilled',
        value: [
          device({
            runtime_instance_id: 'shared-runtime',
            device_id: 'cloud-device',
            app_device_id: 'local-device',
            device_type: 'cloud',
          }),
        ],
      },
    })

    const visibleDevices = selectVisibleDevices(
      [
        device({
          runtime_instance_id: 'shared-runtime',
          device_id: 'local-device',
          name: 'Local Executor',
          device_type: 'local',
        }),
      ],
      ready
    )

    expect(visibleDevices).toHaveLength(1)
    expect(visibleDevices[0]).toMatchObject({
      device_id: 'local-device',
      device_type: 'local',
      app_device_id: 'local-device',
    })
    expect(visibleDevices[0].runtime_routes?.map(route => route.kind)).toEqual([
      'local-ipc',
      'cloud-relay',
    ])
    expect(visibleDevices[0].runtime_routes?.map(route => route.device_id)).toEqual([
      'local-device',
      'cloud-device',
    ])
  })

  test('keeps the local device id canonical when the same runtime uses another app address', () => {
    const started = startCloudRuntimeSync(EMPTY_CLOUD_RUNTIME_STATE, 'bootstrap', ['devices'])
    const ready = finishCloudRuntimeSync(started, started.inFlightRevision ?? 0, {
      devices: {
        status: 'fulfilled',
        value: [
          device({
            runtime_instance_id: 'shared-runtime',
            device_id: 'generated-runtime-device',
            app_device_id: 'local-device',
            device_type: 'app',
          }),
        ],
      },
    })

    const visibleDevices = selectVisibleDevices(
      [
        device({
          runtime_instance_id: 'shared-runtime',
          device_id: 'local-device',
          name: 'Local Executor',
          device_type: 'local',
        }),
      ],
      ready
    )

    expect(visibleDevices).toHaveLength(1)
    expect(visibleDevices[0]).toMatchObject({
      device_id: 'local-device',
      device_type: 'local',
      app_device_id: 'local-device',
    })
    expect(visibleDevices[0].runtime_routes?.map(route => route.kind)).toEqual([
      'local-ipc',
      'app-ipc',
    ])
    expect(visibleDevices[0].runtime_routes?.map(route => route.device_id)).toEqual([
      'local-device',
      'generated-runtime-device',
    ])
  })

  test('replaces a stale cloud device record with the latest same-route status', () => {
    const staleDevice = device({
      device_id: 'remote-device',
      device_type: 'remote',
      status: 'offline',
      client_ip: '10.201.3.199',
    })
    const started = startCloudRuntimeSync(EMPTY_CLOUD_RUNTIME_STATE, 'device-event', ['devices'])
    const ready = finishCloudRuntimeSync(started, started.inFlightRevision ?? 0, {
      devices: {
        status: 'fulfilled',
        value: [
          device({
            device_id: 'remote-device',
            device_type: 'remote',
            status: 'online',
            client_ip: '10.201.3.200',
          }),
        ],
      },
    })

    expect(selectVisibleDevices([staleDevice], ready)).toEqual([
      expect.objectContaining({
        device_id: 'remote-device',
        status: 'online',
        client_ip: '10.201.3.200',
      }),
    ])
  })

  test('drops stale revisions that complete after a newer sync starts', () => {
    const first = startCloudRuntimeSync(EMPTY_CLOUD_RUNTIME_STATE, 'bootstrap', ['devices'])
    const second = startCloudRuntimeSync(first, 'manual-refresh', ['devices'])
    const stale = finishCloudRuntimeSync(second, first.inFlightRevision ?? 0, {
      devices: { status: 'fulfilled', value: [device({ device_id: 'stale-device' })] },
    })

    expect(stale).toBe(second)
    expect(selectVisibleDevices([], stale)).toEqual([])
    expect(updateCloudRuntimeDevices(second, first.inFlightRevision ?? 0, [device()])).toBe(second)
  })

  test('publishes authoritative empty devices without settling pending task inventory', () => {
    const started = startCloudRuntimeSync(EMPTY_CLOUD_RUNTIME_STATE, 'bootstrap', ['devices'])
    const ready = finishCloudRuntimeSync(started, started.inFlightRevision ?? 0, {
      devices: { status: 'fulfilled', value: [device()] },
    })
    const refreshing = startCloudRuntimeSync(ready, 'manual-refresh', ['devices', 'runtimeWork'])
    const published = updateCloudRuntimeDevices(refreshing, refreshing.inFlightRevision ?? 0, [])

    expect(selectVisibleDevices([], published)).toEqual([])
    expect(published.inFlightRevision).toBe(refreshing.inFlightRevision)
    expect(published.availability).toBe('syncing')
    expect(published.current?.runtimeWork).toBe(refreshing.current?.runtimeWork)
  })

  test('keeps unavailable cloud work status stable until a later refresh succeeds', () => {
    const started = startCloudRuntimeSync(EMPTY_CLOUD_RUNTIME_STATE, 'bootstrap', ['devices'])
    const unavailable = finishCloudRuntimeSync(started, started.inFlightRevision ?? 0, {
      devices: { status: 'rejected', reason: new Error('backend unavailable') },
    })
    const refreshing = startCloudRuntimeSync(unavailable, 'poll', ['devices'])

    expect(selectCloudWorkStatus(refreshing).availability).toBe('unavailable')
    expect(selectCloudWorkStatus(refreshing).checks.devices).toBe('unavailable')

    const recovered = finishCloudRuntimeSync(refreshing, refreshing.inFlightRevision ?? 0, {
      devices: { status: 'fulfilled', value: [device()] },
    })
    expect(selectCloudWorkStatus(recovered).availability).toBe('available')
  })

  test('publishes a failed refresh instead of falling back to last successful status', () => {
    const started = startCloudRuntimeSync(EMPTY_CLOUD_RUNTIME_STATE, 'bootstrap', ['devices'])
    const ready = finishCloudRuntimeSync(started, started.inFlightRevision ?? 0, {
      devices: { status: 'fulfilled', value: [device()] },
    })
    const refreshing = startCloudRuntimeSync(ready, 'poll', ['devices'])
    const unavailable = finishCloudRuntimeSync(refreshing, refreshing.inFlightRevision ?? 0, {
      devices: { status: 'rejected', reason: new Error('backend unavailable') },
    })

    expect(selectCloudWorkStatus(unavailable).availability).toBe('unavailable')
    expect(selectCloudWorkStatus(unavailable).checks.devices).toBe('unavailable')
    expect(selectCloudWorkStatus(unavailable).error).toContain('backend unavailable')
    expect(selectVisibleDevices([], unavailable)).toEqual([
      expect.objectContaining({ device_id: 'cloud-device', status: 'online' }),
    ])
  })

  test('hides remote work while the cloud connection is explicitly disconnected', () => {
    const localWorkspace = workspace('local-device', [{ taskId: 'local-task' }])
    const remoteWorkspace = {
      ...workspace('remote-device', [{ taskId: 'remote-task' }]),
      workspaceSource: 'remote',
      remoteHostId: 'remote-device',
      deviceName: '127.0.0.1',
      deviceStatus: 'offline',
      available: false,
    }
    const filtered = filterDisconnectedRemoteRuntimeWork({
      projects: [
        {
          project: {
            key: 'remote-project-id',
            sidebarStateKey: 'remote-project-id',
            name: 'Remote',
            kind: 'remote',
            source: 'remote_project',
          },
          deviceWorkspaces: [remoteWorkspace],
          totalTasks: 1,
        },
        {
          project: { key: 'local-project-id', name: 'Local' },
          deviceWorkspaces: [localWorkspace, remoteWorkspace],
          totalTasks: 2,
        },
      ],
      chats: [
        {
          ...remoteWorkspace,
          workspaceKind: 'chat',
        },
      ],
      totalTasks: 4,
    })

    expect(filtered.projects).toHaveLength(1)
    expect(filtered.projects[0].project.name).toBe('Local')
    expect(filtered.projects[0].deviceWorkspaces).toEqual([localWorkspace])
    expect(filtered.projects[0].totalTasks).toBe(1)
    expect(filtered.chats).toEqual([])
    expect(filtered.totalTasks).toBe(1)
  })

  test('filters remote work for deleted devices while keeping offline registered devices and aliases', () => {
    const localDevice = device({
      device_id: 'local-device',
      device_type: 'local',
      name: 'Local',
    })
    const offlineCloud = device({
      device_id: 'cloud-offline',
      socket_device_id: 'cloud-offline-socket',
      device_type: 'cloud',
      status: 'offline',
      name: 'Offline Cloud',
    })
    const localWorkspace = workspace('local-device', [{ taskId: 'local-task' }])
    const offlineRemoteWorkspace: RuntimeDeviceWorkspace = {
      ...workspace('cloud-offline-socket', [{ taskId: 'offline-task' }]),
      workspaceSource: 'remote',
      remoteHostId: 'cloud-offline-socket',
      deviceStatus: 'offline',
      available: false,
    }
    const deletedRemoteWorkspace: RuntimeDeviceWorkspace = {
      ...workspace('deleted-cloud', [{ taskId: 'deleted-task' }]),
      workspaceSource: 'remote',
      remoteHostId: 'deleted-cloud',
      deviceStatus: 'offline',
      available: false,
    }
    const work: RuntimeWorkListResponse = {
      projects: [
        {
          project: {
            key: 'wegent-remote:deleted-cloud:/home/ubuntu/1',
            sidebarStateKey: 'wegent-remote:deleted-cloud:/home/ubuntu/1',
            name: '1',
            kind: 'remote',
            source: 'remote_project',
          },
          deviceWorkspaces: [deletedRemoteWorkspace],
          totalTasks: 1,
        },
        {
          project: {
            key: 'wegent-remote:cloud-offline-socket:/home/ubuntu/kept',
            sidebarStateKey: 'wegent-remote:cloud-offline-socket:/home/ubuntu/kept',
            name: 'Kept',
            kind: 'remote',
            source: 'remote_project',
          },
          deviceWorkspaces: [offlineRemoteWorkspace],
          totalTasks: 1,
        },
        {
          project: { key: 'local-project', name: 'Local' },
          deviceWorkspaces: [localWorkspace, deletedRemoteWorkspace],
          totalTasks: 2,
        },
      ],
      chats: [
        { ...deletedRemoteWorkspace, workspaceKind: 'chat' },
        { ...offlineRemoteWorkspace, workspaceKind: 'chat' },
      ],
      totalTasks: 6,
    }
    const devices = [localDevice, offlineCloud]

    expect(hasUnknownRemoteRuntimeWork(work, devices)).toBe(true)
    expect(getRetainedRemoteHostIds(devices)).toEqual(['cloud-offline', 'cloud-offline-socket'])

    const filtered = filterUnknownRemoteRuntimeWork(work, devices)
    expect(filtered.projects.map(project => project.project.name)).toEqual(['Kept', 'Local'])
    expect(filtered.projects[1].deviceWorkspaces).toEqual([localWorkspace])
    expect(filtered.chats).toEqual([{ ...offlineRemoteWorkspace, workspaceKind: 'chat' }])
    expect(filtered.totalTasks).toBe(3)
    expect(hasUnknownRemoteRuntimeWork(filtered, devices)).toBe(false)

    const mergedLocalWithCloudAlias = device({
      id: 99,
      device_id: 'local-device',
      device_type: 'local',
      runtime_instance_id: 'shared-runtime',
      app_device_id: 'merged-app-alias',
      socket_device_id: 'merged-socket-alias',
      runtime_routes: [
        {
          kind: 'local-ipc',
          device_id: 'local-device',
          runtime_device_id: 'local-device',
          device_type: 'local',
          name: 'Local',
          status: 'online',
        },
        {
          kind: 'cloud-relay',
          device_id: 'merged-cloud-route',
          runtime_device_id: 'merged-cloud-runtime',
          device_type: 'cloud',
          name: 'Merged Cloud',
          status: 'online',
        },
      ],
    })
    expect(getRetainedRemoteHostIds([mergedLocalWithCloudAlias])).toEqual([
      'merged-app-alias',
      'merged-cloud-route',
      'merged-cloud-runtime',
      'merged-socket-alias',
      'shared-runtime',
    ])
    expect(getRetainedRemoteHostIds([mergedLocalWithCloudAlias])).not.toContain('local-device')
  })

  test('canonicalizes cloud runtime workspaces to the local route for the same runtime', () => {
    const localDevice = device({
      runtime_instance_id: 'shared-runtime',
      device_id: 'local-device',
      name: 'Local Executor',
      device_type: 'local',
    })
    const cloudDevice = device({
      runtime_instance_id: 'shared-runtime',
      device_id: 'cloud-device',
      app_device_id: 'local-device',
      device_type: 'cloud',
    })
    const localWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: { id: 7, name: 'Repo' },
          deviceWorkspaces: [workspace('local-device', [])],
          totalTasks: 0,
        },
      ],
      chats: [],
      totalTasks: 0,
    }
    const cloudWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: { id: 7, name: 'Repo' },
          deviceWorkspaces: [workspace('cloud-device', [{ taskId: 'task-cloud' }])],
          totalTasks: 1,
        },
      ],
      chats: [],
      totalTasks: 1,
    }
    const started = startCloudRuntimeSync(EMPTY_CLOUD_RUNTIME_STATE, 'bootstrap', [
      'devices',
      'runtimeWork',
    ])
    const ready = finishCloudRuntimeSync(started, started.inFlightRevision ?? 0, {
      devices: { status: 'fulfilled', value: [cloudDevice] },
      runtimeWork: { status: 'fulfilled', value: cloudWork },
    })

    const visibleDevices = selectVisibleDevices([localDevice], ready)
    const runtimeView = selectRuntimeWorkView(localWork, ready, visibleDevices)

    expect(runtimeView.projects).toHaveLength(1)
    expect(runtimeView.projects[0].deviceWorkspaces).toEqual([
      expect.objectContaining({
        deviceId: 'local-device',
        deviceName: 'Local Executor',
        workspacePath: '/workspace/repo',
        tasks: [
          expect.objectContaining({
            taskId: 'task-cloud',
          }),
        ],
      }),
    ])
    expect(runtimeView.totalTasks).toBe(1)
  })

  test('merges runtime projects with different route keys when their canonical workspace matches', () => {
    const localDevice = device({
      runtime_instance_id: 'shared-runtime',
      device_id: 'local-device',
      name: 'Local Executor',
      device_type: 'local',
    })
    const cloudDevice = device({
      runtime_instance_id: 'shared-runtime',
      device_id: 'cloud-device',
      app_device_id: 'local-device',
      device_type: 'cloud',
    })
    const localWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: { key: 'local:/workspace/repo', name: 'Repo' },
          deviceWorkspaces: [workspace('local-device', [])],
          totalTasks: 0,
        },
      ],
      chats: [],
      totalTasks: 0,
    }
    const cloudWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: { key: 'cloud:/workspace/repo', name: 'Repo', source: 'legacy_root' },
          deviceWorkspaces: [workspace('cloud-device', [{ taskId: 'task-cloud' }])],
          totalTasks: 1,
        },
      ],
      chats: [],
      totalTasks: 1,
    }
    const started = startCloudRuntimeSync(EMPTY_CLOUD_RUNTIME_STATE, 'bootstrap', [
      'devices',
      'runtimeWork',
    ])
    const ready = finishCloudRuntimeSync(started, started.inFlightRevision ?? 0, {
      devices: { status: 'fulfilled', value: [cloudDevice] },
      runtimeWork: { status: 'fulfilled', value: cloudWork },
    })

    const visibleDevices = selectVisibleDevices([localDevice], ready)
    const runtimeView = selectRuntimeWorkView(localWork, ready, visibleDevices)

    expect(runtimeView.projects).toHaveLength(1)
    expect(runtimeView.projects[0].project.key).toBe('local:/workspace/repo')
    expect(runtimeView.projects[0].deviceWorkspaces).toHaveLength(1)
    expect(runtimeView.projects[0].deviceWorkspaces[0]).toMatchObject({
      deviceId: 'local-device',
      workspacePath: '/workspace/repo',
    })
    expect(runtimeView.projects[0].deviceWorkspaces[0].tasks.map(task => task.taskId)).toEqual([
      'task-cloud',
    ])
  })

  test('keeps a named local project separate from a different backend project sharing its workspace', () => {
    const localDevice = device({
      runtime_instance_id: 'shared-runtime',
      device_id: 'local-device',
      name: 'Local Executor',
      device_type: 'local',
    })
    const cloudDevice = device({
      runtime_instance_id: 'shared-runtime',
      device_id: 'cloud-device',
      app_device_id: 'local-device',
      device_type: 'cloud',
    })
    const localWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: {
            key: 'local-project',
            name: 'Repo',
            source: 'local_project',
          },
          deviceWorkspaces: [
            {
              ...workspace('local-device', []),
              id: null,
              projectId: null,
            },
          ],
          totalTasks: 0,
        },
      ],
      chats: [],
      totalTasks: 0,
    }
    const cloudWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: { id: 7, key: 'cloud-project', name: 'Repo' },
          deviceWorkspaces: [workspace('cloud-device', [{ taskId: 'task-cloud' }])],
          totalTasks: 1,
        },
      ],
      chats: [],
      totalTasks: 1,
    }
    const started = startCloudRuntimeSync(EMPTY_CLOUD_RUNTIME_STATE, 'manual-refresh', [
      'devices',
      'runtimeWork',
    ])
    const ready = finishCloudRuntimeSync(started, started.inFlightRevision ?? 0, {
      devices: { status: 'fulfilled', value: [cloudDevice] },
      runtimeWork: { status: 'fulfilled', value: cloudWork },
    })

    const visibleDevices = selectVisibleDevices([localDevice], ready)
    const runtimeView = selectRuntimeWorkView(localWork, ready, visibleDevices)

    expect(runtimeView.projects).toHaveLength(2)
    expect(runtimeView.projects[0].project).toMatchObject({
      key: 'local-project',
      source: 'local_project',
    })
    expect(runtimeView.projects[0].deviceWorkspaces).toEqual([
      expect.objectContaining({
        deviceId: 'local-device',
        workspacePath: '/workspace/repo',
        tasks: [],
      }),
    ])
    expect(runtimeView.projects[1].project).toMatchObject({ id: 7, key: 'cloud-project' })
    expect(runtimeView.projects[1].deviceWorkspaces[0].tasks[0].taskId).toBe('task-cloud')
  })

  test('merges a mirror by owner identity after the primary root changes', () => {
    const mirror = {
      project: {
        key: 'sidebar-id',
        sidebarStateKey: 'sidebar-id',
        id: 101,
        name: 'Mirror',
        source: 'remote_project',
        stateDeviceId: 'local',
        ownerDeviceId: 'remote',
        ownerProjectKey: 'stable-key',
        pinned: true,
        roots: [{ kind: 'local', path: '/old' }],
        defaultProjectSpace: { projectStore: 'backend' as const, projectId: 'old-space' },
        aiSettings: { instructions: 'Stale defaults' },
      },
      deviceWorkspaces: [
        {
          ...workspace('remote', []),
          remoteHostId: 'remote',
          workspaceSource: 'remote',
          workspacePath: '/old',
          available: false,
        },
      ],
    }
    const live = {
      project: {
        key: 'stable-key',
        name: 'Live',
        stateDeviceId: 'remote',
        roots: [
          { kind: 'local', path: '/new' },
          { kind: 'local', path: '/second' },
        ],
        defaultProjectSpace: { projectStore: 'backend' as const, projectId: 'new-space' },
        aiSettings: {
          instructions: 'New defaults',
          modelSelection: { modelId: 'project-model', forceOverride: true },
          quickPhrases: [
            { id: 'review', title: 'Review', content: 'Review', mode: 'plan' as const },
          ],
          plugins: [
            { id: 'plugin', pluginName: 'plugin', marketplaceId: 'market', displayName: 'Plugin' },
          ],
        },
      },
      deviceWorkspaces: [{ ...workspace('remote', []), workspacePath: '/new', available: true }],
    }
    const merged = mergeRuntimeWorkLists(
      { projects: [mirror], chats: [], totalTasks: 0 },
      { projects: [live], chats: [], totalTasks: 0 }
    )
    expect(merged.projects).toHaveLength(1)
    expect(merged.projects[0].project).toMatchObject({
      id: 101,
      sidebarStateKey: 'sidebar-id',
      ownerProjectKey: 'stable-key',
      pinned: true,
      roots: live.project.roots,
      defaultProjectSpace: live.project.defaultProjectSpace,
      aiSettings: live.project.aiSettings,
    })
    expect(merged.projects[0].deviceWorkspaces[0].workspacePath).toBe('/new')
  })

  test('preserves remote hosts that belong to a different device', () => {
    const remoteWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: {
            id: 101,
            key: 'remote-record',
            sidebarStateKey: 'remote-record',
            name: 'Remote work',
            source: 'remote_project',
          },
          deviceWorkspaces: [
            {
              ...workspace('executor-route', []),
              workspaceSource: 'remote',
              remoteHostId: 'other-host',
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 0,
    }

    const merged = mergeRuntimeWorkLists(remoteWork, remoteWork, {
      devices: [device({ device_id: 'executor-route' })],
    })

    expect(merged.projects[0].deviceWorkspaces[0].remoteHostId).toBe('other-host')

    const differentDevices = mergeRuntimeWorkLists(remoteWork, runtimeWork('other-device'), {
      devices: [device({ device_id: 'executor-route' }), device({ device_id: 'other-device' })],
    })
    expect(differentDevices.projects).toHaveLength(2)
    expect(differentDevices.totalTasks).toBe(1)
  })

  test('keeps the cached public IP when a disconnected remote descriptor reports loopback', () => {
    const localDescriptor: RuntimeWorkListResponse = {
      projects: [
        {
          project: {
            key: 'remote-project-id',
            sidebarStateKey: 'remote-project-id',
            name: 'Remote',
            kind: 'remote',
            source: 'remote_project',
            stateDeviceId: 'local-device',
          },
          deviceWorkspaces: [
            {
              deviceId: 'remote-device',
              deviceName: '127.0.0.1',
              deviceStatus: 'offline',
              available: false,
              workspacePath: '/srv/repo',
              workspaceSource: 'remote',
              remoteHostId: 'remote-device',
              mapped: true,
              tasks: [],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 0,
    }
    const cachedRemoteWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: { key: '/srv/repo', name: 'Remote executor project' },
          deviceWorkspaces: [
            {
              deviceId: 'remote-device',
              deviceName: '10.201.3.200',
              deviceStatus: 'offline',
              available: false,
              workspacePath: '/srv/repo',
              workspaceSource: 'remote',
              remoteHostId: 'remote-device',
              mapped: true,
              tasks: [
                {
                  taskId: 'cached-task',
                  workspacePath: '/srv/repo',
                  title: 'Cached task',
                  runtime: 'codex',
                },
              ],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 1,
    }

    const merged = mergeRuntimeWorkLists(localDescriptor, cachedRemoteWork)

    expect(merged.projects).toHaveLength(1)
    expect(merged.projects[0].deviceWorkspaces[0]).toMatchObject({
      deviceName: '10.201.3.200',
      deviceStatus: 'offline',
      available: false,
      tasks: [expect.objectContaining({ taskId: 'cached-task' })],
    })
  })

  test('filters foreign-account remote mirrors while preserving current-account, unscoped legacy, and local workspaces', () => {
    const localWorkspace = workspace('local-device', [{ taskId: 'task-local' }], '/repo/shared')
    const ownRemoteWorkspace: RuntimeDeviceWorkspace = {
      ...workspace('cloud-own', [{ taskId: 'task-own' }], '/repo/own'),
      workspaceSource: 'remote',
      remoteHostId: 'cloud-own',
      remoteAccountScope: 'scope-b',
    }
    const foreignRemoteWorkspace: RuntimeDeviceWorkspace = {
      ...workspace('cloud-foreign', [{ taskId: 'task-foreign' }], '/repo/foreign'),
      workspaceSource: 'remote',
      remoteHostId: 'cloud-foreign',
      remoteAccountScope: 'scope-a',
    }
    const unscopedLegacyWorkspace: RuntimeDeviceWorkspace = {
      ...workspace('cloud-legacy', [{ taskId: 'task-legacy' }], '/repo/legacy'),
      workspaceSource: 'remote',
      remoteHostId: 'cloud-legacy',
    }
    const work: RuntimeWorkListResponse = {
      projects: [
        {
          project: { key: '/repo/shared', name: 'Shared' },
          deviceWorkspaces: [localWorkspace, foreignRemoteWorkspace],
          totalTasks: 2,
        },
        {
          project: { key: '/repo/foreign-only', name: 'Foreign Only', kind: 'remote' },
          deviceWorkspaces: [foreignRemoteWorkspace],
          totalTasks: 1,
        },
        {
          project: { key: '/repo/own', name: 'Own', kind: 'remote' },
          deviceWorkspaces: [ownRemoteWorkspace],
          totalTasks: 1,
        },
        {
          project: { key: '/repo/legacy', name: 'Legacy', kind: 'remote' },
          deviceWorkspaces: [unscopedLegacyWorkspace],
          totalTasks: 1,
        },
      ],
      chats: [foreignRemoteWorkspace, ownRemoteWorkspace],
      totalTasks: 7,
    }

    const filtered = filterForeignAccountRemoteRuntimeWork(work, 'scope-b')
    expect(filtered.projects.map(project => project.project.key)).toEqual([
      '/repo/shared',
      '/repo/own',
      '/repo/legacy',
    ])
    expect(filtered.projects[0].deviceWorkspaces).toEqual([localWorkspace])
    expect(filtered.projects[0].totalTasks).toBe(1)
    expect(filtered.chats).toEqual([ownRemoteWorkspace])
    expect(filtered.totalTasks).toBe(4)

    // No-op fast path returns the exact same object reference when no foreign scope exists.
    expect(filterForeignAccountRemoteRuntimeWork(filtered, 'scope-b')).toBe(filtered)
  })
})
