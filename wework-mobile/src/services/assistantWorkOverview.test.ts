import { expect, it, vi } from 'vitest'
import { loadAssistantWorkOverview, projectAssistantWork } from './assistantWorkOverview'
import {
  loadAssistantReport,
  projectReport,
  reportConversation,
  reportIssue,
} from './assistantReport'
import { reportSource } from '../../../wework/src/features/todo/standInReportModel'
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

it('isolates report work by owner, device and role, using only account-approved connection data', () => {
  const assistant = { id: 'editor', ownerId: 7, deviceId: 'pc', name: '编辑' }
  const task = (taskId: string, origin: Record<string, unknown> = {}): RuntimeTaskSummary => ({
    taskId,
    title: 'Internal title',
    runtime: 'codex',
    workspacePath: '/repo',
    status: 'done',
    runtimeHandle: {
      origin: {
        initiatedBy: 'stand_in',
        type: 'stand_in_task',
        standInId: 'editor',
        userId: 7,
        ...origin,
      },
    },
  })
  const tasks = [
    task('wrong-role', { standInId: 'writer' }),
    task('wrong-device', { deviceId: 'old' }),
    task('wrong-owner', { userId: 8 }),
    task('private', { type: 'stand_in_schedule', memoryReview: true }),
    task('child', { roleDelegation: {} }),
    task('hidden', { inboxWorkId: 'unlisted' }),
    task('visible'),
    task('connection'),
    task('listed', { inboxWorkId: 'mail' }),
    task('issue', { type: 'issue_dispatch', loopItemId: '123', projectStore: 'independent' }),
  ]
  const items = projectReport(assistant, {
    deviceId: 'pc',
    work: {
      projects: [],
      chats: [
        {
          tasks,
          deviceId: 'pc',
          deviceName: 'PC',
          deviceStatus: 'online',
          available: true,
          workspacePath: '/repo',
        },
      ],
      totalTasks: tasks.length,
    },
    inbox: {
      sourceErrors: [],
      items: [
        {
          id: 'inbox-id',
          roleId: 'editor',
          taskId: 'connection',
          title: 'Approved title',
          source: { name: 'Mail', providerId: '@wegent/dsh-connection-runtime/email' },
          status: 'pending',
          updatedAt: '2026-12-01T12:00:00Z',
          messageCount: 1,
        },
        ...['listed', 'wrong-owner', 'wrong-device', 'wrong-role', 'unlisted'].map(taskId => ({
          id: taskId,
          taskId,
          roleId: assistant.id,
          title: 'Approved title',
          status: 'sent' as const,
          updatedAt: '2026-12-01T12:00:00Z',
          messageCount: 1,
          task: { ...task(taskId), title: 'Approved task', workspacePath: '/checkout' },
        })),
      ],
    },
  })
  expect(items.map(item => item.address.taskId)).toEqual([
    'visible',
    'issue',
    'connection',
    'listed',
    'unlisted',
  ])
  expect(items[0].workspace.tasks).toHaveLength(0)
  expect(reportIssue(items[1])).toEqual({ id: '123' })
  expect(items[2].task.title).toBe('Approved title')
  expect(reportSource(items[2])).toBe('email')
  expect(reportConversation(items[3], 'PC')).toMatchObject({
    title: 'Approved task',
    sourceWorkspacePath: '/repo',
    address: { workspacePath: '/checkout' },
  })
  expect(reportConversation(items[4], 'PC')).toMatchObject({
    sourceWorkspacePath: '/checkout',
    unlistedInboxTask: { ownerId: 7, roleId: 'editor' },
  })
  const previous = projectReport(assistant, {
    deviceId: 'previous',
    work: {
      projects: [],
      chats: [
        {
          deviceId: 'previous',
          deviceName: 'Old PC',
          deviceStatus: 'online',
          available: true,
          workspacePath: '/repo',
          tasks,
        },
      ],
      totalTasks: tasks.length,
    },
  })
  expect(previous.map(item => item.address.taskId)).toEqual(['issue'])
})

it('shows current work before earlier devices finish and preserves it when a prior host fails', async () => {
  const api = {
    assistantRuntimeWork: vi
      .fn()
      .mockResolvedValueOnce({
        projects: [],
        totalTasks: 1,
        chats: [
          {
            deviceId: 'pc',
            workspacePath: '/',
            available: true,
            tasks: [
              {
                taskId: 'keep',
                runtime: 'codex',
                workspacePath: '/',
                title: 'Keep',
                runtimeHandle: {
                  origin: {
                    type: 'stand_in_task',
                    initiatedBy: 'stand_in',
                    standInId: 'editor',
                    userId: 7,
                  },
                },
              },
            ],
          },
        ],
      })
      .mockRejectedValueOnce(new Error('Old PC failed')),
    assistantInbox: vi.fn().mockResolvedValue({ items: [], sourceErrors: [] }),
  }
  const early = vi.fn()
  const devices = ['pc', 'old', 'mobile-local:phone'].map((id, i): DeviceInfo => ({
    device_id: id,
    id: i,
    name: id,
    status: 'online',
    device_type: 'cloud',
    bind_shell: 'claudecode',
  }))
  const result = await loadAssistantReport(
    api,
    {
      id: 'editor',
      deviceId: 'pc',
      ownerId: 7,
      name: '编辑',
      settings: {
        prompt: '',
        enabled: true,
        previousExecutionDevices: ['pc', 'old', 'old', 'mobile-local:phone'],
      },
    },
    devices,
    new AbortController().signal,
    early
  )
  expect(early.mock.calls[0][0].items[0].address.taskId).toBe('keep')
  expect(api.assistantRuntimeWork.mock.calls.map(([id]) => id)).toEqual(['pc', 'old'])
  expect(api.assistantInbox).toHaveBeenCalledTimes(1)
  expect(result.failure).toEqual(new Error('Old PC failed'))
  expect(result.items[0].address.taskId).toBe('keep')
})
