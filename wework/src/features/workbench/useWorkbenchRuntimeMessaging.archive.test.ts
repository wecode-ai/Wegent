import type {
  RequestUserInputResponse,
  RuntimeSendResponse,
  RuntimeWorkListResponse,
} from '@/types/api'
import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  clearRuntimeConversationCacheForTests,
  evictRuntimeConversation,
  getRuntimeConversationMessages,
  getRuntimeConversationQueuedMessages,
  getRuntimeConversationTurns,
  reconcileRuntimeConversationSnapshot,
} from './runtimeConversationCache'
import { sendRuntimeQueuedMessage } from './runtimeQueuedMessageSender'
import { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle/RuntimeTaskLifecycleStore'
import { useWorkbenchRuntimeMessaging } from './useWorkbenchRuntimeMessaging'
import { initialWorkbenchState } from './workbenchReducer'

const address = { deviceId: 'archive-test-device', taskId: 'archive-test-task' }
const queuedMessage = {
  id: 'archive-test-message',
  content: 'Test continuation',
  status: 'queued' as const,
  createdAt: '2026-10-19T00:00:00Z',
  modelId: 'test-model',
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

function fixture() {
  const store = new RuntimeTaskLifecycleStore('messaging-archive-test')
  store.syncRuntimeTask(address, {
    taskId: address.taskId,
    workspacePath: '/workspace/archive-test',
    title: 'Archive test',
    runtime: 'codex',
    running: false,
    continuable: true,
  })
  const send = vi.fn<(request: unknown) => Promise<RuntimeSendResponse>>()
  const list = vi.fn<() => Promise<RuntimeWorkListResponse>>()
  const refresh = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const dispatch = vi.fn()
  type Options = Parameters<typeof useWorkbenchRuntimeMessaging>[0]
  const options: Options = {
    state: { ...initialWorkbenchState, currentRuntimeTask: address },
    dispatch,
    executorClient: {
      runtime: { sendRuntimeMessage: send, listRuntimeWork: list },
    } as unknown as Options['executorClient'],
    services: { taskApi: {} } as unknown as Options['services'],
    runtimeTasks: {} as Options['runtimeTasks'],
    lifecycleStore: store,
    projectExecutionMode: 'default',
    projectWorktreeBranch: null,
    isOptionsLocked: false,
    attachmentSelection: { attachments: [], resetAttachments: vi.fn() },
    modelSelection: { models: [], selectedModel: null, selectedModelOptions: {} },
    resolveRuntimeTaskModelSelection: () => ({
      selectionResolved: false,
      selectionReady: false,
      taskSelection: null,
      selectedModel: null,
      activeModel: null,
      selectedModelOptions: {},
    }),
    skillSelection: { selectedSkills: [] },
    publishCreatedTask: vi.fn(),
    refreshWorkLists: refresh,
  }
  const { result } = renderHook(() => useWorkbenchRuntimeMessaging(options))
  const archive = () => {
    evictRuntimeConversation(address)
    store.remove(address)
  }
  return { store, send, list, refresh, dispatch, messaging: result.current, archive }
}

function inputFixture() {
  const runtime = fixture()
  const response: RequestUserInputResponse = {
    requestId: 2,
    itemId: 'mcp_server_elicitation',
    answers: { audience: { answers: ['owner'] } },
  }
  const block = {
    id: 'request-user-input-2',
    subtaskId: 'elicitation-turn',
    type: 'tool' as const,
    toolName: 'request_user_input',
    status: 'pending' as const,
    createdAt: 2,
    renderPayload: {
      kind: 'request_user_input' as const,
      requestId: 2,
      itemId: 'mcp_server_elicitation',
      questions: [
        {
          id: 'audience',
          question: '访问范围',
          options: [{ label: '仅自己', value: 'owner' }],
        },
      ],
    },
  }
  reconcileRuntimeConversationSnapshot(address, [
    {
      id: 'elicitation-turn',
      status: 'streaming',
      items: [{ id: block.id, type: 'block', block }],
    },
  ])
  return { ...runtime, response, blockId: block.id }
}

describe('runtime message archival', () => {
  test.each(['cancelled', 'queued', 'sequence', 'ordinary', 'wrong-provider', 'running'] as const)(
    'commits the submitted tool only on a real handoff receipt (%s)',
    async status => {
      const { messaging, store, send } = fixture()
      const target = { runtime: 'acp', providerInstanceId: 'new-tool', modelSelection: null }
      const onAccepted = vi.fn()
      const receipt = {
        accepted: true,
        taskId: address.taskId,
        runtime: 'acp',
        status:
          status === 'queued' || status === 'sequence' ? ('queued' as const) : ('running' as const),
        sequenceQueued: status === 'sequence',
        providerInstanceId: status === 'wrong-provider' ? 'old-tool' : 'new-tool',
        ...(status !== 'ordinary' && { handoffSegmentId: 'new-segment' }),
      }
      send.mockResolvedValue(
        status === 'cancelled'
          ? { accepted: false, taskId: address.taskId, code: 'cancelled' }
          : receipt
      )
      const outcome = await sendRuntimeQueuedMessage(
        address,
        queuedMessage,
        { lifecycleStore: store, sendRuntimePaneMessage: messaging.sendRuntimePaneMessage },
        { handoff: { target, onAccepted } }
      )
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ handoffTarget: target }))
      // Cancellation and queueing both settle the UI submission successfully.
      expect(outcome.accepted).toBe(true)
      expect(outcome.queued).toBe(status === 'queued' || status === 'sequence')
      if (status === 'running' || status === 'queued')
        expect(onAccepted).toHaveBeenCalledExactlyOnceWith(address)
      else expect(onAccepted).not.toHaveBeenCalled()
    }
  )

  test.each(['turnId', 'turn_id'] as const)(
    'projects an accepted async answer using %s before native guidance arrives',
    async turnField => {
      const { messaging, store, send } = fixture()
      reconcileRuntimeConversationSnapshot(address, [
        {
          id: 'active-turn',
          status: 'streaming',
          items: [
            {
              id: 'original-user',
              type: 'user_message',
              message: {
                id: 'original-user',
                role: 'user',
                content: 'Original request',
                createdAt: '2026-11-17T00:00:00Z',
                status: 'done',
              },
            },
          ],
        },
      ])
      const response: RequestUserInputResponse = {
        itemId: 'question',
        interactionScope: 'active-turn',
        delivery: 'async',
        answers: { direction: { answers: ['Proceed'] } },
      }
      send.mockResolvedValue({
        accepted: true,
        taskId: address.taskId,
        [turnField]: 'active-turn',
        guidanceId: queuedMessage.id,
      })
      const outcome = await sendRuntimeQueuedMessage(
        address,
        { ...queuedMessage, content: 'Proceed', requestUserInputResponse: response },
        {
          lifecycleStore: store,
          sendRuntimePaneMessage: messaging.sendRuntimePaneMessage,
        }
      )
      expect(outcome).toEqual({ accepted: true, queued: false, guidanceTurnId: 'active-turn' })
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          requestUserInputResponse: response,
          clientUserMessageId: queuedMessage.id,
        })
      )
      expect(getRuntimeConversationMessages(address)).toContainEqual(
        expect.objectContaining({
          id: queuedMessage.id,
          role: 'user',
          content: 'Proceed',
          runtimeGuidance: true,
          subtaskId: 'active-turn',
        })
      )
      expect(getRuntimeConversationTurns(address).map(turn => turn.id)).toEqual(['active-turn'])
    }
  )

  beforeEach(() => {
    vi.spyOn(console, 'info').mockImplementation(() => {})
  })

  afterEach(() => {
    clearRuntimeConversationCacheForTests()
    vi.restoreAllMocks()
  })

  test.each(['accepted', 'queued', 'rejected', 'thrown'] as const)(
    'does not rebuild lifecycle or publish callbacks for a late %s RPC result',
    async outcome => {
      const { messaging, store, send, refresh, dispatch, archive } = fixture()
      const response = deferred<RuntimeSendResponse>()
      send.mockReturnValue(response.promise)
      const onError = vi.fn()
      const onQueued = vi.fn()
      const sending = messaging.sendRuntimePaneMessage(
        { address, message: 'Test continuation', modelId: 'test-model' },
        { onError, onQueued }
      )
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
      archive()

      if (outcome === 'thrown') response.reject(new Error('Transport unavailable'))
      else
        response.resolve({
          accepted: outcome !== 'rejected',
          taskId: address.taskId,
          ...(outcome === 'queued' ? { status: 'queued', queuePosition: 1 } : {}),
        })

      await expect(sending).resolves.toBe(false)
      expect(store.getTask(address)).toBeNull()
      expect(getRuntimeConversationMessages(address)).toEqual([])
      expect(getRuntimeConversationQueuedMessages(address)).toEqual([])
      expect(refresh).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      expect(onQueued).not.toHaveBeenCalled()
      expect(dispatch).not.toHaveBeenCalled()
    }
  )

  test('does not send when archival completes during continuation preparation', async () => {
    const { messaging, store, send, list, archive } = fixture()
    const work = deferred<RuntimeWorkListResponse>()
    list.mockReturnValue(work.promise)
    const sending = messaging.sendRuntimePaneMessage({ address, message: 'Test continuation' })
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    archive()
    work.resolve({
      projects: [],
      chats: [
        {
          deviceId: address.deviceId,
          tasks: [
            {
              taskId: address.taskId,
              title: 'Archive test',
              modelSelection: { modelName: 'test-model', modelType: null, options: {} },
            },
          ],
        },
      ],
      totalTasks: 1,
    })

    await expect(sending).resolves.toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(store.getTask(address)).toBeNull()
  })

  test('does not restore an accepted conversation archived during background work-list refresh', async () => {
    const { messaging, store, send, refresh, archive } = fixture()
    const refreshed = deferred<void>()
    send.mockResolvedValue({ accepted: true, taskId: address.taskId })
    refresh.mockReturnValue(refreshed.promise)
    const sending = sendRuntimeQueuedMessage(address, queuedMessage, {
      lifecycleStore: store,
      sendRuntimePaneMessage: messaging.sendRuntimePaneMessage,
    })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await expect(sending).resolves.toEqual({ accepted: true, queued: false })
    expect(getRuntimeConversationMessages(address)).toContainEqual(
      expect.objectContaining({ role: 'user', content: queuedMessage.content })
    )
    archive()
    refreshed.resolve()
    await refreshed.promise
    expect(store.getTask(address)).toBeNull()
    expect(getRuntimeConversationMessages(address)).toEqual([])
    expect(getRuntimeConversationQueuedMessages(address)).toEqual([])
  })

  test.each(['rejected', 'transport-failed'] as const)(
    'does not record an input answer when %s',
    async outcome => {
      const { messaging, send, refresh, response } = inputFixture()
      const before = getRuntimeConversationTurns(address)
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
      if (outcome === 'rejected') {
        send.mockResolvedValue({ accepted: false, error: 'Input is no longer pending' })
      } else send.mockRejectedValue(new Error('Transport unavailable'))

      await expect(
        messaging.sendRuntimePaneMessage({
          address,
          message: 'owner',
          modelId: 'test-model',
          requestUserInputResponse: response,
        })
      ).resolves.toBe(false)

      expect(getRuntimeConversationTurns(address)).toEqual(before)
      expect(refresh).not.toHaveBeenCalled()
      warning.mockRestore()
    }
  )

  test('does not restore an input answer accepted after its conversation was archived', async () => {
    const { messaging, send, refresh, response, archive } = inputFixture()
    const accepted = deferred<RuntimeSendResponse>()
    send.mockReturnValue(accepted.promise)
    const sending = messaging.sendRuntimePaneMessage({
      address,
      message: 'owner',
      modelId: 'test-model',
      requestUserInputResponse: response,
    })
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    archive()
    accepted.resolve({ accepted: true, taskId: address.taskId })

    await expect(sending).resolves.toBe(false)
    expect(getRuntimeConversationTurns(address)).toEqual([])
    expect(refresh).not.toHaveBeenCalled()
  })
})
