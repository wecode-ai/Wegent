import { describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'expo-crypto'
import { userInputResponse } from '@/domain/requestUserInput'
import { runningIssueKey } from '@/domain/pendingRuntime'
import type { RequestUserInputPayload } from '@/types/runtime'
import type { LocalRuntime } from './localRuntime'
import { LocalRuntimeApi } from './localRuntimeApi'
import { RuntimeApi } from './runtimeApi'
import { answerPendingRuntime, readPendingRuntime } from './pendingRuntime'

vi.mock('expo-crypto', () => ({ randomUUID: vi.fn(() => 'mobile-answer') }))

const task = {
  taskId: 'review',
  title: 'Review',
  runtime: 'codex',
  workspacePath: '/work',
  interactionStatus: 'awaitingUserReply',
  updatedAt: 1700000000000,
}
const question = {
  kind: 'request_user_input',
  itemId: 'choice',
  delivery: 'async',
  questions: [{ id: 'release', question: 'Which release?' }],
}
function transcript(payload: RequestUserInputPayload = question) {
  return {
    taskId: task.taskId,
    runtime: task.runtime,
    workspacePath: task.workspacePath,
    turns: [],
    messages: [
      {
        id: 'ask',
        turnId: 'turn',
        subtaskId: 'turn',
        role: 'assistant',
        createdAt: '2026-10-29T00:00:00Z',
        content: 'Check compatibility.',
        blocks: [
          {
            id: 'question',
            type: 'tool',
            tool_name: 'request_user_input',
            status: 'done',
            render_payload: payload,
          },
        ],
      },
    ],
  }
}

function inventory() {
  return {
    workspaces: [
      {
        workspacePath: task.workspacePath,
        tasks: [
          task,
          { ...task, taskId: 'archived', status: 'archived' },
          { ...task, taskId: 'unrelated', interactionStatus: null },
          {
            ...task,
            taskId: 'memory',
            runtimeHandle: { origin: { type: 'stand_in_schedule', memoryReview: true } },
          },
        ],
      },
    ],
  }
}

function fixture() {
  const request = vi.fn().mockResolvedValueOnce(inventory())
  const api = new RuntimeApi(null, undefined, undefined, { request, executeCommand: vi.fn() })
  const controller = new AbortController()
  const read = (options?: Parameters<typeof readPendingRuntime>[3]) =>
    readPendingRuntime(api, 'remote', controller.signal, options)
  return { api, request, controller, read }
}

describe('pending interactions on an authorized executor', () => {
  it('keeps a local answer on IPC and never forwards a stale phone identity to the cloud', async () => {
    const deviceId = 'mobile-local:one'
    let current = deviceId
    const request = vi.fn().mockResolvedValueOnce(inventory()).mockResolvedValue(transcript())
    const send = vi.fn().mockResolvedValue({ accepted: true })
    const runtime = {
      ownsDevice: (id: string) => id === current,
      createRequestGuard: () => () => undefined,
      request,
      requestUserWork: send,
    } as unknown as LocalRuntime
    const local = new LocalRuntimeApi(runtime, null, () => '', { id: 0, user_name: 'local' })
    const remote = { request: vi.fn(), executeCommand: vi.fn() }
    const api = new RuntimeApi(null, undefined, undefined, remote, local)
    const signal = new AbortController().signal
    const read = () => readPendingRuntime(api, deviceId, signal, { viewerIds: [0, 7] })
    const row = (await read())[0]!
    expect(request.mock.calls[0]?.[1]).toEqual({
      pendingOnly: true,
      preferCached: true,
      localIssueUserIds: [0, 7],
    })
    const response = userInputResponse(question, { release: 'v2' })
    await answerPendingRuntime(api, row, response)
    expect(send.mock.calls[0]?.[3]).toMatchObject({
      address: { deviceId, taskId: task.taskId },
      queueIfBusy: true,
      requestUserInputResponse: { ...response, delivery: 'async' },
    })
    current = 'mobile-local:two'
    await expect(read()).rejects.toThrow('本机')
    await expect(answerPendingRuntime(api, row, response)).rejects.toThrow('本机')
    expect(remote.request).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledOnce()
  })

  it('uses the personal App HTTP transcript gate and drops access on revocation', async () => {
    const notifyAccessRevoked = vi.fn()
    const request = vi.fn().mockResolvedValueOnce(inventory())
    const api = new RuntimeApi(
      {
        backendUrl: 'https://example.test',
        apiBaseUrl: 'https://example.test/api/v1',
        socketBaseUrl: 'https://example.test',
        socketPath: '/socket.io',
        accessToken: 'test',
      },
      undefined,
      undefined,
      { request, executeCommand: vi.fn(), isAppDevice: () => true, notifyAccessRevoked }
    )
    const detail = 'Remote control is disabled for this app device'
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ detail }), { status: 403 }))
    try {
      await expect(readPendingRuntime(api, 'peer', new AbortController().signal)).rejects.toThrow(
        detail
      )
      expect(fetcher.mock.calls[0]?.[0]).toBe('https://example.test/api/v1/runtime-work/transcript')
      expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toMatchObject({
        interactionHistoryOnly: true,
        deviceId: 'peer',
        taskId: task.taskId,
      })
      expect(notifyAccessRevoked).toHaveBeenCalledExactlyOnceWith('peer')
    } finally {
      fetcher.mockRestore()
    }
  })

  it('joins explicit answers across pages without reading archived, unrelated or memory jobs', async () => {
    const { request, read } = fixture()
    request
      .mockResolvedValueOnce({
        ...transcript(),
        hasMoreBefore: true,
        beforeCursor: 'earlier',
        messages: [
          {
            id: 'reply',
            role: 'user',
            turnId: 'next',
            content: 'v2',
            createdAt: '2026-10-30T00:00:00Z',
            questionReplies: [{ questionItemId: 'choice', questionId: 'release', answer: 'v2' }],
          },
        ],
      })
      .mockResolvedValueOnce(transcript())
    const rows = await read()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ answer: 'v2', answeredAt: expect.any(Number), source: 'task' })
    expect(rows[0]?.replyTarget).toBeUndefined()
    expect(request.mock.calls.map(([method, query, device]) => [method, query, device])).toEqual([
      ['runtime.tasks.list', { pendingOnly: true, preferCached: true }, 'remote'],
      [
        'runtime.tasks.transcript',
        expect.objectContaining({
          taskId: 'review',
          limit: 100,
          interactionHistoryOnly: true,
          includeFullContent: true,
        }),
        'remote',
      ],
      [
        'runtime.tasks.transcript',
        expect.objectContaining({ taskId: 'review', beforeCursor: 'earlier' }),
        'remote',
      ],
    ])
  })

  it('keeps command approvals bound to the exact command, request and turn', async () => {
    const { api, request, read } = fixture()
    const approval = {
      ...question,
      requestId: 0,
      delivery: undefined,
      interactionKind: 'approval',
      approvalKind: 'command',
      command: 'pwd',
      questions: [{ id: '__codex_approval', options: [{ label: 'allow' }] }],
    }
    request
      .mockResolvedValueOnce(transcript(approval))
      .mockResolvedValueOnce(transcript({ ...approval, command: 'date' }))
      .mockResolvedValueOnce(transcript(approval))
      .mockResolvedValueOnce({ accepted: true })
    const row = (await read())[0]!
    expect(row.replyTarget).toBe('native')
    const response = userInputResponse(row.block!.renderPayload, { __codex_approval: 'allow' })
    await expect(answerPendingRuntime(api, row, response)).rejects.toThrow('失效')
    await answerPendingRuntime(api, row, response)
    expect(request.mock.calls.filter(([method]) => method === 'runtime.tasks.send')).toEqual([
      [
        'runtime.tasks.send',
        expect.objectContaining({
          address: expect.objectContaining({ deviceId: 'remote', taskId: 'review' }),
          requestUserInputResponse: {
            requestId: 0,
            itemId: 'choice',
            interactionScope: 'turn',
            answers: { __codex_approval: { answers: ['allow'] } },
          },
        }),
        'remote',
      ],
    ])
  })

  it('prevents a private reply from following an owner change and never sends to the Issue thread', async () => {
    const { api, request, read } = fixture()
    const origin = {
      type: 'issue_dispatch',
      initiatedBy: 'stand_in',
      publicConversation: true,
      runtimeTaskId: 'review',
      userId: 7,
      standInId: 'editor',
      deviceId: 'remote',
      projectStore: 'cloud',
      cloudProjectId: '42',
      loopItemId: 'i',
    }
    request
      .mockResolvedValueOnce({ ...transcript(), origin })
      .mockResolvedValueOnce({ ...transcript(), origin: { ...origin, userId: 8 } })
      .mockResolvedValueOnce({ ...transcript(), origin })
      .mockResolvedValueOnce({ accepted: true })
    const row = (await read())[0]!
    expect(row).toMatchObject({
      source: 'stand_in',
      replyTarget: 'owner',
      standInOwner: { roleId: 'editor', userId: 7 },
    })
    const response = userInputResponse(question, { release: 'v2' })
    await expect(answerPendingRuntime(api, row, response)).rejects.toThrow('失效')
    await answerPendingRuntime(api, row, response)
    expect(request.mock.calls.filter(([method]) => method === 'runtime.tasks.send')).toEqual([
      [
        'runtime.tasks.send',
        expect.objectContaining({
          conversationContext: 'private_discussion',
          queueIfBusy: true,
          clientUserMessageId: 'mobile-answer',
          requestUserInputResponse: { ...response, delivery: 'async' },
        }),
        'remote',
      ],
    ])
  })

  it('uses a fresh read until explicit refresh and revokes reply authority on a partial transcript failure', async () => {
    const { api, request, read } = fixture()
    request
      .mockResolvedValueOnce(transcript())
      .mockResolvedValueOnce(inventory())
      .mockResolvedValueOnce(inventory())
      .mockResolvedValueOnce({ ...transcript(), hasMoreBefore: true })
      .mockResolvedValueOnce(inventory())
      .mockResolvedValueOnce(transcript())
    const previous = await read()
    const cached = await read({ previous })
    expect(cached[0]).toBe(previous[0])
    const onError = vi.fn()
    const failed = await read({ previous: cached, force: true, onError })
    expect(onError).toHaveBeenCalledOnce()
    expect(failed[0]).toMatchObject({ cached: true, replyTarget: undefined })
    await expect(
      answerPendingRuntime(api, failed[0]!, userInputResponse(question, { release: 'v2' }))
    ).rejects.toThrow()
    const restored = await read({ previous: failed })
    expect(restored[0]?.replyTarget).toBe('task')
  })

  it('stops a stale send if the account leaves while the executor revalidates', async () => {
    const { api, request, read, controller } = fixture()
    request.mockResolvedValueOnce(transcript()).mockImplementationOnce(async () => {
      controller.abort()
      return transcript()
    })
    const row = (await read())[0]!
    await expect(
      answerPendingRuntime(
        api,
        row,
        userInputResponse(question, { release: 'v2' }),
        controller.signal
      )
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(request.mock.calls.some(([method]) => method === 'runtime.tasks.send')).toBe(false)
  })

  it('reuses an unconfirmed answer id when refresh replaces the pending question', async () => {
    const { api, request, read, controller } = fixture()
    vi.mocked(randomUUID).mockClear()
    request
      .mockResolvedValueOnce(transcript())
      .mockResolvedValueOnce(transcript())
      .mockRejectedValueOnce(new Error('Disconnected'))
      .mockResolvedValueOnce(inventory())
      .mockResolvedValueOnce(transcript())
      .mockResolvedValueOnce(transcript())
      .mockResolvedValueOnce({ accepted: true })
    const reply = async () => {
      const row = (await read())[0]!
      return answerPendingRuntime(
        api,
        row,
        userInputResponse(question, { release: 'v2' }),
        new AbortController().signal,
        controller
      )
    }
    await expect(reply()).rejects.toThrow('Disconnected')
    await reply()
    expect(randomUUID).toHaveBeenCalledOnce()
  })

  it('gives authoritative execution phases precedence over stale running flags for Issue suppression', () => {
    const row = {
      taskId: 't',
      runtime: 'codex',
      title: 'Issue',
      workspacePath: '/work',
      running: true,
      runtimeHandle: { origin: { cloudProjectId: 'p', loopItemId: 'i', projectStore: 'local' } },
    }
    expect(runningIssueKey(row)).toBe(JSON.stringify(['local', 'p', 'i']))
    expect(
      runningIssueKey({
        ...row,
        executionState: {
          epoch: 'e',
          revision: '1',
          phase: 'idle',
          outcome: 'succeeded',
          turnId: null,
          latestTurnId: 't',
        },
      })
    ).toBeUndefined()
  })
})
