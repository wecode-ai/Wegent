// @vitest-environment node

import type { DeviceInfo, ProjectWithTasks, RuntimeDeviceWorkspace } from '@/types/api'
import type { WorkspaceTarget } from '@/types/workspace-files'
import { describe, expect, test, vi } from 'vitest'
import {
  getLocalRuntimeSourceIdentity,
  qualifyLocalRuntimeSource,
} from './local-runtime-sidebar-identity'
import {
  createLocalFileWorkspaceTarget,
  getRuntimeWorkProjectRoots,
  resolveProjectRuntimeWorkspaceTarget,
  reuseRuntimeWorkProjectIndex,
  resolveRuntimeWorkspaceContext,
  resolveWorkspaceTarget,
} from './workspace-target'

test('workspace roots follow inventory changes but survive task-only updates', () => {
  const inventory = (workspacePath: string) => ({
    projects: [
      {
        project: { id: 0, key: 'local', name: 'Local' },
        deviceWorkspaces: [{ deviceId: 'local', available: true, workspacePath, tasks: [] }],
      },
    ],
    chats: [],
    totalTasks: 0,
  })
  const first = inventory('/repo/')
  const roots = getRuntimeWorkProjectRoots(first, 0)
  expect(roots).toEqual(['/repo'])
  const next = inventory('/repo/')
  reuseRuntimeWorkProjectIndex(first, next)
  expect(getRuntimeWorkProjectRoots(next, 0)).toBe(roots)
  expect(getRuntimeWorkProjectRoots(inventory('/new'), 0)).toEqual(['/new'])
})

test('local workspace identity survives projection only for the original device and host', () => {
  const identity = {
    deviceId: 'local',
    runtimeInstanceId: 'native',
    provenance: 'local-ipc',
  } as const
  const workspace = { deviceId: 'local', available: true, workspacePath: '/repo', tasks: [] }
  const local = qualifyLocalRuntimeSource(workspace, identity)
  const project = { id: 0, key: 'repo', name: 'Repo' }
  const targetIdentity = (candidate: RuntimeDeviceWorkspace) => {
    const target = resolveProjectRuntimeWorkspaceTarget({
      currentProject: { ...project, tasks: [] },
      runtimeWork: {
        projects: [{ project, deviceWorkspaces: [candidate] }],
        chats: [],
        totalTasks: 0,
      },
    })
    return target && getLocalRuntimeSourceIdentity(target)
  }
  expect(targetIdentity(local)).toEqual(identity)
  expect(targetIdentity(workspace)).toBeUndefined()
  expect(targetIdentity({ ...local, deviceId: 'another' })).toBeUndefined()
  expect(targetIdentity({ ...local, remoteHostId: 'remote' })).toBeUndefined()
  expect(targetIdentity({ ...local, workspaceSource: 'remote' })).toBeUndefined()
})

function createApi() {
  return {
    getProjectWorkspaceRoot: vi.fn().mockResolvedValue('/workspace/projects'),
  }
}

describe('resolveWorkspaceTarget', () => {
  const localDevices: DeviceInfo[] = [
    {
      id: 1,
      device_id: 'fixture-local',
      name: 'Fixture',
      status: 'online',
      is_default: true,
      device_type: 'local',
    },
  ]
  const root: WorkspaceTarget = {
    deviceId: 'fixture-local',
    path: '/fixture/repo',
    source: 'runtime',
    workspaceSource: 'local',
  }
  test('requires a complete UNC root when resolving an absolute Windows file', () => {
    expect(createLocalFileWorkspaceTarget(String.raw`\\report.md`, localDevices)).toBeNull()
    expect(
      createLocalFileWorkspaceTarget(String.raw`\\server\share\report.md`, localDevices, {
        pathStyleSource: 'C:/workspace',
      })?.path
    ).toBe('//server/share')
  })

  test('does not confuse path prefixes, other devices, or remote filesystem roots', () => {
    expect(
      createLocalFileWorkspaceTarget('/fixture/repository/src/a.ts', localDevices, {
        workspaceTargets: [
          root,
          { ...root, path: '/fixture', deviceId: 'other-device' },
          { ...root, path: '/fixture', workspaceSource: 'remote' },
        ],
      })?.path
    ).toBe('/fixture/repository/src')
    expect(
      createLocalFileWorkspaceTarget('/fixture/repo/../external/a.ts', localDevices, {
        workspaceTargets: [root],
      })?.path
    ).toBe('/fixture/external')
  })

  test('matches Windows roots case-insensitively without rewriting their identity', () => {
    const windowsRoot = { ...root, path: 'C:\\Fixture\\Repo' }
    expect(
      createLocalFileWorkspaceTarget('c:\\fixture\\repo\\src\\a.ts', localDevices, {
        workspaceTargets: [windowsRoot],
      })
    ).toEqual(windowsRoot)
  })

  test('creates a local file target with the real local device id', () => {
    expect(
      createLocalFileWorkspaceTarget('/Users/me/.agents/skills/gmail/SKILL.md', [
        {
          id: 1,
          device_id: 'device-local-real',
          name: 'Local Mac',
          status: 'online',
          is_default: true,
          device_type: 'local',
        },
      ])
    ).toEqual({
      deviceId: 'device-local-real',
      path: '/Users/me/.agents/skills/gmail',
      source: 'runtime',
      workspaceSource: 'local',
    })
  })

  test('rejects relative local file paths', () => {
    expect(createLocalFileWorkspaceTarget('skills/gmail/SKILL.md', [])).toBeNull()
  })

  test('creates a local file target for Windows drive-letter absolute paths', () => {
    const devices = [
      {
        id: 1,
        device_id: 'device-local-real',
        name: 'Local Windows',
        status: 'online' as const,
        is_default: true,
        device_type: 'local' as const,
      },
    ]

    expect(createLocalFileWorkspaceTarget('C:\\projects\\example-app\\wegent', devices)).toEqual({
      deviceId: 'device-local-real',
      path: 'C:/projects/example-app',
      source: 'runtime',
      workspaceSource: 'local',
    })
  })

  test('resolves relative git project paths under the executor workspace root', async () => {
    const project: ProjectWithTasks = {
      id: 12,
      name: 'Wegent',
      tasks: [],
      config: {
        mode: 'workspace',
        execution: { targetType: 'local', deviceId: 'device-b' },
        workspace: { source: 'git', checkoutPath: 'projects/abc/Wegent' },
      },
    }

    await expect(
      resolveWorkspaceTarget({
        currentProject: project,
        api: createApi(),
      })
    ).resolves.toEqual({
      deviceId: 'device-b',
      path: '/workspace/projects/abc/Wegent',
      source: 'project',
    })
  })

  test('keeps absolute POSIX, Windows drive, and UNC git project paths without querying workspace root', async () => {
    for (const checkoutPath of [
      '/Users/dev/wegent-repo',
      '///home/repo',
      '//home',
      String.raw`C:\Users\dev\wegent-windows-repo`,
      'D:/work/wegent-windows-repo',
      String.raw`\\server\share\wegent-windows-repo`,
      '//server/share/wegent-windows-repo',
    ]) {
      const api = createApi()
      const project: ProjectWithTasks = {
        id: 13,
        name: 'Absolute Repo',
        tasks: [],
        config: {
          mode: 'workspace',
          execution: { targetType: 'local', deviceId: 'app-record-42' },
          workspace: { source: 'git', checkoutPath },
        },
      }

      await expect(
        resolveWorkspaceTarget({
          currentProject: project,
          api,
        })
      ).resolves.toEqual({
        deviceId: 'app-record-42',
        path: checkoutPath,
        source: 'project',
      })
      expect(api.getProjectWorkspaceRoot).not.toHaveBeenCalled()
    }
  })

  test('resolves runtime task project and workspace from runtime work', () => {
    const project: ProjectWithTasks = {
      id: 12,
      name: 'Wegent',
      tasks: [],
      config: {
        mode: 'workspace',
        execution: { targetType: 'local', deviceId: 'device-b' },
      },
    }

    expect(
      resolveRuntimeWorkspaceContext({
        currentRuntimeTask: {
          deviceId: 'device-b',
          workspacePath: '/workspace/project-alpha',
          taskId: 'runtime-1',
        },
        projects: [project],
        runtimeWork: {
          projects: [
            {
              project: { id: 12, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  deviceId: 'device-b',
                  workspacePath: '/workspace/project-alpha',
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-1',
                      workspacePath: '/workspace/worktrees/8/project-alpha',
                      title: 'Runtime task',
                      runtime: 'codex',
                    },
                  ],
                },
              ],
            },
          ],
          chats: [],
          totalTasks: 1,
        },
      })
    ).toEqual({
      project,
      workspaceTarget: {
        deviceId: 'device-b',
        path: '/workspace/worktrees/8/project-alpha',
        source: 'runtime',
        taskId: 'runtime-1',
      },
    })
  })

  test.each([undefined, 'thread'])('guards queued worktrees (thread %s)', threadId => {
    const project: ProjectWithTasks = {
      id: 12,
      name: 'Wegent',
      tasks: [],
    }

    expect(
      resolveRuntimeWorkspaceContext({
        currentRuntimeTask: {
          deviceId: 'device-b',
          workspacePath: '/workspace/worktrees/runtime-1/project-alpha',
          taskId: 'runtime-1',
        },
        projects: [project],
        runtimeWork: {
          projects: [
            {
              project: { id: 12, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  deviceId: 'device-b',
                  workspacePath: '/workspace/project-alpha',
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-1',
                      workspacePath: '/workspace/worktrees/runtime-1/project-alpha',
                      workspaceKind: 'workspace',
                      title: 'Queued Worktree task',
                      threadId,
                      runtime: 'codex',
                      status: 'queued',
                    },
                  ],
                },
              ],
            },
          ],
          chats: [],
          totalTasks: 1,
        },
      })
    ).toEqual({
      project,
      workspaceTarget: threadId
        ? {
            deviceId: 'device-b',
            path: '/workspace/worktrees/runtime-1/project-alpha',
            source: 'runtime',
            taskId: 'runtime-1',
          }
        : null,
    })
  })

  test('does not use an unprojected Worktree task path as a workspace target', () => {
    expect(
      resolveRuntimeWorkspaceContext({
        currentRuntimeTask: {
          deviceId: 'device-b',
          workspacePath: '/workspace/worktrees/runtime-1/project-alpha',
          workspaceKind: 'worktree',
          taskId: 'runtime-1',
        },
        projects: [],
        runtimeWork: {
          projects: [],
          chats: [],
          totalTasks: 0,
        },
      })
    ).toBeNull()
  })

  test('uses the final remote Worktree path for historical task tools', () => {
    const project: ProjectWithTasks = {
      id: 12,
      name: 'Wegent',
      tasks: [],
    }

    expect(
      resolveRuntimeWorkspaceContext({
        currentRuntimeTask: {
          deviceId: 'logical-cloud-device',
          workspacePath: '/executor/worktrees/runtime-1/project-alpha',
          taskId: 'runtime-1',
        },
        projects: [project],
        runtimeWork: {
          projects: [
            {
              project: { id: 12, name: 'Wegent' },
              deviceWorkspaces: [
                {
                  id: 22,
                  deviceId: 'logical-cloud-device',
                  remoteHostId: 'runtime-cloud-device',
                  workspacePath: '/executor/worktrees/runtime-1/project-alpha',
                  workspaceSource: 'remote',
                  workspaceKind: 'worktree',
                  worktreeId: 'runtime-1',
                  available: true,
                  tasks: [
                    {
                      taskId: 'runtime-1',
                      workspacePath: '/executor/worktrees/runtime-1/project-alpha',
                      workspaceKind: 'worktree',
                      worktreeId: 'runtime-1',
                      title: 'Runtime task',
                      runtime: 'codex',
                    },
                  ],
                },
              ],
            },
          ],
          chats: [],
          totalTasks: 1,
        },
      })
    ).toEqual({
      project,
      workspaceTarget: {
        deviceId: 'runtime-cloud-device',
        path: '/executor/worktrees/runtime-1/project-alpha',
        source: 'runtime',
        taskId: 'runtime-1',
        workspaceSource: 'remote',
      },
    })
  })
})
