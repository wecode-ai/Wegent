import { beforeEach, describe, expect, test } from 'vitest'
import type { DeviceInfo, RuntimeDeviceWorkspace, RuntimeWorkListResponse } from '@/types/api'
import { mergeRuntimeWorkLists } from './runtimeWorkMerge'
import {
  createRemoteRuntimeWorkCacheSnapshot,
  readCachedRemoteRuntimeWork,
  reconcileCachedRemoteRuntimeWork,
  writeCachedRemoteRuntimeWork,
  workbenchCacheScope,
} from './remoteRuntimeWorkCache'

const OWNER = workbenchCacheScope('https://backend.example/api', 7)
const CACHE_KEY = `wework.workbench.remoteRuntimeWork.v4.${encodeURIComponent(OWNER)}`

function workspace(
  deviceId: string,
  taskId: string,
  overrides: Partial<RuntimeDeviceWorkspace> = {}
): RuntimeDeviceWorkspace {
  return {
    deviceId,
    deviceName: deviceId,
    deviceStatus: 'online',
    available: true,
    workspacePath: `/srv/${deviceId}`,
    workspaceKind: 'workspace',
    workspaceSource: 'local',
    mapped: true,
    tasks: [
      {
        taskId,
        threadId: `thread-${taskId}`,
        workspacePath: `/srv/${deviceId}`,
        title: taskId,
        runtime: 'codex',
        updatedAt: '2026-07-17T00:00:00Z',
        running: true,
      },
    ],
    ...overrides,
  }
}

function runtimeWork(...workspaces: RuntimeDeviceWorkspace[]): RuntimeWorkListResponse {
  const projects = workspaces.map((deviceWorkspace, index) => ({
    project: {
      key: deviceWorkspace.workspacePath,
      name: `Remote ${index + 1}`,
    },
    deviceWorkspaces: [deviceWorkspace],
    totalTasks: deviceWorkspace.tasks.length,
  }))
  return {
    projects,
    chats: [],
    totalTasks: projects.reduce((total, project) => total + (project.totalTasks ?? 0), 0),
  }
}

function device(
  deviceId: string,
  status: DeviceInfo['status'],
  overrides: Partial<DeviceInfo> = {}
): DeviceInfo {
  return {
    id: deviceId === 'remote-a' ? 1 : 2,
    device_id: deviceId,
    name: deviceId,
    status,
    is_default: false,
    device_type: 'remote',
    bind_shell: 'claudecode',
    ...overrides,
  }
}

describe('remote runtime work cache', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  test('omits direct assistant chats before discarding their identity in the offline cache', () => {
    const remote = workspace('remote-a', 'ordinary')
    remote.tasks.push({
      ...remote.tasks[0],
      taskId: 'stand-in-chat-7-role-review',
      runtimeHandle: { origin: { type: 'stand_in_identity', userId: 7, standInId: 'review' } },
    })
    writeCachedRemoteRuntimeWork(OWNER, runtimeWork(remote))
    const [project] = readCachedRemoteRuntimeWork(OWNER).projects
    expect(project.deviceWorkspaces[0].tasks.map(task => task.taskId)).toEqual(['ordinary'])
  })

  test('retains full project settings and owner identity across offline reload', () => {
    const input = runtimeWork(workspace('remote-a', 'task'))
    Object.assign(input.projects[0].project, {
      appearance: { color: 'blue', marker: { kind: 'emoji', emoji: '⭐' } },
      ownerDeviceId: 'remote-a',
      ownerProjectKey: 'stable',
      roots: [
        { kind: 'local', path: '/new' },
        { kind: 'local', path: '/extra' },
      ],
      aiSettings: {
        instructions: 'Instructions',
        modelSelection: {
          modelName: 'model',
          modelType: 'runtime',
          options: { reasoning: 'high' },
        },
        plugins: [
          {
            id: 'quality@team',
            pluginName: 'quality',
            marketplaceId: 'team',
            displayName: 'Quality',
          },
        ],
        quickPhrases: [
          { id: 'review', title: 'Review', content: 'Review changes', mode: 'normal' },
        ],
      },
    })
    writeCachedRemoteRuntimeWork(OWNER, input, [device('remote-a', 'online')])
    const restored = readCachedRemoteRuntimeWork(OWNER)
    expect(restored.projects[0].project).toMatchObject({
      appearance: input.projects[0].project.appearance,
      ownerDeviceId: 'remote-a',
      ownerProjectKey: 'stable',
      roots: input.projects[0].project.roots,
      aiSettings: input.projects[0].project.aiSettings,
    })
  })

  test('persists only sidebar summary fields and restores them as unavailable', () => {
    const input = runtimeWork(
      workspace('remote-a', 'task-a', {
        repoUrl: 'git@example.com:team/repo.git',
        tasks: [
          {
            taskId: 'task-a',
            threadId: 'thread-a',
            workspacePath: '/srv/remote-a',
            title: 'Cached task',
            runtime: 'codex',
            updatedAt: '2026-07-17T00:00:00Z',
            running: true,
            continuable: true,
            pinned: true,
            gitInfo: {
              branch: 'feature/offline-cache',
              secret: 'must-not-persist',
            },
            runtimeHandle: { threadId: 'thread-a', transcript: 'full conversation' },
            modelSelection: { modelName: 'gpt-5', options: { reasoningEffort: 'high' } },
            parent: { taskId: 'parent' },
            children: [{ taskId: 'child' }],
          },
        ],
      })
    )
    input.projects[0].project.defaultProjectSpace = {
      projectStore: 'backend',
      projectId: 'space-1',
    }
    input.projects[0].project.sidebarOrder = 4

    writeCachedRemoteRuntimeWork(OWNER, input, [
      device('remote-a', 'online', { client_ip: '10.201.3.200' }),
    ])
    const restored = readCachedRemoteRuntimeWork(OWNER)
    const restoredWorkspace = restored.projects[0].deviceWorkspaces[0]
    const restoredTask = restoredWorkspace.tasks[0]

    expect(restoredWorkspace).toMatchObject({
      deviceId: 'remote-a',
      deviceName: '10.201.3.200',
      deviceStatus: 'offline',
      available: false,
      workspaceSource: 'remote',
      remoteHostId: 'remote-a',
      repoUrl: 'git@example.com:team/repo.git',
    })
    expect(restored.projects[0].project.defaultProjectSpace).toEqual({
      projectStore: 'backend',
      projectId: 'space-1',
    })
    expect(restored.projects[0].project.sidebarOrder).toBe(4)
    expect(restoredTask).toMatchObject({
      taskId: 'task-a',
      threadId: 'thread-a',
      title: 'Cached task',
      runtime: 'codex',
      cachedProjection: true,
      pinned: true,
      gitInfo: { branch: 'feature/offline-cache' },
    })
    expect(restoredTask).not.toHaveProperty('running')
    expect(restoredTask).not.toHaveProperty('status')
    expect(restoredTask).not.toHaveProperty('threadStatus')
    expect(restoredTask).not.toHaveProperty('turnStatus')
    expect(restoredTask).not.toHaveProperty('continuable')
    expect(restoredTask).not.toHaveProperty('runtimeHandle')
    expect(restoredTask).not.toHaveProperty('modelSelection')
    expect(restoredTask).not.toHaveProperty('parent')
    expect(restoredTask).not.toHaveProperty('children')
    expect(localStorage.getItem(CACHE_KEY)).not.toContain('must-not-persist')
    expect(localStorage.getItem(CACHE_KEY)).not.toContain('full conversation')
    expect(localStorage.getItem(CACHE_KEY)).not.toContain('cachedProjection')
  })

  test('does not persist terminal lifecycle fields either', () => {
    const input = runtimeWork(
      workspace('remote-a', 'task-a', {
        tasks: [
          {
            taskId: 'task-a',
            threadId: 'thread-a',
            workspacePath: '/srv/remote-a',
            title: 'Completed task',
            runtime: 'claude_code',
            running: false,
            status: 'active',
            threadStatus: 'idle',
            turnStatus: 'completed',
            updatedAt: 1_786_686_568_931,
            completedAt: 1_786_686_568_931,
          },
        ],
      })
    )

    const restored = createRemoteRuntimeWorkCacheSnapshot(input)

    const restoredTask = restored.projects[0].deviceWorkspaces[0].tasks[0]

    expect(restoredTask).toMatchObject({
      taskId: 'task-a',
      updatedAt: 1_786_686_568_931,
      cachedProjection: true,
    })
    expect(restoredTask).not.toHaveProperty('running')
    expect(restoredTask).not.toHaveProperty('status')
    expect(restoredTask).not.toHaveProperty('threadStatus')
    expect(restoredTask).not.toHaveProperty('turnStatus')
    expect(restoredTask).not.toHaveProperty('completedAt')
  })

  test('drops transient lifecycle fields from a cached running task', () => {
    const input = runtimeWork(
      workspace('remote-a', 'task-a', {
        tasks: [
          {
            taskId: 'task-a',
            threadId: 'thread-a',
            workspacePath: '/srv/remote-a',
            title: 'Running task',
            runtime: 'codex',
            running: true,
            status: 'running',
            threadStatus: 'active',
            turnStatus: 'inProgress',
            updatedAt: 1_786_686_568_931,
          },
        ],
      })
    )

    const restored = createRemoteRuntimeWorkCacheSnapshot(input)
    const restoredTask = restored.projects[0].deviceWorkspaces[0].tasks[0]

    expect(restoredTask).toMatchObject({
      taskId: 'task-a',
      updatedAt: 1_786_686_568_931,
    })
    expect(restoredTask).not.toHaveProperty('running')
    expect(restoredTask).not.toHaveProperty('status')
    expect(restoredTask).not.toHaveProperty('threadStatus')
    expect(restoredTask).not.toHaveProperty('turnStatus')
  })

  test('isolates cache entries by user and ignores malformed data', () => {
    writeCachedRemoteRuntimeWork(OWNER, runtimeWork(workspace('remote-a', 'task-a')))

    expect(
      readCachedRemoteRuntimeWork(workbenchCacheScope('https://backend.example/api', 8))
    ).toEqual({
      projects: [],
      chats: [],
      totalTasks: 0,
    })

    localStorage.setItem(CACHE_KEY, '{')
    expect(readCachedRemoteRuntimeWork(OWNER)).toEqual({
      projects: [],
      chats: [],
      totalTasks: 0,
    })
  })

  test('isolates identical user IDs on different backends without reading legacy entries', () => {
    const otherOwner = workbenchCacheScope('https://other.example/api', 7)
    const first = runtimeWork(workspace('remote-a', 'task-a'))
    writeCachedRemoteRuntimeWork(OWNER, first)
    localStorage.setItem(
      'wework.workbench.remoteRuntimeWork.v3.7',
      JSON.stringify({ version: 3, runtimeWork: first })
    )

    expect(readCachedRemoteRuntimeWork(otherOwner).totalTasks).toBe(0)
    writeCachedRemoteRuntimeWork(otherOwner, runtimeWork(workspace('remote-b', 'task-b')))
    expect(readCachedRemoteRuntimeWork(OWNER).projects[0].deviceWorkspaces[0].tasks[0].taskId).toBe(
      'task-a'
    )
    writeCachedRemoteRuntimeWork(otherOwner, { projects: [], chats: [], totalTasks: 0 })
    expect(readCachedRemoteRuntimeWork(OWNER).totalTasks).toBe(1)
    expect(readCachedRemoteRuntimeWork(otherOwner).totalTasks).toBe(0)
  })

  test('preserves offline hosts while replacing an online host with live tasks', () => {
    const cached = createRemoteRuntimeWorkCacheSnapshot(
      runtimeWork(workspace('remote-a', 'cached-a'), workspace('remote-b', 'stale-b'))
    )
    const live = runtimeWork(workspace('remote-b', 'fresh-b'))

    const reconciled = reconcileCachedRemoteRuntimeWork(cached, live, [
      device('remote-a', 'offline'),
      device('remote-b', 'online'),
    ])

    expect(
      reconciled.projects.flatMap(project =>
        project.deviceWorkspaces.flatMap(deviceWorkspace =>
          deviceWorkspace.tasks.map(task => task.taskId)
        )
      )
    ).toEqual(['cached-a', 'fresh-b'])
    expect(
      reconciled.projects
        .flatMap(project => project.deviceWorkspaces)
        .find(deviceWorkspace => deviceWorkspace.deviceId === 'remote-a')
    ).toMatchObject({ available: false, deviceStatus: 'offline' })
    expect(
      reconciled.projects
        .flatMap(project => project.deviceWorkspaces)
        .find(deviceWorkspace => deviceWorkspace.deviceId === 'remote-b')?.tasks[0]
    ).toMatchObject({ running: true })
  })

  test('cleans tasks for online or deleted devices after a successful full refresh', () => {
    const cached = createRemoteRuntimeWorkCacheSnapshot(
      runtimeWork(workspace('remote-a', 'deleted-a'), workspace('remote-b', 'deleted-b'))
    )

    const reconciled = reconcileCachedRemoteRuntimeWork(cached, runtimeWork(), [
      device('remote-b', 'online'),
    ])

    expect(reconciled).toEqual({ projects: [], chats: [], totalTasks: 0 })
  })

  test('keeps cached tasks when device discovery is unavailable', () => {
    const cached = createRemoteRuntimeWorkCacheSnapshot(
      runtimeWork(workspace('remote-a', 'cached-a'))
    )

    const reconciled = reconcileCachedRemoteRuntimeWork(cached, runtimeWork())

    expect(reconciled.projects[0].deviceWorkspaces[0].tasks[0].taskId).toBe('cached-a')
  })

  test('groups a cached task under the locally persisted remote project descriptor', () => {
    const localDescriptor: RuntimeWorkListResponse = {
      projects: [
        {
          project: {
            key: 'remote-project-id',
            sidebarStateKey: 'remote-project-id',
            name: 'Remote repository',
            kind: 'remote',
            source: 'remote_project',
            stateDeviceId: 'local-device',
          },
          deviceWorkspaces: [
            {
              deviceId: 'remote-a',
              deviceName: '10.201.3.200',
              deviceStatus: 'offline',
              available: false,
              workspacePath: '/srv/remote-a',
              workspaceSource: 'remote',
              remoteHostId: 'remote-a',
              mapped: true,
              tasks: [],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 0,
    }
    const cached = createRemoteRuntimeWorkCacheSnapshot(
      runtimeWork(workspace('remote-a', 'cached-a'))
    )

    const merged = mergeRuntimeWorkLists(localDescriptor, cached)

    expect(merged.projects).toHaveLength(1)
    expect(merged.projects[0].project).toMatchObject({
      name: 'Remote repository',
      sidebarStateKey: 'remote-project-id',
    })
    expect(merged.projects[0].deviceWorkspaces[0].tasks[0].taskId).toBe('cached-a')
  })

  test('matches the earliest device in array order when workspace aliases hit different devices', () => {
    const dualAliasWorkspace: RuntimeDeviceWorkspace = {
      ...workspace('alias-second', 'cached-dual'),
      remoteHostId: 'alias-first',
    }
    const labelDevices: DeviceInfo[] = [
      { ...device('alias-first', 'offline'), client_ip: '10.0.0.1' },
      { ...device('alias-second', 'online'), client_ip: '10.0.0.2' },
    ]
    const written = writeCachedRemoteRuntimeWork(
      OWNER,
      runtimeWork(dualAliasWorkspace),
      labelDevices
    )
    expect(written.projects[0].deviceWorkspaces[0].deviceName).toBe('10.0.0.1')

    const reversedDevices: DeviceInfo[] = [
      { ...device('alias-second', 'online'), client_ip: '10.0.0.2' },
      { ...device('alias-first', 'offline'), client_ip: '10.0.0.1' },
    ]
    const writtenReversed = writeCachedRemoteRuntimeWork(
      OWNER,
      runtimeWork(dualAliasWorkspace),
      reversedDevices
    )
    expect(writtenReversed.projects[0].deviceWorkspaces[0].deviceName).toBe('10.0.0.2')
  })
})
