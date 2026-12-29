import { describe, expect, it } from 'vitest'
import type { RuntimeTaskSummary, RuntimeWorkListResponse } from '@/types/runtime'
import { conversationPinTarget } from './conversationActions'
import { runtimeTaskKey } from './runtimeTaskLifecycle'
import { indexConversations } from './work'

const address = { deviceId: 'executor', taskId: 'task' }
function work(task: Partial<RuntimeTaskSummary> = {}): RuntimeWorkListResponse {
  return {
    projects: [
      {
        project: { id: 1, key: 'project', name: 'Project', stateDeviceId: 'state-owner' },
        deviceWorkspaces: [
          {
            deviceId: 'executor',
            deviceName: 'Executor',
            deviceStatus: 'online',
            available: true,
            workspacePath: '/repo',
            tasks: [
              { taskId: 'task', runtime: 'codex', title: 'Title', workspacePath: '/repo', ...task },
            ],
          },
        ],
      },
    ],
    chats: [],
    totalTasks: 1,
  }
}

function target(work: RuntimeWorkListResponse, selected = address) {
  return conversationPinTarget(indexConversations(work).tasks.get(runtimeTaskKey(selected))?.item)
}

describe('conversation pin identity follows PC cloud-device sidebar', () => {
  it('uses the explicit runtime thread and project state owner', () => {
    expect(target(work({ threadId: ' thread ', pinned: true }))).toEqual({
      deviceId: 'state-owner',
      threadId: 'thread',
      pinned: true,
    })
  })
  it('preserves runtime handles received from the device', () => {
    expect(
      target(work({ runtime: 'claude', runtimeHandle: { thread_id: 'handle' } }))?.threadId
    ).toBe('handle')
  })
  it('uses the task ID only for persisted Codex tasks', () => {
    expect(target(work())?.threadId).toBe('task')
    expect(target(work({ optimistic: true }))).toBeNull()
    expect(target(work({ runtime: 'claude' }))).toBeNull()
  })
  it('does not use a same-ID task belonging to another executor', () => {
    expect(target(work(), { ...address, deviceId: 'other' })).toBeNull()
  })
})
