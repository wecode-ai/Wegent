import { describe, expect, it } from 'vitest'

import type { RuntimeWorkListResponse } from '@/types/runtime'
import { assistantConversationItem } from './mobileAssistant'
import { runtimeTaskKey } from './runtimeTaskLifecycle'
import {
  flattenConversations,
  indexConversations,
  mergeRuntimeWorkForDevices,
  resolveWorkspaceSelection,
  runtimeWorkContainsTask,
  runtimeWorkForDevices,
  taskAddress,
  withInboxWorkspace,
  withRuntimeTaskModelSelection,
} from './work'

describe('flattenConversations', () => {
  it('preserves thread routing and the authoritative task model when constructing conversation addresses', () => {
    const workspace = projectWork('device', 'task').projects[0].deviceWorkspaces[0]
    const modelSelection = {
      modelName: 'gpt-6.1-sol',
      modelType: 'runtime' as const,
      options: { reasoning: 'xhigh' },
    }
    const updated = withRuntimeTaskModelSelection(
      { projects: [], chats: [workspace], totalTasks: 1 },
      { deviceId: 'device', taskId: 'task' },
      modelSelection
    )
    const task = updated.chats[0].tasks[0]
    task.threadId = 'native-thread'
    task.runtimeHandle = { modelProviderRouting: 'thread', modelSelection: { modelName: 'stale' } }
    const [conversation] = flattenConversations(updated)
    expect(conversation.pinThreadId).toBe('native-thread')
    expect(conversation.address).toMatchObject({
      threadId: 'native-thread',
      runtimeHandle: { modelProviderRouting: 'thread', modelSelection },
    })
    expect(workspace.tasks[0]).not.toHaveProperty('modelSelection')
  })
  it('preserves worktree identity from both task and workspace ownership', () => {
    const workspace = projectWork('device', 'task').projects[0].deviceWorkspaces[0]
    expect(
      taskAddress({ ...workspace, worktreeId: 'group-tree' }, workspace.tasks[0]).worktreeId
    ).toBe('group-tree')
    expect(
      taskAddress(
        { ...workspace, worktreeId: 'group-tree' },
        { ...workspace.tasks[0], worktreeId: 'task-tree' }
      ).worktreeId
    ).toBe('task-tree')
  })
  it('combines project and standalone chats in update order', () => {
    const work: RuntimeWorkListResponse = {
      totalTasks: 2,
      projects: [
        {
          project: { key: 'p1', name: 'Wegent' },
          deviceWorkspaces: [
            {
              deviceId: 'cloud-1',
              deviceName: 'Cloud Mac',
              deviceStatus: 'online',
              available: true,
              workspacePath: '/work/wegent',
              tasks: [
                {
                  taskId: 'old',
                  title: '旧会话',
                  runtime: 'codex',
                  workspacePath: '/work/wegent',
                  updatedAt: '2026-08-29T10:00:00Z',
                },
              ],
            },
          ],
        },
      ],
      chats: [
        {
          deviceId: 'cloud-1',
          deviceName: 'Cloud Mac',
          deviceStatus: 'online',
          available: true,
          workspacePath: 'chat://cloud-1',
          workspaceKind: 'chat',
          tasks: [
            {
              taskId: 'new',
              title: '新会话',
              runtime: 'codex',
              workspacePath: 'chat://cloud-1',
              updatedAt: '2026-08-30T10:00:00Z',
            },
          ],
        },
      ],
    }

    const result = flattenConversations(work)

    expect(result.map(item => item.address.taskId)).toEqual(['new', 'old'])
    expect(result[1]?.projectName).toBe('Wegent')
    expect(result[1]?.sourceWorkspacePath).toBe('/work/wegent')
  })

  it('uses the lifecycle projection instead of a stale work running flag', () => {
    const work: RuntimeWorkListResponse = {
      totalTasks: 1,
      projects: [],
      chats: [
        {
          deviceId: 'cloud-1',
          deviceName: 'Cloud Mac',
          deviceStatus: 'online',
          available: true,
          workspacePath: 'chat://cloud-1',
          tasks: [
            {
              taskId: 'task-1',
              title: '已完成会话',
              runtime: 'codex',
              workspacePath: 'chat://cloud-1',
              running: true,
            },
          ],
        },
      ],
    }
    const address = { deviceId: 'cloud-1', taskId: 'task-1' }

    const result = flattenConversations(work, new Map([[runtimeTaskKey(address), false]]))

    expect(result[0]?.running).toBe(false)
  })

  it('resolves an address-only inbox task but rejects conflicting ownership and stale rows', () => {
    const work = projectWork('desktop', 'task')
    const workspace = work.projects[0].deviceWorkspaces[0]
    workspace.tasks[0].runtimeHandle = {
      origin: { userId: 7, standInId: 'assistant', deviceId: 'desktop' },
    }
    const { tasks } = indexConversations(work)
    const identity = { ownerId: 7, roleId: 'assistant' }
    const row = assistantConversationItem(
      { deviceId: 'desktop', taskId: 'task' },
      'Task',
      'Desktop'
    )
    const item = withInboxWorkspace(row, undefined, identity.ownerId, identity.roleId)!
    expect(withInboxWorkspace(row, tasks, 8, identity.roleId)).toBeNull()
    expect(withInboxWorkspace(row, tasks, identity.ownerId, 'other')).toBeNull()
    expect(resolveWorkspaceSelection({ conversation: item }, tasks)?.project).toBe(
      work.projects[0].project
    )
    for (const conversation of [
      { ...item, address: { ...item.address, deviceId: 'other' } },
      { ...item, unlistedInboxTask: { ...identity, ownerId: 8 } },
      { ...item, unlistedInboxTask: { ...identity, roleId: 'other' } },
      { ...item, projectKey: 'other' },
      { ...item, projectStateDeviceId: 'other' },
      { ...item, sourceWorkspacePath: '/other' },
      withInboxWorkspace(
        row,
        indexConversations({ ...work, projects: [], chats: [workspace] }).tasks,
        identity.ownerId,
        identity.roleId
      )!,
    ]) {
      expect(resolveWorkspaceSelection({ conversation }, tasks)).toBeNull()
    }
  })

  it('matches task identity by both device and task id', () => {
    const work: RuntimeWorkListResponse = {
      totalTasks: 1,
      projects: [],
      chats: [
        {
          deviceId: 'cloud-1',
          deviceName: 'Cloud Mac',
          deviceStatus: 'online',
          available: true,
          workspacePath: 'chat://cloud-1',
          tasks: [
            {
              taskId: 'task-1',
              title: '会话',
              runtime: 'codex',
              workspacePath: 'chat://cloud-1',
            },
          ],
        },
      ],
    }

    expect(runtimeWorkContainsTask(work, { deviceId: 'cloud-1', taskId: 'task-1' })).toBe(true)
    expect(runtimeWorkContainsTask(work, { deviceId: 'cloud-2', taskId: 'task-1' })).toBe(false)
  })
})

describe('mergeRuntimeWorkForDevices', () => {
  it('keeps same-key projects on different state owners isolated', () => {
    const result = mergeRuntimeWorkForDevices(
      {
        'device-1': projectWork('device-1', 'task-1'),
        'device-2': projectWork('device-2', 'task-2'),
      },
      ['device-1', 'device-2']
    )

    expect(result.projects).toHaveLength(2)
    expect(
      result.projects.map(group => [
        group.project.stateDeviceId,
        group.deviceWorkspaces[0]?.deviceId,
      ])
    ).toEqual([
      ['device-1', 'device-1'],
      ['device-2', 'device-2'],
    ])
    expect(result.totalTasks).toBe(2)
  })
})

describe('runtimeWorkForDevices', () => {
  it('removes cached work owned by unsupported devices', () => {
    const result = runtimeWorkForDevices(
      {
        claudecode: projectWork('claudecode', 'task-1'),
        openclaw: projectWork('openclaw', 'task-2'),
      },
      ['claudecode']
    )

    expect(Object.keys(result)).toEqual(['claudecode'])
  })
})

function projectWork(deviceId: string, taskId: string): RuntimeWorkListResponse {
  return {
    projects: [
      {
        project: { key: 'shared-project', name: 'Wegent' },
        deviceWorkspaces: [
          {
            deviceId,
            deviceName: deviceId,
            deviceStatus: 'online',
            available: true,
            workspacePath: `/work/${deviceId}`,
            tasks: [
              { taskId, title: taskId, runtime: 'codex', workspacePath: `/work/${deviceId}` },
            ],
          },
        ],
      },
    ],
    chats: [],
    totalTasks: 1,
  }
}
