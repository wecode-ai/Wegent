// @vitest-environment node

import type { WeworkWorkspaceRuntimePort } from '@wegent/collaboration'
import { describe, expect, test, vi } from 'vitest'

import {
  canonicalCloudTaskPort,
  registeredCloudDeviceId,
} from '@/api/hybrid/canonicalCloudTaskPort'
import { prepareIssueRuntimeTask } from '@/features/todo/prepareIssueRuntimeTask'
import { createCloudProjectTaskRuntimeApi } from './projectTaskTracking'

describe('project task runtime binding', () => {
  test('keeps a launch on its bound device and resolves stale desktop aliases on a later turn', async () => {
    const identity = vi
      .fn()
      .mockResolvedValueOnce({ backendDeviceId: 'app-record-42' })
      .mockResolvedValue({ backendDeviceId: 'app-record-43' })
    const unbindTask = vi.fn()
    const port = canonicalCloudTaskPort(
      { bindTask: vi.fn(), unbindTask } as unknown as WeworkWorkspaceRuntimePort,
      identity,
      async () => null
    )
    const address = { deviceId: 'local-device', taskId: 'task' }
    const prepared = await prepareIssueRuntimeTask({
      port,
      address,
      issueId: 'issue',
      title: 'Task',
    })
    await expect(
      registeredCloudDeviceId(address.deviceId, identity, prepared.executionDeviceId)
    ).resolves.toBe('app-record-42')
    await prepared.rollback()
    expect(unbindTask).toHaveBeenCalledWith('issue', { ...address, deviceId: 'app-record-42' })
    expect(identity).toHaveBeenCalledTimes(1)
    await expect(registeredCloudDeviceId(address.deviceId, identity, 'local-device')).resolves.toBe(
      'app-record-43'
    )
  })
  test('preserves the assigned Team through the cloud runtime binding port', async () => {
    const bindTask = vi.fn().mockResolvedValue(undefined)
    const api = createCloudProjectTaskRuntimeApi({
      bindTask,
    } as unknown as WeworkWorkspaceRuntimePort)
    await api.bindTask(
      'ISSUE-1',
      {
        deviceId: 'local-device',
        taskId: 'runtime-team',
        runtimeHandle: { wegentTeam: { id: 1880 } },
      },
      'Team task'
    )
    expect(bindTask).toHaveBeenCalledWith(
      'ISSUE-1',
      {
        deviceId: 'local-device',
        taskId: 'runtime-team',
        wegentTeamId: 1880,
      },
      'Team task'
    )
  })
  test('maps the runtime model identity into the shared task binding and tracking contract', async () => {
    const bindTask = vi.fn().mockResolvedValue(undefined)
    const trackProjectTask = vi.fn().mockResolvedValue({ issue: {} })
    const port = { bindTask, trackProjectTask } as unknown as WeworkWorkspaceRuntimePort
    const api = createCloudProjectTaskRuntimeApi(port)
    const modelSelection = {
      modelName: 'deepseek-v4-pro-responses',
      modelType: 'public' as const,
      options: { reasoning: 'high' },
    }
    const task = {
      deviceId: 'remote-device',
      taskId: 'runtime-model-task',
      runtimeHandle: { modelSelection },
    }
    const sharedTask = {
      deviceId: task.deviceId,
      taskId: task.taskId,
      modelSelection,
    }

    await api.bindTask('ISSUE-1', task, 'Task')
    await api.trackProjectTask('project-1', task, 'Task', 'Description')

    expect(bindTask).toHaveBeenCalledWith('ISSUE-1', sharedTask, 'Task')
    expect(trackProjectTask).toHaveBeenCalledWith('project-1', sharedTask, 'Task', 'Description')
  })
})
