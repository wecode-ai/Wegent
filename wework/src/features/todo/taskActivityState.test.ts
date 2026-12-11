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

test('refreshes execution facts once for a history batch and again for a new terminal message', async () => {
  const task = { id: 'issue', version: 1, status: 'pending' } as TaskActivityInput['task']
  const getLoopItem = vi.fn(async () => task)
  const onRefreshExecutionArtifacts = vi.fn()
  const source = createTaskActivityState(
    undefined,
    { getLoopItem } as unknown as Parameters<typeof createTaskActivityState>[1],
    undefined,
    'project',
    task.id
  )
  const input: TaskActivityInput = {
    task,
    bindings: [],
    devices: [],
    notification: null,
    store: 'backend',
    t: key => key,
    onRefreshExecutionArtifacts,
  }
  const message = (sequenceNumber: number): ProjectChatMessage => ({
    messageId: String(sequenceNumber),
    sequenceNumber,
    projectId: 'project',
    taskId: task.id,
    sender: { type: 'agent', id: 'agent', name: 'Agent' },
    type: 'agent_status',
    status: 'completed',
    content: 'Progress',
    metadata: {},
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  })
  const stop = source.subscribe(() => {}, input)
  try {
    source.receiveMessages([message(1), message(2), message(3)])
    const resubscribe = source.subscribe(() => {}, input)
    resubscribe()
    await Promise.resolve()
    expect(getLoopItem).toHaveBeenCalledTimes(1)
    expect(onRefreshExecutionArtifacts).toHaveBeenCalledTimes(1)

    source.receiveMessages([message(2), message(3)])
    await Promise.resolve()
    expect(getLoopItem).toHaveBeenCalledTimes(1)

    source.receiveMessages([message(4)])
    await Promise.resolve()
    expect(getLoopItem).toHaveBeenCalledTimes(2)
    expect(onRefreshExecutionArtifacts).toHaveBeenCalledTimes(2)

    const completed = source.subscribe(() => {}, {
      ...input,
      task: { ...task, status: 'completed' },
    })
    source.receiveMessages([message(5)])
    await Promise.resolve()
    expect(getLoopItem).toHaveBeenCalledTimes(2)
    completed()
    const reopened = source.subscribe(() => {}, input)
    try {
      await Promise.resolve()
      expect(getLoopItem).toHaveBeenCalledTimes(3)
      expect(onRefreshExecutionArtifacts).toHaveBeenCalledTimes(3)
    } finally {
      reopened()
    }
  } finally {
    stop()
  }
})
