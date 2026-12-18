// @vitest-environment node

import { runtimeProjectUiId } from '@/lib/runtime-project'
import type { RuntimeWorkListResponse } from '@/types/api'
import { describe, expect, test } from 'vitest'
import {
  resolveRuntimeTaskWorkspaceBinding,
  resolveRuntimeTaskWorkspaceDeviceId,
  runtimeTaskProjectUiId,
} from './runtime-task-workspace-binding'

const runtimeWork: RuntimeWorkListResponse = {
  projects: [
    {
      project: {
        key: 'backend:91',
        id: 91,
        name: '中心项目',
      },
      deviceWorkspaces: [
        {
          id: 191,
          projectId: 91,
          deviceId: 'cloud-route',
          available: true,
          workspacePath: '/srv/backend',
          tasks: [],
        },
      ],
    },
    {
      project: {
        key: 'remote:docs',
        name: '文档',
        source: 'remote_project',
        stateDeviceId: 'state-device',
        roots: [{ kind: 'local', path: '/srv/docs' }],
      },
      deviceWorkspaces: [
        {
          id: null,
          projectId: null,
          deviceId: 'state-device',
          remoteHostId: 'cloud-executor',
          workspaceSource: 'remote',
          available: true,
          workspacePath: '/srv/docs',
          tasks: [],
        },
      ],
    },
  ],
  chats: [],
  totalTasks: 0,
}

describe('runtime task workspace binding', () => {
  test('builds a device project binding without persisting workspacePath', () => {
    const projectUiId = runtimeProjectUiId(runtimeWork.projects[1].project)

    expect(resolveRuntimeTaskWorkspaceBinding({ runtimeWork, projectUiId })).toEqual({
      deviceId: 'cloud-executor',
      runtimeProjectKey: 'remote:docs',
      runtimeProjectName: '文档',
      runtimeWorkspaceRoots: ['/srv/docs'],
    })
  })

  test('resolves the UI project from either stable binding', () => {
    expect(
      runtimeTaskProjectUiId(runtimeWork, {
        runtime: 'codex',
        message: 'backend',
        projectId: 91,
        deviceWorkspaceId: 191,
      })
    ).toBe(91)
    expect(
      runtimeTaskProjectUiId(runtimeWork, {
        runtime: 'codex',
        message: 'device',
        deviceId: 'cloud-executor',
        runtimeProjectKey: 'remote:docs',
      })
    ).toBe(runtimeProjectUiId(runtimeWork.projects[1].project))
    expect(
      runtimeTaskProjectUiId(runtimeWork, {
        runtime: 'codex',
        message: 'prepared environment',
        deviceId: 'cloud-executor',
        workspacePath: '/srv/docs/',
      })
    ).toBe(runtimeProjectUiId(runtimeWork.projects[1].project))
  })

  test('resolves the selected execution device for multi-device backend projects', () => {
    const multiDeviceWork: RuntimeWorkListResponse = {
      ...runtimeWork,
      projects: [
        {
          project: {
            key: 'backend:92',
            id: 92,
            name: '多设备项目',
          },
          deviceWorkspaces: [
            {
              id: 201,
              projectId: 92,
              deviceId: 'device-a',
              available: true,
              workspacePath: '/work/a',
              tasks: [],
            },
            {
              id: 202,
              projectId: 92,
              deviceId: 'device-b',
              available: true,
              workspacePath: '/work/b',
              tasks: [],
            },
          ],
        },
        ...runtimeWork.projects,
      ],
    }

    expect(
      resolveRuntimeTaskWorkspaceBinding({
        runtimeWork: multiDeviceWork,
        projectUiId: 92,
        deviceWorkspaceId: 202,
      })
    ).toEqual({
      projectId: 92,
      deviceWorkspaceId: 202,
    })
    expect(
      resolveRuntimeTaskWorkspaceDeviceId({
        runtimeWork: multiDeviceWork,
        projectUiId: 92,
        deviceWorkspaceId: 202,
      })
    ).toBe('device-b')
    expect(
      resolveRuntimeTaskWorkspaceDeviceId({
        runtimeWork,
        projectUiId: 91,
      })
    ).toBe('cloud-route')
    expect(
      resolveRuntimeTaskWorkspaceDeviceId({
        runtimeWork,
        projectUiId: runtimeProjectUiId(runtimeWork.projects[1].project),
      })
    ).toBe('cloud-executor')
  })
})
