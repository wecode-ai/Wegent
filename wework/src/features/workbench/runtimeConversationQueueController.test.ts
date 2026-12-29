import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { RuntimeTaskAddress } from '@/types/api'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import {
  applyRuntimeConversationAction,
  cacheRuntimeConversationQueuedMessages,
  cacheRuntimeConversationQueuePaused,
  clearRuntimeConversationCacheForTests,
  evictRuntimeConversation,
  getRuntimeConversationMessages,
  getRuntimeConversationQueuedMessages,
  getRuntimeConversationQueuePaused,
  reconcileRuntimeConversationQueueAfterTransportReplacement,
} from './runtimeConversationCache'
import {
  getRuntimeConversationQueueController,
  resetRuntimeConversationQueueControllersForTests,
} from './runtimeConversationQueueController'
import { admitSequence, enqueueSequenceFollower } from './runtimeMessageSequenceAdmission'
import { createScopedDraftStore } from './scopedDraftStore'
import { getRuntimeTaskChatScopeKey } from './workbenchProviderHelpers'
import type { RuntimeQueuedMessageSenderDependencies } from './runtimeQueuedMessageSender'
import { idleStore, startTurn, settleTurn } from './runtimeQueueTestFixtures'
import type { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle/RuntimeTaskLifecycleStore'
import { createRuntimeTaskStreamHandlers } from './runtimePaneMessages'

type SendRuntimePaneMessage = RuntimeQueuedMessageSenderDependencies['sendRuntimePaneMessage']

const taskA: RuntimeTaskAddress = { deviceId: 'queue-test-device', taskId: 'task-a' }
const taskB: RuntimeTaskAddress = { deviceId: 'queue-test-device', taskId: 'task-b' }
const detaches: Array<() => void> = []

function message(id: string): RuntimePaneQueuedMessage {
  return { id, content: `Message ${id}`, status: 'queued', createdAt: '2026-10-15T00:00:00Z' }
}

function acceptingTransport(store: RuntimeTaskLifecycleStore) {
  return vi.fn<SendRuntimePaneMessage>(async request => {
    store.sendRequested(request.address)
    store.sendAccepted(request.address)
    return true
  })
}

function attach(
  address: RuntimeTaskAddress,
  lifecycleStore: RuntimeTaskLifecycleStore,
  sendRuntimePaneMessage: SendRuntimePaneMessage
) {
  const controller = getRuntimeConversationQueueController(address)
  const detach = controller.attach({ lifecycleStore, sendRuntimePaneMessage })
  detaches.push(detach)
  return { controller, detach }
}

function flushQueue(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

function deferredAcceptance<T = boolean>() {
  let resolve!: (accepted: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function manualResumeFixture() {
  const store = idleStore(taskA)
  const send = acceptingTransport(store)
  const item = message('waiting-for-manual-turn')
  cacheRuntimeConversationQueuedMessages(taskA, [item])
  cacheRuntimeConversationQueuePaused(taskA, true)
  const attachment = attach(taskA, store, send)
  attachment.controller.resumeAfterTurn(store.getTask(taskA))
  store.sendRequested(taskA)
  store.sendAccepted(taskA)
  store.turnStarted(taskA, 'manual-turn')
  return { ...attachment, store, send, item }
}

describe('RuntimeConversationQueueController', () => {
  test.each(['retry', 'pump'] as const)(
    '%s delivers an async answer while other guidance is pending',
    async mode => {
      const store = idleStore(taskA)
      const item: RuntimePaneQueuedMessage = {
        ...message('question-retry'),
        status: mode === 'retry' ? 'failed' : 'queued',
        requestUserInputResponse: {
          itemId: 'question',
          interactionScope: 'active-turn',
          delivery: 'async',
          answers: { q: { answers: ['Proceed'] } },
        },
      }
      const send = vi.fn<SendRuntimePaneMessage>(async (request, options) => {
        store.turnStarted(taskA, 'active-turn')
        options?.onAccepted?.({
          accepted: true,
          taskId: taskA.taskId,
          turnId: 'active-turn',
          guidanceId: request.clientUserMessageId,
        })
        return true
      })
      store.turnStarted(taskA, 'active-turn')
      const pending: RuntimePaneQueuedMessage = {
        ...message('pending-guidance'),
        deliveryMode: 'guidance',
        status: 'sending',
      }
      const ordinary = message('ordinary')
      cacheRuntimeConversationQueuedMessages(taskA, [pending, ordinary, item])
      const { controller } = attach(taskA, store, send)
      if (mode === 'retry') await controller.send(item)
      await flushQueue()
      expect(send).toHaveBeenCalledTimes(1)
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          requestUserInputResponse: item.requestUserInputResponse,
          clientUserMessageId: item.id,
        }),
        expect.any(Object)
      )
      expect(getRuntimeConversationQueuedMessages(taskA)).toEqual([
        pending,
        ordinary,
        expect.objectContaining({ ...item, status: 'sending', deliveryMode: 'guidance' }),
      ])
    }
  )

  beforeEach(() => {
    vi.spyOn(console, 'info').mockImplementation(() => {})
  })

  afterEach(async () => {
    for (const address of [taskA, taskB]) cacheRuntimeConversationQueuedMessages(address, [])
    detaches.splice(0).forEach(detach => detach())
    await flushQueue()
    resetRuntimeConversationQueueControllersForTests()
    clearRuntimeConversationCacheForTests()
    vi.restoreAllMocks()
  })

  test('dispatches a follower after the batch receipt even when its pane detached', async () => {
    const owner = createScopedDraftStore()
    const scope = getRuntimeTaskChatScopeKey(taskA)
    const store = idleStore(taskA)
    const send = acceptingTransport(store)
    const { detach } = attach(taskA, store, send)
    const receipt = deferredAcceptance<RuntimeTaskAddress>()
    const follower = message('follows-batch')

    admitSequence(owner, scope, [message('batch-head')], () => receipt.promise, 'Send failed')?.()
    enqueueSequenceFollower(owner, scope, follower, address =>
      getRuntimeConversationQueueController(address).attach({
        lifecycleStore: store,
        sendRuntimePaneMessage: send,
      })
    )
    detach()
    await flushQueue()
    expect(send).not.toHaveBeenCalled()

    receipt.resolve(taskA)
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ address: taskA, clientUserMessageId: follower.id }),
        expect.any(Object)
      )
    )
  })

  test('logs a complete dispatch snapshot only when the queue state changes', async () => {
    const store = idleStore(taskA)
    const send = acceptingTransport(store)
    const first = message('first')
    cacheRuntimeConversationQueuedMessages(taskA, [first])
    cacheRuntimeConversationQueuePaused(taskA, true)
    attach(taskA, store, send)
    const dispatchLogs = () =>
      vi.mocked(console.info).mock.calls.flatMap(([prefix, value]) => {
        if (prefix !== '[Wework] Runtime task create diagnostic' || typeof value !== 'string')
          return []
        const entry = JSON.parse(value)
        return entry.stage === 'queue-dispatch-state' ? [entry] : []
      })

    await flushQueue()
    expect(dispatchLogs()).toEqual([
      expect.objectContaining({
        owner: 'task-queue',
        reason: 'paused',
        messageId: null,
        paused: true,
        queueLength: 1,
        localQueuedCount: 1,
        runtimeQueuedCount: 0,
        failedCount: 0,
        sendingCount: 0,
        pendingGuidanceCount: 0,
        messages: [expect.objectContaining({ id: first.id, status: 'queued' })],
      }),
    ])

    cacheRuntimeConversationQueuedMessages(taskA, [{ ...first }])
    await flushQueue()
    expect(dispatchLogs()).toHaveLength(1)

    const second = message('second')
    cacheRuntimeConversationQueuedMessages(taskA, [first, second])
    await flushQueue()
    expect(dispatchLogs()).toHaveLength(2)
    expect(dispatchLogs().at(-1)).toMatchObject({
      paused: true,
      queueLength: 2,
      localQueuedCount: 2,
      messages: [
        expect.objectContaining({ id: first.id }),
        expect.objectContaining({ id: second.id }),
      ],
    })
    expect(send).not.toHaveBeenCalled()
  })

  test('leaves an empty queue idle during text streaming and sends after settlement', async () => {
    vi.useFakeTimers()
    try {
      const store = idleStore(taskA)
      const send = acceptingTransport(store)
      attach(taskA, store, send)
      const turnId = startTurn(store, taskA, message('active-turn'))
      await vi.advanceTimersByTimeAsync(0)

      const readLifecycle = vi.spyOn(store, 'getTask')
      applyRuntimeConversationAction(taskA, {
        type: 'assistant_chunk',
        subtaskId: turnId,
        itemId: 'reply',
        content: 'Streaming text',
      })
      await vi.advanceTimersByTimeAsync(100)
      expect(readLifecycle).not.toHaveBeenCalled()

      const next = message('next')
      cacheRuntimeConversationQueuedMessages(taskA, [next])
      await vi.advanceTimersByTimeAsync(0)
      expect(send).not.toHaveBeenCalled()

      settleTurn(store, taskA, turnId)
      await vi.advanceTimersByTimeAsync(0)
      expect(send).not.toHaveBeenCalled()
      store.executorSettled(taskA)
      await vi.advanceTimersByTimeAsync(0)
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ clientUserMessageId: next.id }),
        expect.any(Object)
      )
    } finally {
      vi.useRealTimers()
    }
  })

  test.each([
    undefined,
    { startNewSession: true, expectedThreadId: 'previous-thread' },
    { startNewSession: false, expectedThreadId: 'previous-thread' },
  ])('preserves an explicit session boundary when sending %j', async boundary => {
    const store = idleStore(taskA)
    const send = acceptingTransport(store)
    const { controller } = attach(taskA, store, send)
    const item = { ...message('session-boundary'), ...boundary }
    cacheRuntimeConversationQueuedMessages(taskA, [item])

    await controller.send(item)

    expect(send).toHaveBeenCalledOnce()
    const request = send.mock.calls[0][0]
    expect(request).toMatchObject({ address: taskA, message: item.content })
    if (boundary) {
      expect(request).toMatchObject(boundary)
    } else {
      expect(request).not.toHaveProperty('startNewSession')
      expect(request).not.toHaveProperty('expectedThreadId')
    }
  })

  test('never replays an unconfirmed send when an idle replacement returns no receipt', async () => {
    const store = idleStore(taskA)
    const send = acceptingTransport(store)
    const pending: RuntimePaneQueuedMessage = {
      ...message('accepted-before-turn-start'),
      status: 'sending',
      deliveryMode: 'message',
      awaitingTurnStart: true,
    }
    const next = message('next-local-message')
    cacheRuntimeConversationQueuedMessages(taskA, [pending, next])
    attach(taskA, store, send)
    await flushQueue()
    expect(store.getTask(taskA)?.continuable).toBe(true)
    expect(store.getTask(taskA)?.derived.isBusy).toBe(false)

    reconcileRuntimeConversationQueueAfterTransportReplacement(taskA, [], {
      acceptedClientUserMessageIds: [],
    })
    await flushQueue()

    expect(send).not.toHaveBeenCalled()
    expect(getRuntimeConversationQueuedMessages(taskA)).toEqual([pending, next])

    reconcileRuntimeConversationQueueAfterTransportReplacement(taskA, [], {
      acceptedClientUserMessageIds: [pending.id],
    })
    await flushQueue()

    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ clientUserMessageId: next.id }),
      expect.any(Object)
    )
  })

  test('preserves one controller before attachment and through an empty Activity detach and restore', async () => {
    const firstPane = getRuntimeConversationQueueController(taskA)
    const secondPane = getRuntimeConversationQueueController({ ...taskA })
    expect(secondPane).toBe(firstPane)

    const store = idleStore(taskA)
    const send = acceptingTransport(store)
    const detachHiddenPane = firstPane.attach({
      lifecycleStore: store,
      sendRuntimePaneMessage: send,
    })
    detaches.push(detachHiddenPane)
    await flushQueue()
    detachHiddenPane()
    await flushQueue()

    const newPane = getRuntimeConversationQueueController({ ...taskA })
    expect(newPane).toBe(firstPane)
    detaches.push(newPane.attach({ lifecycleStore: store, sendRuntimePaneMessage: send }))
    detaches.push(firstPane.attach({ lifecycleStore: store, sendRuntimePaneMessage: send }))
    const item = message('shared-before-attach')
    cacheRuntimeConversationQueuedMessages(taskA, [item])

    await Promise.all([firstPane.send(item), newPane.send(item)])
    await flushQueue()

    expect(send).toHaveBeenCalledTimes(1)
    expect(getRuntimeConversationQueuedMessages(taskA)).toEqual([
      expect.objectContaining({ id: item.id, status: 'sending', awaitingTurnStart: true }),
    ])
  })

  test('drains a detached task in FIFO order after each real turn while another task stays active', async () => {
    const store = idleStore(taskA, taskB)
    const send = acceptingTransport(store)
    const queue = [message('a-1'), message('a-2'), message('a-3')]
    store.turnStarted(taskA, 'initial-a')
    store.turnStarted(taskB, 'initial-b')
    cacheRuntimeConversationQueuedMessages(taskA, queue)
    cacheRuntimeConversationQueuedMessages(taskB, [message('b-1')])
    const { detach } = attach(taskA, store, send)
    attach(taskB, store, send)
    detach()
    await flushQueue()
    expect(send).not.toHaveBeenCalled()

    store.turnSettled(taskA, 'initial-a', 'succeeded')
    store.executorSettled(taskA)
    await flushQueue()

    for (const [index, item] of queue.entries()) {
      expect(send).toHaveBeenCalledTimes(index + 1)
      expect(send).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining({ address: taskA, clientUserMessageId: item.id }),
        expect.any(Object)
      )
      expect(getRuntimeConversationQueuedMessages(taskA)[0]).toMatchObject({
        id: item.id,
        status: 'sending',
        awaitingTurnStart: true,
      })
      const turnId = startTurn(store, taskA, item)
      await flushQueue()
      expect(send).toHaveBeenCalledTimes(index + 1)
      settleTurn(store, taskA, turnId)
      await flushQueue()
      expect(send).toHaveBeenCalledTimes(index + 1)
      store.executorSettled(taskA)
      await flushQueue()
    }

    expect(getRuntimeConversationQueuedMessages(taskA)).toEqual([])
    expect(getRuntimeConversationQueuedMessages(taskB).map(item => item.id)).toEqual(['b-1'])
    expect(
      getRuntimeConversationMessages(taskA)
        .filter(item => item.role === 'user')
        .map(item => item.id)
    ).toEqual(queue.map(item => item.id))
  })

  test('sends the next message despite a late running snapshot from a completed predecessor', async () => {
    const store = idleStore(taskA)
    const staleRunningTask = {
      ...store.getTask(taskA)!.task!,
      status: 'running',
      running: true,
      turnStatus: 'inProgress' as const,
      completedAt: null,
      runtimeHandle: { lastTurnId: 'first-turn' },
    }
    store.syncRuntimeTask(taskA, staleRunningTask)
    store.turnStarted(taskA, 'first-turn')
    store.turnSettled(taskA, 'first-turn', 'succeeded')
    store.executorSettled(taskA)
    store.sendRequested(taskA)
    store.sendAccepted(taskA)
    store.turnStarted(taskA, 'second-turn')
    const item = message('third-message')
    const send = acceptingTransport(store)
    cacheRuntimeConversationQueuedMessages(taskA, [item])
    attach(taskA, store, send)
    await flushQueue()
    expect(send).not.toHaveBeenCalled()

    store.turnSettled(taskA, 'second-turn', 'succeeded')
    store.syncTranscript(taskA, {
      messages: [],
      running: false,
      turns: [
        { id: 'first-turn', status: 'done', items: [] },
        { id: 'second-turn', status: 'done', items: [] },
      ],
    })
    // The list response arrives before the scheduled queue pump reads lifecycle state.
    store.syncRuntimeTask(taskA, staleRunningTask)
    await flushQueue()

    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ address: taskA, clientUserMessageId: item.id }),
      expect.any(Object)
    )
    expect(getRuntimeConversationQueuedMessages(taskA)[0]).toMatchObject({
      id: item.id,
      status: 'sending',
      awaitingTurnStart: true,
    })
  })

  test('shares the send claim across pane attachments and manual sends while acceptance is pending', async () => {
    const store = idleStore(taskA)
    const queue = [message('pending-1'), message('pending-2')]
    const acceptance = deferredAcceptance()
    const send = vi.fn<SendRuntimePaneMessage>(async request => {
      store.sendRequested(request.address)
      const accepted = await acceptance.promise
      if (accepted) store.sendAccepted(request.address)
      return accepted
    })
    cacheRuntimeConversationQueuedMessages(taskA, queue)
    const { controller } = attach(taskA, store, send)
    const secondPane = attach(taskA, store, send)
    expect(secondPane.controller).toBe(controller)
    const sending = controller.send(queue[0])
    await controller.send(queue[0])
    await controller.send(queue[1])
    await flushQueue()
    expect(send).toHaveBeenCalledTimes(1)

    const turnId = startTurn(store, taskA, queue[0])
    settleTurn(store, taskA, turnId)
    store.executorSettled(taskA)
    await flushQueue()
    expect(send).toHaveBeenCalledTimes(1)

    acceptance.resolve(true)
    await sending
    await flushQueue()
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1][0].clientUserMessageId).toBe(queue[1].id)
  })

  test.each(['accepted', 'queued', 'rejected', 'thrown'] as const)(
    'does not recreate an archived detached task after a late %s response',
    async response => {
      const store = idleStore(taskA)
      const acceptance = deferredAcceptance()
      const queue = [message('archived-in-flight'), message('archived-next')]
      const send = vi.fn<SendRuntimePaneMessage>(async (request, options) => {
        store.sendRequested(request.address)
        const accepted = await acceptance.promise
        if (response === 'queued') {
          options?.onQueued?.({
            accepted: true,
            taskId: request.address.taskId,
            status: 'queued',
            queuePosition: 1,
          })
        }
        if (!accepted) options?.onError?.('Transport unavailable')
        return accepted
      })
      cacheRuntimeConversationQueuedMessages(taskA, queue)
      const { controller, detach } = attach(taskA, store, send)
      const sending = controller.send(queue[0])
      detach()
      await flushQueue()
      expect(send).toHaveBeenCalledTimes(1)

      evictRuntimeConversation(taskA)
      store.remove(taskA)
      await flushQueue()
      expect(getRuntimeConversationMessages(taskA)).toEqual([])
      expect(getRuntimeConversationQueuedMessages(taskA)).toEqual([])
      expect(store.getTask(taskA)).toBeNull()

      if (response === 'thrown') acceptance.reject(new Error('Transport unavailable'))
      else acceptance.resolve(response !== 'rejected')
      await sending
      await flushQueue()

      expect(getRuntimeConversationMessages(taskA)).toEqual([])
      expect(getRuntimeConversationQueuedMessages(taskA)).toEqual([])
      expect(getRuntimeConversationQueuePaused(taskA)).toBe(false)
      expect(store.getTask(taskA)).toBeNull()
      expect(send).toHaveBeenCalledTimes(1)
    }
  )

  test.each(['accepted', 'queued'] as const)(
    'keeps a new generation of the same task independent of a late %s response',
    async response => {
      const store = idleStore(taskA)
      const acceptance = deferredAcceptance()
      const archivedQueue = [message('old-generation-in-flight'), message('old-generation-next')]
      const archivedSend = vi.fn<SendRuntimePaneMessage>(async (request, options) => {
        store.sendRequested(request.address)
        const accepted = await acceptance.promise
        if (response === 'queued') {
          options?.onQueued?.({
            accepted: true,
            taskId: request.address.taskId,
            status: 'queued',
            queuePosition: 1,
          })
        }
        return accepted
      })
      cacheRuntimeConversationQueuedMessages(taskA, archivedQueue)
      const archived = attach(taskA, store, archivedSend)
      const archivedSending = archived.controller.send(archivedQueue[0])
      archived.detach()
      await flushQueue()
      expect(archivedSend).toHaveBeenCalledTimes(1)

      evictRuntimeConversation(taskA)
      store.remove(taskA)
      await flushQueue()
      store.syncRuntimeTask(taskA, {
        taskId: taskA.taskId,
        workspacePath: '/workspace/queue-tests',
        title: 'New task generation',
        runtime: 'codex',
        running: false,
        continuable: true,
      })
      const currentMessage = message('new-generation')
      const currentSend = acceptingTransport(store)
      cacheRuntimeConversationQueuedMessages(taskA, [currentMessage])
      attach(taskA, store, currentSend)
      await flushQueue()

      expect(currentSend).toHaveBeenCalledTimes(1)
      expect(currentSend).toHaveBeenCalledWith(
        expect.objectContaining({ clientUserMessageId: currentMessage.id }),
        expect.any(Object)
      )
      const currentMessages = getRuntimeConversationMessages(taskA)
      const currentQueue = getRuntimeConversationQueuedMessages(taskA)
      const currentLifecycle = store.getTask(taskA)
      const currentRevision = store.getTaskRevision(taskA)
      expect(currentMessages.filter(item => item.role === 'user').map(item => item.id)).toEqual([
        currentMessage.id,
      ])
      expect(currentQueue).toEqual([
        expect.objectContaining({
          id: currentMessage.id,
          status: 'sending',
          awaitingTurnStart: true,
        }),
      ])

      acceptance.resolve(true)
      await archivedSending
      await flushQueue()

      expect(getRuntimeConversationMessages(taskA)).toEqual(currentMessages)
      expect(getRuntimeConversationQueuedMessages(taskA)).toEqual(currentQueue)
      expect(store.getTask(taskA)).toEqual(currentLifecycle)
      expect(store.getTaskRevision(taskA)).toBe(currentRevision)
      expect(currentSend).toHaveBeenCalledTimes(1)
      expect(archivedSend).toHaveBeenCalledTimes(1)
    }
  )

  test.each([false, true])(
    'preserves a paused queue after detach and honors manual-turn resume cancellation=%s',
    async cancelResume => {
      const store = idleStore(taskA)
      const send = acceptingTransport(store)
      cacheRuntimeConversationQueuedMessages(taskA, [message('paused')])
      cacheRuntimeConversationQueuePaused(taskA, true)
      const { controller, detach } = attach(taskA, store, send)
      detach()
      await flushQueue()
      expect(send).not.toHaveBeenCalled()

      controller.resumeAfterTurn(store.getTask(taskA))
      store.sendRequested(taskA)
      store.sendAccepted(taskA)
      await flushQueue()
      expect(getRuntimeConversationQueuePaused(taskA)).toBe(true)
      store.turnStarted(taskA, 'manual-turn')
      await flushQueue()
      expect(send).not.toHaveBeenCalled()
      expect(getRuntimeConversationQueuePaused(taskA)).toBe(true)

      if (cancelResume) {
        controller.cancelResumeAfterTurn()
        store.stopRequested(taskA)
      }
      store.turnSettled(taskA, 'manual-turn', cancelResume ? 'cancelled' : 'succeeded')
      await flushQueue()
      expect(send).not.toHaveBeenCalled()
      expect(getRuntimeConversationQueuePaused(taskA)).toBe(cancelResume)
      store.executorSettled(taskA)
      await flushQueue()
      expect(send).toHaveBeenCalledTimes(cancelResume ? 0 : 1)
    }
  )

  test.each(['before', 'after'] as const)(
    'restores a pending manual-turn resume when cancellation fails %s the turn settles',
    async rollbackTiming => {
      const { controller, detach, store, send, item } = manualResumeFixture()
      await flushQueue()
      const rollback = controller.pauseForCancellation()
      detach()
      await flushQueue()
      expect(send).not.toHaveBeenCalled()

      if (rollbackTiming === 'before') rollback()
      settleTurn(store, taskA, 'manual-turn')
      store.executorSettled(taskA)
      await flushQueue()
      if (rollbackTiming === 'after') {
        expect(getRuntimeConversationQueuePaused(taskA)).toBe(true)
        expect(send).not.toHaveBeenCalled()
        rollback()
        await flushQueue()
      }

      expect(getRuntimeConversationQueuePaused(taskA)).toBe(false)
      expect(send).toHaveBeenCalledTimes(1)
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ clientUserMessageId: item.id }),
        expect.any(Object)
      )
    }
  )

  test('keeps a successful cancellation paused after the manual turn and later turns settle', async () => {
    const { controller, detach, store, send, item } = manualResumeFixture()
    await flushQueue()
    controller.pauseForCancellation()
    store.stopRequested(taskA)
    detach()
    store.turnSettled(taskA, 'manual-turn', 'cancelled')
    store.executorSettled(taskA)
    await flushQueue()
    expect(getRuntimeConversationQueuePaused(taskA)).toBe(true)
    expect(getRuntimeConversationQueuedMessages(taskA)).toEqual([item])
    expect(send).not.toHaveBeenCalled()

    store.turnStarted(taskA, 'later-manual-turn')
    settleTurn(store, taskA, 'later-manual-turn')
    store.executorSettled(taskA)
    await flushQueue()
    expect(getRuntimeConversationQueuePaused(taskA)).toBe(true)
    expect(send).not.toHaveBeenCalled()
  })

  test('ignores an older cancellation rollback after a new manual-turn resume', async () => {
    const { controller, detach, store, send } = manualResumeFixture()
    await flushQueue()
    const rollback = controller.pauseForCancellation()
    detach()
    settleTurn(store, taskA, 'manual-turn')
    store.executorSettled(taskA)
    await flushQueue()

    controller.resumeAfterTurn(store.getTask(taskA))
    rollback()
    await flushQueue()
    expect(getRuntimeConversationQueuePaused(taskA)).toBe(true)
    expect(send).not.toHaveBeenCalled()

    store.sendRequested(taskA)
    store.sendAccepted(taskA)
    store.turnStarted(taskA, 'new-manual-turn')
    await flushQueue()
    expect(send).not.toHaveBeenCalled()
    settleTurn(store, taskA, 'new-manual-turn')
    store.executorSettled(taskA)
    await flushQueue()
    expect(getRuntimeConversationQueuePaused(taskA)).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
  })

  test('ignores an older rollback after a second cancellation pause', async () => {
    const { controller, detach, store, send } = manualResumeFixture()
    await flushQueue()
    const rollback = controller.pauseForCancellation()
    controller.pauseForCancellation()
    rollback()
    detach()
    settleTurn(store, taskA, 'manual-turn')
    store.executorSettled(taskA)
    await flushQueue()

    expect(getRuntimeConversationQueuePaused(taskA)).toBe(true)
    expect(send).not.toHaveBeenCalled()
  })

  test('does not restore a cancelled pending resume after the task is archived', async () => {
    const { controller, detach, store, send } = manualResumeFixture()
    await flushQueue()
    const rollback = controller.pauseForCancellation()
    detach()
    evictRuntimeConversation(taskA)
    store.remove(taskA)
    await flushQueue()
    rollback()
    await flushQueue()

    expect(getRuntimeConversationMessages(taskA)).toEqual([])
    expect(getRuntimeConversationQueuedMessages(taskA)).toEqual([])
    expect(getRuntimeConversationQueuePaused(taskA)).toBe(false)
    expect(store.getTask(taskA)).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })

  test.each([
    ['empty', false],
    ['empty', true],
    ['executor-queued', false],
    ['executor-queued', true],
  ] as const)(
    'does not add a pause to an %s queue (previously paused=%s)',
    async (queueKind, previouslyPaused) => {
      const store = idleStore(taskA)
      const send = acceptingTransport(store)
      const queue =
        queueKind === 'empty' ? [] : [{ ...message('executor-only'), runtimeQueued: true }]
      cacheRuntimeConversationQueuedMessages(taskA, queue)
      cacheRuntimeConversationQueuePaused(taskA, previouslyPaused)
      const { controller, detach } = attach(taskA, store, send)
      const rollback = controller.pauseForCancellation()
      detach()
      await flushQueue()

      expect(getRuntimeConversationQueuePaused(taskA)).toBe(previouslyPaused)
      expect(send).not.toHaveBeenCalled()
      rollback()
      await flushQueue()
      expect(getRuntimeConversationQueuePaused(taskA)).toBe(previouslyPaused)
      expect(getRuntimeConversationQueuedMessages(taskA)).toEqual(queue)
      expect(send).not.toHaveBeenCalled()
    }
  )

  test('retries busy messages only after meaningful lifecycle changes and leaves failed messages alone', async () => {
    const store = idleStore(taskA)
    const send = vi
      .fn<SendRuntimePaneMessage>()
      .mockImplementationOnce(async (_request, options) => {
        options?.onError?.('Runtime task is already running')
        return false
      })
      .mockImplementation(async (_request, options) => {
        options?.onError?.('Transport unavailable')
        return false
      })
    const item = message('busy')
    cacheRuntimeConversationQueuedMessages(taskA, [item])
    const { controller, detach } = attach(taskA, store, send)
    detach()
    await flushQueue()
    expect(send).toHaveBeenCalledTimes(1)
    expect(controller.busyBlocks.has(item.id)).toBe(true)
    expect(getRuntimeConversationQueuedMessages(taskA)[0].status).toBe('queued')

    store.syncRuntimeTask(taskA, {
      taskId: taskA.taskId,
      workspacePath: '/workspace/queue-tests',
      title: 'Updated title only',
      runtime: 'codex',
      running: false,
      continuable: true,
    })
    cacheRuntimeConversationQueuedMessages(taskA, [...getRuntimeConversationQueuedMessages(taskA)])
    await flushQueue()
    expect(send).toHaveBeenCalledTimes(1)

    store.turnStarted(taskA, 'external-turn')
    await flushQueue()
    expect(send).toHaveBeenCalledTimes(1)
    store.turnSettled(taskA, 'external-turn', 'succeeded')
    store.executorSettled(taskA)
    await flushQueue()
    expect(send).toHaveBeenCalledTimes(2)
    expect(getRuntimeConversationQueuedMessages(taskA)[0].status).toBe('failed')
    expect(controller.busyBlocks.has(item.id)).toBe(false)

    store.turnStarted(taskA, 'later-turn')
    store.turnSettled(taskA, 'later-turn', 'succeeded')
    store.executorSettled(taskA)
    await flushQueue()
    expect(send).toHaveBeenCalledTimes(2)
  })

  test.each([true, false])(
    'settles only the rejected follow-up even after detach (failure before queue receipt: %s)',
    async failureFirst => {
      const store = idleStore(taskA)
      const send = acceptingTransport(store)
      const queued = { ...message('follow-up'), runtimeQueued: true, runtimeQueuePosition: 6 }
      const other = { ...message('another'), runtimeQueued: true }
      const { detach } = attach(taskA, store, send)
      cacheRuntimeConversationQueuedMessages(taskA, [other])
      detach()
      const failed = {
        ...store.getTask(taskA)!.task!,
        status: 'failed',
        runtimeHandle: {
          lastTurnId: 'previous-turn',
          startupFailure: { clientUserMessageId: queued.id, code: 'permission_denied' },
        },
      }
      if (failureFirst) store.syncRuntimeTask(taskA, failed)
      await flushQueue()
      store.sendQueued(taskA, 6, queued.id)
      cacheRuntimeConversationQueuedMessages(taskA, [other, queued])
      await flushQueue()
      if (!failureFirst) store.syncRuntimeTask(taskA, failed)
      await flushQueue()
      const rows = getRuntimeConversationQueuedMessages(taskA)
      expect(rows[0]).toEqual(other)
      expect(rows[1]).toMatchObject({
        id: queued.id,
        content: queued.content,
        status: 'failed',
        runtimeQueued: false,
        error: expect.stringMatching(/权限|permissions/i),
      })
      expect(rows[1].runtimeQueuePosition).toBeUndefined()
      expect(store.getTask(taskA)?.execution.phase).toBe('idle')
      expect(send).not.toHaveBeenCalled()
      expect(getRuntimeConversationMessages(taskA)).toEqual([])
    }
  )

  test('does not resubmit executor-queued messages and reconciles their real turn start after detach', async () => {
    const store = idleStore(taskA)
    const item = message('executor-queued')
    const send = vi.fn<SendRuntimePaneMessage>(async (request, options) => {
      store.sendRequested(request.address)
      store.sendQueued(request.address, 2)
      options?.onQueued?.({
        accepted: true,
        taskId: taskA.taskId,
        status: 'queued',
        queuePosition: 2,
      })
      return true
    })
    cacheRuntimeConversationQueuedMessages(taskA, [item])
    const { detach } = attach(taskA, store, send)
    detach()
    await flushQueue()
    expect(send).toHaveBeenCalledTimes(1)
    expect(getRuntimeConversationQueuedMessages(taskA)[0]).toMatchObject({
      id: item.id,
      runtimeQueued: true,
      runtimeQueuePosition: 2,
    })
    expect(getRuntimeConversationMessages(taskA)).toEqual([])

    store.executorSettled(taskA)
    await flushQueue()
    expect(send).toHaveBeenCalledTimes(1)
    startTurn(store, taskA, item)
    await flushQueue()
    expect(send).toHaveBeenCalledTimes(1)
    expect(getRuntimeConversationQueuedMessages(taskA)).toEqual([])
    expect(getRuntimeConversationMessages(taskA).filter(entry => entry.role === 'user')).toEqual([
      expect.objectContaining({ id: item.id, turnId: `turn-${item.id}` }),
    ])
  })

  test.each([false, true])(
    'joins native queue admission and RPC binding in either order, native first: %s',
    async nativeFirst => {
      const store = idleStore(taskA)
      const item = { ...message('native-queued'), runtimeQueued: true }
      const send = acceptingTransport(store)
      cacheRuntimeConversationQueuedMessages(taskA, [item])
      attach(taskA, store, send)
      await flushQueue()
      const handlers = createRuntimeTaskStreamHandlers(taskA, {
        onMessageAction: action => applyRuntimeConversationAction(taskA, action),
      })
      const task = {
        taskId: taskA.taskId,
        workspacePath: '/workspace/queue-tests',
        title: 'Queue test',
        runtime: 'codex',
        executionState: {
          revision: '1',
          phase: 'running' as const,
          turnId: 'native-turn',
          latestTurnId: 'native-turn',
          outcome: null,
        },
      }
      const startNative = () =>
        handlers.onRuntimeTurnUpdated?.({
          taskId: taskA.taskId,
          deviceId: taskA.deviceId,
          status: 'started',
          turnId: 'native-turn',
          task,
        })
      const bindRequest = () =>
        handlers.onChatStart?.({
          ...taskA,
          subtaskId: 'native-turn',
          clientUserMessageId: item.id,
          task,
        })
      if (nativeFirst) startNative()
      else bindRequest()
      await flushQueue()
      expect(getRuntimeConversationQueuedMessages(taskA)).toHaveLength(1)
      if (nativeFirst) bindRequest()
      else startNative()
      await flushQueue()
      expect(getRuntimeConversationQueuedMessages(taskA)).toEqual([])
      expect(getRuntimeConversationMessages(taskA).filter(entry => entry.role === 'user')).toEqual([
        expect.objectContaining({ id: item.id, turnId: 'native-turn' }),
      ])
      expect(send).not.toHaveBeenCalled()
    }
  )

  test('starts a queued initial goal between turns even when the task execution remains running', async () => {
    const store = idleStore(taskA)
    const send = acceptingTransport(store)
    const initialGoal = { objective: 'Continue until complete', tokenBudget: 2000 }
    store.executorStarted(taskA)
    const item = { ...message('initial-goal'), initialGoal }
    cacheRuntimeConversationQueuedMessages(taskA, [item])
    const { detach } = attach(taskA, store, send)
    detach()
    await flushQueue()

    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ address: taskA, clientUserMessageId: item.id, initialGoal }),
      expect.any(Object)
    )
  })
})
