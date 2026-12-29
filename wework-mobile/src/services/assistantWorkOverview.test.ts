import { expect, it, vi } from 'vitest'
import { loadAssistantWorkOverview, projectAssistantWork } from './assistantWorkOverview'
import type { DeviceInfo, RuntimeDeviceWorkspace, RuntimeTaskSummary } from '@/types/runtime'

it('uses the owned inbox projection once and excludes other owners and unauthorized DingTalk work', () => {
  const assistant = { id: '@primary', ownerId: 7, deviceId: 'desktop', name: '助理' }
  const task = (taskId: string, origin: Record<string, unknown> = {}): RuntimeTaskSummary => ({
    taskId,
    title: 'Runtime title',
    runtime: 'codex',
    workspacePath: '/repo',
    status: 'running',
    runtimeHandle: {
      origin: { initiatedBy: 'stand_in', standInId: '@primary', userId: 7, ...origin },
    },
  })
  const workspace: RuntimeDeviceWorkspace = {
    deviceId: 'desktop',
    deviceName: 'Desktop',
    deviceStatus: 'online',
    available: true,
    workspacePath: '/repo',
    tasks: [
      task('same'),
      task('other-owner', { userId: 9 }),
      task('unlisted-source', { type: 'dingtalk_work' }),
    ],
  }
  const rows = projectAssistantWork(
    [assistant],
    {
      work: {
        projects: [
          {
            project: { key: 'source', name: 'Source', stateDeviceId: 'owner' },
            deviceWorkspaces: [workspace],
          },
        ],
        chats: [],
        totalTasks: workspace.tasks.length,
      },
      inbox: {
        items: [
          {
            taskId: 'same',
            roleId: '@primary',
            title: 'Owned inbox title',
            status: 'sending',
            updatedAt: '2026-12-01T00:00:00Z',
            messageCount: 1,
            task: {
              ...task('same'),
              workspacePath: '/checkout',
              interactionStatus: 'waitingForUserInput',
            },
          },
        ],
        sourceErrors: [],
      },
    },
    'Desktop'
  )
  expect(rows).toHaveLength(1)
  expect(rows[0]!.item.unlistedInboxTask).toBeUndefined()
  expect(rows[0]).toMatchObject({
    state: 'waiting',
    item: {
      title: 'Owned inbox title',
      address: { deviceId: 'desktop', taskId: 'same', workspacePath: '/checkout' },
      projectKey: 'source',
      projectStateDeviceId: 'owner',
      sourceWorkspacePath: '/repo',
    },
  })
})

it.each(['missing task', 'failed list', 'listed standalone'])(
  'keeps the inbox task address without inferring project metadata (%s)',
  scenario => {
    const assistant = { id: '@primary', ownerId: 7, deviceId: 'desktop', name: '助理' }
    const task = {
      taskId: 'inbox-task',
      title: 'Task',
      runtime: 'codex' as const,
      workspacePath: '/checkout',
    }
    const chats: RuntimeDeviceWorkspace[] =
      scenario === 'listed standalone'
        ? [
            {
              deviceId: 'desktop',
              deviceName: 'Desktop',
              deviceStatus: 'online',
              available: true,
              workspacePath: '/repo',
              tasks: [task],
            },
          ]
        : []
    const [row] = projectAssistantWork(
      [assistant],
      {
        work:
          scenario === 'failed list'
            ? undefined
            : { projects: [], chats, totalTasks: chats.length },
        inbox: {
          items: [
            {
              taskId: 'inbox-task',
              roleId: assistant.id,
              title: 'Inbox title',
              status: 'sending',
              updatedAt: '2026-12-01T00:00:00Z',
              messageCount: 1,
              source: { name: 'Source label' },
              task,
            },
          ],
          sourceErrors: [],
        },
      },
      'Desktop'
    )
    expect(row!.item.address).toMatchObject({
      deviceId: 'desktop',
      taskId: 'inbox-task',
      workspacePath: '/checkout',
    })
    expect(row!.item.projectKey).toBeUndefined()
    expect(row!.item.projectStateDeviceId).toBeUndefined()
    if (scenario === 'listed standalone') {
      expect(row!.item.sourceWorkspacePath).toBe('/repo')
      expect(row!.item.unlistedInboxTask).toBeUndefined()
    } else {
      expect(row!.item.unlistedInboxTask).toEqual({ ownerId: 7, roleId: assistant.id })
    }
  }
)

it('skips offline devices and keeps completed work when the online device inbox fails', async () => {
  const online = { id: '@primary', ownerId: 7, deviceId: 'online', name: '默认助理' }
  const offline = { ...online, id: 'role', deviceId: 'offline' }
  const device = (device_id: string, status: DeviceInfo['status']): DeviceInfo => ({
    id: status === 'online' ? 1 : 2,
    device_id,
    status,
    name: device_id,
    device_type: 'cloud',
    bind_shell: 'claudecode',
  })
  const api = {
    assistantRuntimeWork: vi.fn().mockResolvedValue({
      projects: [],
      totalTasks: 1,
      chats: [
        {
          deviceId: 'online',
          deviceName: 'online',
          workspacePath: '/repo',
          tasks: [
            {
              taskId: 'finished',
              title: '已完成的工作',
              runtime: 'codex',
              workspacePath: '/repo',
              status: 'completed',
              runtimeHandle: { origin: { userId: 7, initiatedBy: 'stand_in' } },
            },
          ],
        },
      ],
    }),
    assistantInbox: vi.fn().mockRejectedValue(new Error('Inbox unavailable')),
    assistantProposal: vi.fn().mockResolvedValue(null),
  }

  const snapshot = await loadAssistantWorkOverview(
    api,
    [online, offline],
    [device('online', 'online'), device('offline', 'offline')]
  )

  expect(api.assistantRuntimeWork.mock.calls).toEqual([['online', 'online']])
  expect(api.assistantInbox.mock.calls).toEqual([[7, 'online']])
  expect(api.assistantProposal.mock.calls).toEqual([[7, 'online', undefined]])
  expect(snapshot.rows.map(row => row.state)).toEqual(['completed'])
  expect([...snapshot.incomplete]).toEqual([online])
})
