import type { ProjectChatClient } from '@wegent/chat-core'
import type { RuntimeTaskAddress, RuntimeTranscriptResponse } from '@/types/api'
import { expect, it, vi } from 'vitest'
import { getRuntimeConversationTurns } from '@/features/workbench/runtimeConversationCache'
import { BoardRuntimeConversations } from './boardRuntimeConversations'

it.each([true, false])(
  'checks an in-flight read against its Issue scope (same Issue: %s)',
  async sameIssue => {
    const board = new BoardRuntimeConversations()
    const request = {
      address: {
        deviceId: 'app-record-78',
        taskId: sameIssue ? 'shared-observation' : 'detached-scope',
        projectSession: { projectId: 'project-1', issueId: 'issue-1' },
      },
      signature: 'running',
      includeFullContent: false,
    }
    const second = sameIssue
      ? request
      : {
          ...request,
          address: {
            ...request.address,
            projectSession: { projectId: 'project-1', issueId: 'issue-2' },
          },
          signature: 'other-issue',
        }
    const pending = Promise.withResolvers<RuntimeTranscriptResponse>()
    const otherIssue = Promise.withResolvers<RuntimeTranscriptResponse>()
    const read = vi.fn(({ projectSession }: RuntimeTaskAddress) =>
      projectSession?.issueId === 'issue-1' ? pending.promise : otherIssue.promise
    )
    const detach = board.observe([request], read)
    const detachSecond = board.observe([second], read)
    detach()
    detach()
    pending.resolve({
      workspacePath: '',
      runtime: 'acp',
      messages: [],
      turns: [{ id: 'running-turn', status: 'streaming', items: [] }],
    })
    await pending.promise
    detachSecond()
    otherIssue.resolve({ workspacePath: '', runtime: 'acp', messages: [], turns: [] })

    expect(read).toHaveBeenCalledTimes(sameIssue ? 1 : 2)
    expect(
      getRuntimeConversationTurns(request.address).some(turn => turn.id === 'running-turn')
    ).toBe(sameIssue)
  }
)

it('coalesces progress reads for the observed project transcript and stops on detach', async () => {
  vi.useFakeTimers()
  try {
    const board = new BoardRuntimeConversations()
    const request = {
      address: {
        deviceId: 'app-record-78',
        taskId: 'runtime-task',
        projectSession: { projectId: 'project-1', issueId: 'issue-1' },
      },
      signature: 'running',
      includeFullContent: true,
    }
    const reply = Promise.withResolvers<RuntimeTranscriptResponse>()
    const read = vi.fn(() => reply.promise)
    const release = vi.fn()
    const subscribe = vi
      .fn<NonNullable<ProjectChatClient['subscribeRuntimeTranscriptChanges']>>()
      .mockResolvedValue(release)
    const stop = board.observeProgress(request, read, {
      subscribeRuntimeTranscriptChanges: subscribe,
    })

    const [scope, notify] = subscribe.mock.calls[0]!
    expect(scope).toEqual({ projectId: 'project-1', itemId: 'issue-1' })
    notify(scope)
    notify(scope)
    await vi.advanceTimersByTimeAsync(250)
    expect(read).toHaveBeenCalledExactlyOnceWith({
      ...request.address,
      limit: 20,
      includeFullContent: false,
    })

    notify(scope)
    await vi.advanceTimersByTimeAsync(500)
    expect(read).toHaveBeenCalledTimes(1)

    reply.resolve({ workspacePath: '', runtime: 'acp', messages: [], turns: [] })
    await vi.advanceTimersByTimeAsync(250)
    expect(read).toHaveBeenCalledTimes(2)

    notify(scope)
    stop()
    await vi.advanceTimersByTimeAsync(500)
    expect(release).toHaveBeenCalledOnce()
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})
