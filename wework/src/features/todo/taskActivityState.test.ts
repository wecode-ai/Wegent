import type { ProjectChatMessage } from '@/api/backend/projectChatSocket'
import { expect, test, vi } from 'vitest'
import { createTaskActivityState, type TaskActivityInput } from './taskActivityState'

test('acknowledges the revision observed by the viewport before the next subscription commits', async () => {
  const task = { id: 'issue', version: 3, content_revision: 3, is_unread: true }
  let stored = {
    ...task,
    version: 5,
    content_revision: 5,
    is_unread: true,
  }
  let confirmedRead = false
  const markLoopItemRead = async (...args: [string, number | undefined, number | undefined]) => {
    if ((args[2] ?? 0) >= stored.content_revision) stored = { ...stored, is_unread: false }
    return stored
  }
  const api = { markLoopItemRead } as unknown as Parameters<typeof createTaskActivityState>[1]
  const source = createTaskActivityState(undefined, api, undefined, 'project', 'issue')
  const stop = source.subscribe(() => {}, {
    task,
    bindings: [],
    devices: [],
    notification: null,
    store: 'local',
    t: (key: string) => key,
    onTaskRead: updated => {
      confirmedRead = updated.is_unread === false
    },
  } as TaskActivityInput)
  try {
    await source.markRead(0, 5)
    expect(stored.is_unread).toBe(false)
    expect(confirmedRead).toBe(true)
  } finally {
    stop()
  }
})

test('publishes only the matched Issue comment ID for a notification with restricted native history', () => {
  const source = createTaskActivityState(undefined, undefined, undefined, 'project', 'issue')
  const address = { deviceId: 'device', taskId: 'runtime-task' }
  const onFocusedMessage = vi.fn()
  const input = {
    task: { id: 'issue', version: 3 },
    bindings: [],
    devices: [],
    notification: {
      id: 'request',
      projectId: 'project',
      issueId: 'issue',
      store: 'backend',
      address,
      sourceMessageIds: ['source-comment', 'other-issue-comment'],
      onFocusedMessage,
    },
    store: 'backend',
    t: (key: string) => key,
  } as TaskActivityInput
  const stop = source.subscribe(() => {}, input)
  try {
    const sourceComment: ProjectChatMessage = {
      projectId: 'project',
      taskId: 'issue',
      messageId: 'source-comment',
      sequenceNumber: 1,
      sender: { type: 'agent', id: 'agent', name: 'Agent' },
      type: 'text',
      content: 'Original context',
      metadata: {},
      runtimeAddress: address,
      traceState: 'restricted',
      status: 'completed',
      createdAt: '',
      updatedAt: '',
    }
    expect(source.getSnapshot().notificationFocus).toEqual({
      requestId: 'request',
      commentId: null,
    })
    source.receiveMessages([
      sourceComment,
      { ...sourceComment, taskId: 'other-issue', messageId: 'other-issue-comment' },
    ])
    expect(source.getSnapshot().notificationFocus).toEqual({
      requestId: 'request',
      commentId: 'source-comment',
    })
    expect(onFocusedMessage).toHaveBeenCalledExactlyOnceWith('source-comment')
  } finally {
    stop()
  }
})
