import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  abortRuntimeConversationHydration,
  appendOptimisticRuntimeConversationGuidance,
  applyRuntimeConversationSubagentActivity,
  applyRuntimeConversationAction,
  beginRuntimeConversationHydration,
  beginRuntimeConversationOperation,
  beginRuntimeGoalSnapshot,
  cacheConversationScrollSnapshot,
  cacheConversationVirtualMeasurements,
  cacheRuntimeConversationQueuedMessages,
  cacheRuntimeConversationQueuePaused,
  clearRuntimeConversationCacheForTests,
  completeRuntimeConversationHydration,
  evictRuntimeConversation,
  getConversationScrollSnapshot,
  getConversationVirtualMeasurements,
  getRuntimeConversationCacheStats,
  getRuntimeConversationMessageStructureRevision,
  getRuntimeConversationMetadata,
  getRuntimeConversationMessages,
  getRuntimeConversationMessagesForLogicalAddress,
  getRuntimeConversationQueuedMessages,
  getRuntimeConversationQueuePaused,
  getRuntimeConversationTurns,
  isRuntimeGoalSnapshotCurrent,
  markRuntimeConversationGuidanceInterrupted,
  optimisticallyInterruptRuntimeConversation,
  settleOptimisticallyInterruptedRuntimeConversation,
  reconcileRuntimeConversationSnapshot,
  removeOptimisticRuntimeConversationGuidance,
  reconcileRuntimeConversationQueueAfterTransportReplacement,
  replaceRuntimeConversationSnapshot,
  replaceRuntimeConversationGuidance,
  runtimeConversationSnapshotSettlesLatestTurn,
  subscribeRuntimeConversation,
  settleRuntimeConversationAcceptedMessage,
  settleRuntimeConversationGuidance,
  settleRuntimeConversationSubagents,
  setRuntimeConversationGoal,
  setRuntimeConversationTaskPlan,
  syncRuntimeConversationDeviceAliases,
  takeAppliedRuntimeConversationGuidance,
  takeInterruptedRuntimeConversationGuidance,
  restoreOptimisticallyInterruptedRuntimeConversation,
} from './runtimeConversationCache'
import { getLatestRuntimeLiveActivityFromTurns } from './runtimeThinking'

const address = {
  deviceId: 'device-1',
  taskId: 'task-1',
  workspacePath: '/workspace/one',
}

describe('runtimeConversationCache', () => {
  afterEach(() => {
    clearRuntimeConversationCacheForTests()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  test('keeps transcript data independently from a mounted pane', () => {
    applyRuntimeConversationAction(address, {
      type: 'user_added',
      message: {
        id: 'user-1',
        role: 'user',
        content: 'hello',
        status: 'done',
        createdAt: '2026-07-24T00:00:00.000Z',
      },
    })

    expect(getRuntimeConversationMessages(address)).toHaveLength(1)
  })

  test('shares one conversation cache across executor device aliases', () => {
    syncRuntimeConversationDeviceAliases([
      {
        id: 0,
        device_id: 'electron-local-device',
        name: 'Local Executor',
        status: 'online',
        is_default: true,
        device_type: 'local',
        bind_shell: 'claudecode',
        app_device_id: 'electron-local-device',
        socket_device_id: 'app-record-65',
        runtime_instance_id: 'runtime-local-device',
        runtime_routes: [
          {
            kind: 'local-ipc',
            device_id: 'electron-local-device',
            runtime_device_id: 'app-record-65',
            device_type: 'local',
            name: 'Local Executor',
            status: 'online',
          },
        ],
      },
    ])
    const bindingAddress = {
      deviceId: 'app-record-65',
      taskId: 'task-1',
    }
    const executorAddress = {
      deviceId: 'electron-local-device',
      taskId: 'task-1',
    }
    const listener = vi.fn()
    const unsubscribe = subscribeRuntimeConversation(bindingAddress, listener)

    applyRuntimeConversationAction(executorAddress, {
      type: 'user_added',
      message: {
        id: 'user-1',
        role: 'user',
        content: 'hello through the binding alias',
        status: 'done',
        createdAt: '2026-09-26T00:00:00.000Z',
      },
    })

    expect(getRuntimeConversationMessages(bindingAddress)).toEqual(
      getRuntimeConversationMessages(executorAddress)
    )
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  test('reuses the projection while the canonical turns are unchanged', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-1',
    })

    const projected = getRuntimeConversationMessages(address)
    expect(getRuntimeConversationMessages(address)).toBe(projected)

    applyRuntimeConversationAction(address, {
      type: 'block_updated',
      subtaskId: 'unloaded-turn',
      blockId: 'missing-block',
      updates: { status: 'done' },
    })
    expect(getRuntimeConversationMessages(address)).toBe(projected)

    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'turn-1',
      itemId: 'assistant-1',
      content: 'next',
    })

    const updated = getRuntimeConversationMessages(address)
    expect(updated).not.toBe(projected)
    expect(getRuntimeConversationMessages(address)).toBe(updated)
  })

  test('publishes a completed tool snapshot and patch together', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-1',
    })
    const observed = vi.fn(() => getRuntimeConversationMessages(address).at(-1)?.blocks)
    const unsubscribe = subscribeRuntimeConversation(address, observed)

    applyRuntimeConversationAction(address, {
      type: 'block_updated',
      subtaskId: 'turn-1',
      blockId: 'tool-1',
      snapshotBlock: {
        id: 'tool-1',
        subtaskId: 'turn-1',
        type: 'tool',
        toolName: 'bash',
        status: 'done',
        createdAt: 123,
      },
      updates: { status: 'done', toolOutput: 'finished' },
    })

    expect(observed).toHaveBeenCalledTimes(1)
    expect(observed.mock.results[0].value).toMatchObject([
      { id: 'tool-1', status: 'done', toolOutput: 'finished' },
    ])
    unsubscribe()
  })

  test('reuses the empty projection before a transcript is cached', () => {
    const first = getRuntimeConversationMessages(address)

    expect(first).toEqual([])
    expect(getRuntimeConversationMessages(address)).toBe(first)
  })

  test('resolves the local-device alias to a unique executor conversation', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-1',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'turn-1',
      itemId: 'assistant-1',
      content: 'visible assistant message',
    })

    expect(
      getRuntimeConversationMessagesForLogicalAddress({
        ...address,
        deviceId: 'local-device',
      })
    ).toEqual([
      expect.objectContaining({
        role: 'assistant',
        content: 'visible assistant message',
        turnId: 'turn-1',
      }),
    ])
  })

  test('does not guess between duplicate local task ids', () => {
    for (const deviceId of ['device-1', 'device-2']) {
      const duplicateAddress = { ...address, deviceId }
      applyRuntimeConversationAction(duplicateAddress, {
        type: 'assistant_started',
        taskId: address.taskId,
        subtaskId: `turn-${deviceId}`,
      })
    }

    expect(
      getRuntimeConversationMessagesForLogicalAddress({
        ...address,
        deviceId: 'local-device',
      })
    ).toEqual([])
  })

  test('does not project an empty live-activity row before thinking or tools arrive', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-1',
    })

    expect(getLatestRuntimeLiveActivityFromTurns(getRuntimeConversationTurns(address))).toEqual({
      active: false,
      thinking: '',
      processText: '',
      tools: [],
    })
  })

  test('replaces stale terminal turns with an authoritative idle snapshot', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'stale-turn',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'stale-turn',
      itemId: 'stale-assistant',
      content: 'stale output',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_done',
      subtaskId: 'stale-turn',
    })

    replaceRuntimeConversationSnapshot(address, [
      {
        id: 'server-turn',
        status: 'done',
        items: [
          {
            id: 'server-assistant',
            type: 'assistant_text',
            content: 'authoritative output',
            createdAt: '2026-09-11T00:00:00Z',
          },
        ],
      },
    ])

    expect(getRuntimeConversationTurns(address)).toEqual([
      expect.objectContaining({
        id: 'server-turn',
        items: [expect.objectContaining({ content: 'authoritative output' })],
      }),
    ])
  })

  test('preserves matching terminal turn and block timing when replacing a snapshot', () => {
    reconcileRuntimeConversationSnapshot(address, [
      {
        id: 'stale-turn',
        status: 'done',
        items: [],
      },
      {
        id: 'terminal-turn',
        status: 'done',
        startedAt: 1_790_451_447_483,
        completedAt: 1_790_451_464_910,
        durationMs: 17_427,
        items: [
          {
            id: 'timed-tool',
            type: 'block',
            block: {
              id: 'timed-tool',
              subtaskId: 'terminal-turn',
              type: 'tool',
              toolName: 'exec_command',
              status: 'done',
              createdAt: 1_790_451_449_900,
              completedAt: 1_790_451_464_800,
              durationMs: 14_900,
            },
          },
          {
            id: 'stale-live-tool',
            type: 'block',
            block: {
              id: 'stale-live-tool',
              subtaskId: 'terminal-turn',
              type: 'tool',
              toolName: 'exec_command',
              status: 'done',
              createdAt: 1_790_451_450_000,
            },
          },
        ],
      },
      {
        id: null,
        status: 'pending',
        items: [],
      },
    ])

    replaceRuntimeConversationSnapshot(address, [
      {
        id: 'terminal-turn',
        status: 'done',
        completedAt: null,
        items: [
          {
            id: 'timed-tool',
            type: 'block',
            block: {
              id: 'timed-tool',
              subtaskId: 'terminal-turn',
              type: 'tool',
              toolName: 'exec_command',
              status: 'done',
              createdAt: 1_790_451_449_000,
            },
          },
        ],
      },
    ])

    expect(getRuntimeConversationTurns(address)).toEqual([
      expect.objectContaining({
        id: 'terminal-turn',
        startedAt: 1_790_451_447_483,
        completedAt: 1_790_451_464_910,
        durationMs: 17_427,
        items: [
          expect.objectContaining({
            id: 'timed-tool',
            block: expect.objectContaining({
              createdAt: 1_790_451_449_900,
              completedAt: 1_790_451_464_800,
              durationMs: 14_900,
            }),
          }),
        ],
      }),
    ])
  })

  test('preserves an answered elicitation when terminal history omits its transient form block', () => {
    reconcileRuntimeConversationSnapshot(address, [
      {
        id: 'terminal-turn',
        status: 'done',
        items: [
          {
            id: 'request-user-input-1',
            type: 'block',
            block: {
              id: 'request-user-input-1',
              subtaskId: 'terminal-turn',
              type: 'tool',
              toolName: 'request_user_input',
              status: 'done',
              createdAt: 1_790_451_544_000,
              renderPayload: {
                kind: 'request_user_input',
                request_id: 1,
                questions: [
                  {
                    id: 'audience',
                    question: '访问范围',
                    options: [
                      { label: '所有人', description: 'all' },
                      { label: '仅自己', description: 'owner' },
                    ],
                  },
                ],
                response: {
                  requestId: 1,
                  answers: {
                    audience: { answers: ['仅自己'] },
                  },
                },
              },
            },
          },
          {
            id: 'mcp-call',
            type: 'block',
            block: {
              id: 'mcp-call',
              subtaskId: 'terminal-turn',
              type: 'tool',
              toolName: 'confirm_inner_site_access',
              status: 'done',
              createdAt: 1_790_451_545_000,
            },
          },
        ],
      },
    ])

    replaceRuntimeConversationSnapshot(address, [
      {
        id: 'terminal-turn',
        status: 'done',
        items: [
          {
            id: 'mcp-call',
            type: 'block',
            block: {
              id: 'mcp-call',
              subtaskId: 'terminal-turn',
              type: 'tool',
              toolName: 'confirm_inner_site_access',
              status: 'done',
              createdAt: 1_790_451_545_000,
            },
          },
          {
            id: 'assistant-final',
            type: 'assistant_text',
            content: '完成',
            createdAt: 1_790_451_546_000,
          },
        ],
      },
    ])

    expect(getRuntimeConversationMessages(address)).toEqual([
      expect.objectContaining({
        blocks: expect.arrayContaining([
          expect.objectContaining({
            id: 'request-user-input-1',
            renderPayload: expect.objectContaining({
              response: {
                requestId: 1,
                answers: {
                  audience: { answers: ['仅自己'] },
                },
              },
            }),
          }),
        ]),
      }),
    ])
  })

  test('invalidates a projection when the same snapshot reference is replaced', () => {
    const snapshot = [
      {
        id: 'server-turn',
        status: 'done' as const,
        items: [
          {
            id: 'server-assistant',
            type: 'assistant_text' as const,
            content: 'first projection',
            createdAt: '2026-09-11T00:00:00Z',
          },
        ],
      },
    ]

    replaceRuntimeConversationSnapshot(address, snapshot)
    snapshot[0].items[0].content = 'updated projection'
    replaceRuntimeConversationSnapshot(address, snapshot)

    expect(getRuntimeConversationMessages(address)[0]?.content).toBe('updated projection')
  })

  test.each([
    { name: 'production default', config: undefined, ttlMs: 300_000 },
    {
      name: 'active E2E cadence',
      config: { controlUrl: 'http://127.0.0.1:43111', conversationCacheIdleTtlMs: 10_000 },
      ttlMs: 10_000,
    },
    {
      name: 'disabled E2E',
      config: {
        controlUrl: 'http://127.0.0.1:43111',
        disabled: true,
        conversationCacheIdleTtlMs: 10_000,
      },
      ttlMs: 300_000,
    },
    { name: 'no E2E controller', config: { conversationCacheIdleTtlMs: 10_000 }, ttlMs: 300_000 },
    {
      name: 'nonpositive cadence',
      config: { controlUrl: 'http://127.0.0.1:43111', conversationCacheIdleTtlMs: 0 },
      ttlMs: 300_000,
    },
    {
      name: 'fractional cadence',
      config: { controlUrl: 'http://127.0.0.1:43111', conversationCacheIdleTtlMs: 0.5 },
      ttlMs: 300_000,
    },
    {
      name: 'nonfinite cadence',
      config: { controlUrl: 'http://127.0.0.1:43111', conversationCacheIdleTtlMs: Infinity },
      ttlMs: 300_000,
    },
  ])(
    'evicts an unobserved terminal conversation after the idle ttl: $name',
    ({ config, ttlMs }) => {
      vi.useFakeTimers()
      vi.stubGlobal('__WEWORK_DESKTOP_E2E_RUNTIME_CONFIG__', config)
      applyRuntimeConversationAction(address, {
        type: 'assistant_started',
        taskId: address.taskId,
        subtaskId: 'turn-1',
      })
      applyRuntimeConversationAction(address, {
        type: 'assistant_done',
        subtaskId: 'turn-1',
      })

      vi.advanceTimersByTime(ttlMs - 1)
      expect(getRuntimeConversationCacheStats().messageEntries).toBe(1)

      vi.advanceTimersByTime(1)
      expect(getRuntimeConversationCacheStats().messageEntries).toBe(0)
      vi.useRealTimers()
    }
  )

  test('retains an earlier streaming turn until it settles behind a completed suffix', () => {
    vi.useFakeTimers()
    replaceRuntimeConversationSnapshot(address, [
      { id: 'early', status: 'streaming', items: [] },
      { id: 'later', status: 'done', items: [] },
    ])
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'early',
      itemId: 'reply',
      content: 'Working',
    })
    vi.advanceTimersByTime(300_000)
    expect(getRuntimeConversationTurns(address).map(turn => turn.status)).toEqual([
      'streaming',
      'done',
    ])
    applyRuntimeConversationAction(address, { type: 'assistant_done', subtaskId: 'early' })
    vi.advanceTimersByTime(300_000)
    expect(getRuntimeConversationTurns(address)).toEqual([])
  })

  test('keeps a terminal conversation while a view is subscribed', () => {
    vi.useFakeTimers()
    const unsubscribe = subscribeRuntimeConversation(address, () => undefined)
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-1',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_done',
      subtaskId: 'turn-1',
    })

    vi.advanceTimersByTime(5 * 60 * 1000)
    expect(getRuntimeConversationCacheStats().messageEntries).toBe(1)

    unsubscribe()
    vi.advanceTimersByTime(5 * 60 * 1000)
    expect(getRuntimeConversationCacheStats().messageEntries).toBe(0)
    vi.useRealTimers()
  })

  test('expires a terminal conversation observed only by a board summary', () => {
    vi.useFakeTimers()
    const listener = vi.fn()
    const unsubscribe = subscribeRuntimeConversation(address, listener, {
      retainWhileSubscribed: false,
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-1',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_done',
      subtaskId: 'turn-1',
    })
    listener.mockClear()

    vi.advanceTimersByTime(5 * 60 * 1000)

    expect(getRuntimeConversationCacheStats().messageEntries).toBe(0)
    expect(getRuntimeConversationTurns(address)).toEqual([])
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
    vi.useRealTimers()
  })

  test('keeps a replacement hydration active when the older request resolves later', () => {
    const olderToken = beginRuntimeConversationHydration(address)
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-1',
    })
    abortRuntimeConversationHydration(address, olderToken)

    const replacementToken = beginRuntimeConversationHydration(address)
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'turn-1',
      content: '',
      reasoningChunk: 'replacement request activity',
    })

    abortRuntimeConversationHydration(address, olderToken)
    completeRuntimeConversationHydration(address, replacementToken, [])

    expect(
      getLatestRuntimeLiveActivityFromTurns(getRuntimeConversationTurns(address)).thinking
    ).toBe('replacement request activity')
  })

  test.each(['abort', 'complete'] as const)(
    'keeps task history when an overlapping drawer hydration finishes with %s',
    finish => {
      const drawerToken = beginRuntimeConversationHydration(address)
      applyRuntimeConversationAction(address, {
        type: 'user_added',
        message: {
          id: 'follow-up',
          role: 'user',
          content: 'Buffered follow up',
          status: 'done',
          createdAt: '2026-10-21T00:00:01Z',
        },
      })
      const paneToken = beginRuntimeConversationHydration(address)

      if (finish === 'abort') abortRuntimeConversationHydration(address, drawerToken)
      else completeRuntimeConversationHydration(address, drawerToken, [])

      const messages = completeRuntimeConversationHydration(address, paneToken, [
        {
          id: 'history-turn',
          createdAt: '2026-10-21T00:00:00Z',
          items: [{ id: 'history-text', type: 'assistant_text', content: 'History' }],
          status: 'done',
        },
      ])

      expect(messages.map(message => message.content)).toEqual(['History', 'Buffered follow up'])
      expect(getRuntimeConversationMessages(address)).toBe(messages)
    }
  )

  test('reconciles buffered completion with the canonical hydration snapshot', () => {
    const hydrationToken = beginRuntimeConversationHydration(address)
    const content = 'Completed while the transcript was loading'

    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-1',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'turn-1',
      itemId: 'live-assistant-item',
      content,
      contentMode: 'snapshot',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_done',
      subtaskId: 'turn-1',
    })

    completeRuntimeConversationHydration(address, hydrationToken, [
      {
        id: 'turn-1',
        items: [
          {
            id: 'canonical-assistant-item',
            type: 'assistant_text',
            content,
          },
        ],
        status: 'done',
      },
    ])

    expect(getRuntimeConversationMessages(address)).toMatchObject([
      {
        content,
        status: 'done',
        runtimeDisplayItems: [
          {
            id: 'canonical-assistant-item',
            type: 'assistant_text',
            content,
          },
        ],
      },
    ])
  })

  test.each(['complete', 'abort'])(
    'publishes each live action only once when hydration ends with %s',
    end => {
      const listener = vi.fn()
      const unsubscribe = subscribeRuntimeConversation(address, listener)
      const token = beginRuntimeConversationHydration(address)
      applyRuntimeConversationAction(address, { type: 'assistant_started', subtaskId: 'turn-once' })
      if (end === 'complete') completeRuntimeConversationHydration(address, token, [])
      else abortRuntimeConversationHydration(address, token)
      expect(listener.mock.calls.map(([action]) => action?.type)).toEqual([
        'assistant_started',
        undefined,
      ])
      unsubscribe()
    }
  )

  test('notifies conversation subscribers when the follow-up queue pause changes', () => {
    let notifications = 0
    const unsubscribe = subscribeRuntimeConversation(address, () => {
      notifications += 1
    })

    cacheRuntimeConversationQueuePaused(address, true)
    cacheRuntimeConversationQueuePaused(address, true)
    cacheRuntimeConversationQueuePaused(address, false)

    expect(notifications).toBe(2)
    unsubscribe()
  })

  test('coalesces burst streaming notifications before the terminal update', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'subtask-1',
    })
    const notifications: Array<string | undefined> = []
    const unsubscribe = subscribeRuntimeConversation(address, action => {
      notifications.push(action?.type)
    })

    for (let index = 0; index < 2200; index += 1) {
      applyRuntimeConversationAction(address, {
        type: 'assistant_chunk',
        subtaskId: 'subtask-1',
        itemId: 'assistant-item-1',
        content: 'x',
      })
    }
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'subtask-1',
      itemId: 'assistant-item-1',
      content: 'complete',
      contentMode: 'snapshot',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_done',
      subtaskId: 'subtask-1',
    })

    expect(notifications).toEqual(['assistant_done'])
    expect(getRuntimeConversationMessages(address)).toMatchObject([
      {
        content: 'complete',
        status: 'done',
      },
    ])
    unsubscribe()
  })

  test('cancels a pending streaming notification when bounded eviction removes its turn', () => {
    vi.useFakeTimers()
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'subtask-1',
    })
    const listener = vi.fn()
    const unsubscribe = subscribeRuntimeConversation(address, listener)
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'subtask-1',
      itemId: 'assistant-item-1',
      content: 'pending update',
    })

    expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 100)
    const streamingTimer = setTimeoutSpy.mock.results.at(-1)!.value

    for (let index = 0; index < 50; index += 1) {
      const otherAddress = { ...address, taskId: `other-task-${index}` }
      applyRuntimeConversationAction(otherAddress, {
        type: 'user_added',
        message: {
          id: `other-user-${index}`,
          role: 'user',
          content: `other message ${index}`,
          status: 'done',
        },
      })
    }

    expect(getRuntimeConversationMessages(address)).toEqual([])
    expect(clearTimeoutSpy).toHaveBeenCalledWith(streamingTimer)
    vi.advanceTimersByTime(100)
    expect(listener).not.toHaveBeenCalled()
    unsubscribe()
  })

  test('settles an accepted queued message when its runtime turn starts', () => {
    cacheRuntimeConversationQueuedMessages(address, [
      {
        id: 'accepted-message',
        content: 'first queued message',
        status: 'sending',
        deliveryMode: 'message',
        awaitingTurnStart: true,
        createdAt: '2026-08-09T00:00:00.000Z',
      },
      {
        id: 'next-message',
        content: 'second queued message',
        status: 'queued',
        createdAt: '2026-08-09T00:00:01.000Z',
      },
    ])

    settleRuntimeConversationAcceptedMessage(address)

    expect(getRuntimeConversationQueuedMessages(address)).toEqual([
      expect.objectContaining({
        id: 'next-message',
        status: 'queued',
      }),
    ])
  })

  test('keeps an unaccepted queued send when an unrelated runtime turn starts', () => {
    cacheRuntimeConversationQueuedMessages(address, [
      {
        id: 'in-flight-message',
        content: 'message awaiting executor acceptance',
        status: 'sending',
        deliveryMode: 'message',
        awaitingTurnStart: false,
        createdAt: '2026-08-09T00:00:00.000Z',
      },
    ])

    settleRuntimeConversationAcceptedMessage(address)

    expect(getRuntimeConversationQueuedMessages(address)).toEqual([
      expect.objectContaining({
        id: 'in-flight-message',
        status: 'sending',
      }),
    ])
  })

  test('settles a sent queue item confirmed by transcript hydration without a start event', () => {
    const acceptedMessage = {
      id: 'accepted-message',
      content: 'already completed',
      status: 'sending' as const,
      deliveryMode: 'message' as const,
      awaitingTurnStart: true,
      createdAt: '2026-09-16T00:00:00Z',
    }
    const nextMessage = { ...acceptedMessage, id: 'next-message', status: 'queued' as const }
    cacheRuntimeConversationQueuedMessages(address, [acceptedMessage, nextMessage])
    const token = beginRuntimeConversationHydration(address)

    completeRuntimeConversationHydration(address, token, [
      { id: 'other-turn', clientUserMessageId: 'unrelated-message', status: 'done', items: [] },
    ])
    expect(getRuntimeConversationQueuedMessages(address)).toEqual([acceptedMessage, nextMessage])

    const acceptedToken = beginRuntimeConversationHydration(address)
    completeRuntimeConversationHydration(address, acceptedToken, [
      { id: 'accepted-turn', clientUserMessageId: acceptedMessage.id, status: 'done', items: [] },
    ])

    expect(getRuntimeConversationQueuedMessages(address)).toEqual([nextMessage])
  })

  test('retains unconfirmed sends and removes only accepted sends after transport replacement', () => {
    cacheRuntimeConversationQueuedMessages(address, [
      {
        id: 'accepted-message',
        content: 'already accepted',
        status: 'sending',
        deliveryMode: 'message',
        awaitingTurnStart: true,
        createdAt: '2026-08-21T00:00:00.000Z',
      },
      {
        id: 'interrupted-message',
        content: 'await confirmation after replacement',
        status: 'sending',
        deliveryMode: 'message',
        awaitingTurnStart: false,
        createdAt: '2026-08-21T00:00:01.000Z',
      },
    ])

    reconcileRuntimeConversationQueueAfterTransportReplacement(
      address,
      [
        {
          id: 'turn-1',
          status: 'done',
          clientUserMessageId: 'accepted-message',
          items: [],
        },
      ],
      {
        acceptedClientUserMessageIds: ['accepted-message'],
      }
    )

    expect(getRuntimeConversationQueuedMessages(address)).toEqual([
      {
        id: 'interrupted-message',
        content: 'await confirmation after replacement',
        status: 'sending',
        createdAt: '2026-08-21T00:00:01.000Z',
        deliveryMode: 'message',
        awaitingTurnStart: false,
      },
    ])
  })

  test('receipt confirmation acknowledges off-page sends without requeuing a newer send', () => {
    const queued = ['off-page', 'unconfirmed', 'newer-send'].map(id => ({
      id,
      content: id,
      status: 'sending' as const,
      createdAt: '2026-11-03T00:00:00.000Z',
    }))
    cacheRuntimeConversationQueuedMessages(address, queued)

    reconcileRuntimeConversationQueueAfterTransportReplacement(address, [], {
      acceptedClientUserMessageIds: ['off-page'],
    })

    expect(getRuntimeConversationQueuedMessages(address)).toEqual([queued[1], queued[2]])
  })

  test('preserves a pending send and its queue snapshot when receipts are empty', () => {
    const queued = [
      {
        id: 'accepted-but-not-started',
        content: 'Already queued on the executor',
        status: 'sending' as const,
        deliveryMode: 'message' as const,
        awaitingTurnStart: true,
        createdAt: '2026-11-03T00:00:00.000Z',
      },
    ]
    cacheRuntimeConversationQueuedMessages(address, queued)

    reconcileRuntimeConversationQueueAfterTransportReplacement(address, [], {
      acceptedClientUserMessageIds: [],
    })

    expect(getRuntimeConversationQueuedMessages(address)).toBe(queued)
  })

  test('keeps goal, plan, and subagent state independently from a mounted pane', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeRuntimeConversation(address, listener)
    const emptyMetadata = getRuntimeConversationMetadata(address)

    settleRuntimeConversationSubagents(address)
    expect(getRuntimeConversationMetadata(address)).toBe(emptyMetadata)
    expect(listener).not.toHaveBeenCalled()

    setRuntimeConversationGoal(address, {
      threadId: 'thread-1',
      objective: 'Finish the fix',
      status: 'active',
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    setRuntimeConversationTaskPlan(address, {
      deviceId: address.deviceId,
      taskId: address.taskId,
      turnId: 'turn-1',
      plan: [{ step: 'Implement', status: 'inProgress' }],
    })
    applyRuntimeConversationSubagentActivity(address, {
      deviceId: address.deviceId,
      taskId: address.taskId,
      agentId: 'agent-1',
      agentPath: 'agents/agent-1',
      status: 'running',
    })

    expect(getRuntimeConversationMetadata(address)).toMatchObject({
      goal: { objective: 'Finish the fix', status: 'active' },
      taskPlan: {
        turnId: 'turn-1',
        plan: [{ step: 'Implement', status: 'inProgress' }],
      },
      subagentStatuses: [
        {
          id: 'agent-1',
          agentPath: 'agents/agent-1',
          status: 'running',
        },
      ],
    })

    listener.mockClear()
    settleRuntimeConversationSubagents(address)

    const settledMetadata = getRuntimeConversationMetadata(address)
    expect(settledMetadata.subagentStatuses[0]?.status).toBe('done')
    expect(listener).toHaveBeenCalledTimes(1)

    settleRuntimeConversationSubagents(address)
    expect(getRuntimeConversationMetadata(address)).toBe(settledMetadata)
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  test('bounds subagent status metadata across a long-running conversation', () => {
    for (let index = 0; index < 300; index += 1) {
      applyRuntimeConversationSubagentActivity(address, {
        deviceId: address.deviceId,
        taskId: address.taskId,
        agentId: `agent-${index}`,
        agentPath: `agents/agent-${index}`,
        status: 'done',
        occurredAtMs: index,
      })
    }

    const statuses = getRuntimeConversationMetadata(address).subagentStatuses
    expect(statuses).toHaveLength(256)
    expect(statuses[0]?.id).toBe('agent-299')
    expect(statuses.at(-1)?.id).toBe('agent-44')
  })

  test('retains the newest subagent status when timestamps tie', () => {
    for (let index = 0; index <= 256; index += 1) {
      applyRuntimeConversationSubagentActivity(address, {
        deviceId: address.deviceId,
        taskId: address.taskId,
        agentId: `agent-${index}`,
        agentPath: `agents/agent-${index}`,
        status: 'done',
        occurredAtMs: 1,
      })
    }

    const statuses = getRuntimeConversationMetadata(address).subagentStatuses
    expect(statuses).toHaveLength(256)
    expect(statuses[0]?.id).toBe('agent-256')
    expect(statuses.some(status => status.id === 'agent-0')).toBe(false)
  })

  test.each(['paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'] as const)(
    'accepts a same-time Goal transition to %s and back to active',
    status => {
      const goal = {
        threadId: 'thread-1',
        objective: 'Finish the fix',
        status: 'active' as const,
        tokenBudget: null,
        tokensUsed: 0,
        timeUsedSeconds: 10,
        createdAt: 1,
        updatedAt: 3,
      }
      setRuntimeConversationGoal(address, goal)
      setRuntimeConversationGoal(address, { ...goal, status })
      expect(getRuntimeConversationMetadata(address).goal?.status).toBe(status)

      setRuntimeConversationGoal(address, goal)
      expect(getRuntimeConversationMetadata(address).goal?.status).toBe('active')
    }
  )

  test('does not let an older active Goal snapshot overwrite completion', () => {
    setRuntimeConversationGoal(address, {
      threadId: 'thread-1',
      objective: 'Finish the fix',
      status: 'complete',
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 10,
      createdAt: 1,
      updatedAt: 3,
    })

    setRuntimeConversationGoal(address, {
      threadId: 'thread-1',
      objective: 'Finish the fix',
      status: 'active',
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: 1,
      updatedAt: 2,
    })

    expect(getRuntimeConversationMetadata(address).goal?.status).toBe('complete')
  })

  test('invalidates older Goal snapshot requests when newer state is committed', () => {
    const olderSnapshot = beginRuntimeGoalSnapshot(address)
    const newerSnapshot = beginRuntimeGoalSnapshot(address)

    expect(isRuntimeGoalSnapshotCurrent(address, olderSnapshot)).toBe(false)
    expect(isRuntimeGoalSnapshotCurrent(address, newerSnapshot)).toBe(true)

    const listener = vi.fn()
    const unsubscribe = subscribeRuntimeConversation(address, listener)
    setRuntimeConversationGoal(address, null)

    expect(isRuntimeGoalSnapshotCurrent(address, newerSnapshot)).toBe(false)
    expect(listener).toHaveBeenCalledOnce()

    const metadata = getRuntimeConversationMetadata(address)
    const repeatedSnapshot = beginRuntimeGoalSnapshot(address)
    setRuntimeConversationGoal(address, null)

    expect(isRuntimeGoalSnapshotCurrent(address, repeatedSnapshot)).toBe(false)
    expect(getRuntimeConversationMetadata(address)).toBe(metadata)
    expect(listener).toHaveBeenCalledOnce()
    unsubscribe()
  })

  test('does not reuse Goal snapshot versions after conversation eviction', () => {
    const preEvictionSnapshot = beginRuntimeGoalSnapshot(address)

    evictRuntimeConversation(address)
    const postEvictionSnapshot = beginRuntimeGoalSnapshot(address)

    expect(postEvictionSnapshot).not.toBe(preEvictionSnapshot)
    expect(isRuntimeGoalSnapshotCurrent(address, preEvictionSnapshot)).toBe(false)
    expect(isRuntimeGoalSnapshotCurrent(address, postEvictionSnapshot)).toBe(true)
  })

  test('uses device and task identity across normalized workspace paths', () => {
    applyRuntimeConversationAction(address, {
      type: 'user_added',
      message: {
        id: 'user-1',
        role: 'user',
        content: 'stable identity',
        status: 'done',
        createdAt: '2026-07-24T00:00:00.000Z',
      },
    })

    expect(
      getRuntimeConversationMessages({
        ...address,
        workspacePath: '/workspace/normalized-path',
      })
    ).toHaveLength(1)
  })

  test('reports and evicts canonical conversation entries', () => {
    applyRuntimeConversationAction(address, {
      type: 'user_added',
      message: {
        id: 'user-1',
        role: 'user',
        content: 'retained until archive',
        status: 'done',
        createdAt: '2026-07-24T00:00:00.000Z',
      },
    })

    expect(getRuntimeConversationCacheStats().messageEntries).toBe(1)

    evictRuntimeConversation(address)

    expect(getRuntimeConversationCacheStats().messageEntries).toBe(0)
  })

  test('invalidates only archived operations and keeps a restored task independent', () => {
    const old = beginRuntimeConversationOperation(address)
    const other = beginRuntimeConversationOperation({ ...address, taskId: 'other-task' })

    evictRuntimeConversation(address)
    const restored = beginRuntimeConversationOperation(address)
    old.dispose()

    expect(old.isCurrent()).toBe(false)
    expect(restored.isCurrent()).toBe(true)
    expect(other.isCurrent()).toBe(true)
    restored.dispose()
    other.dispose()
  })

  test('matches pending operations through device aliases registered after send began', () => {
    const operation = beginRuntimeConversationOperation({ ...address, deviceId: 'binding-device' })
    syncRuntimeConversationDeviceAliases([
      {
        id: 0,
        device_id: 'executor-device',
        socket_device_id: 'binding-device',
        name: 'Test executor',
        status: 'online',
        is_default: false,
      },
    ])

    evictRuntimeConversation({ ...address, deviceId: 'executor-device' })

    expect(operation.isCurrent()).toBe(false)
  })

  test('keeps pending writes valid when transcript entries are evicted by LRU', () => {
    const operation = beginRuntimeConversationOperation(address)
    for (let index = 0; index <= 50; index += 1) {
      applyRuntimeConversationAction(
        index === 0 ? address : { ...address, taskId: `lru-task-${index}` },
        {
          type: 'user_added',
          message: {
            id: `lru-user-${index}`,
            role: 'user',
            content: 'test message',
            status: 'done',
            createdAt: '2026-10-19T00:00:00Z',
          },
        }
      )
    }

    expect(getRuntimeConversationMessages(address)).toEqual([])
    expect(operation.isCurrent()).toBe(true)
    operation.dispose()
  })

  test('continues reducing assistant stream events while the pane is unmounted', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: 'task-1',
      subtaskId: 'subtask-1',
      shellType: 'Codex',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'subtask-1',
      itemId: 'assistant-item-1',
      content: 'background output',
    })

    expect(getRuntimeConversationMessages(address)).toMatchObject([
      {
        role: 'assistant',
        content: 'background output',
        status: 'streaming',
      },
    ])
  })

  test('settles an optimistic turn only by its exact client user message id', () => {
    applyRuntimeConversationAction(address, {
      type: 'user_added',
      message: {
        id: 'client-user-2',
        role: 'user',
        content: 'same content',
        status: 'done',
        createdAt: '2026-07-30T00:00:00.000Z',
      },
    })

    expect(
      runtimeConversationSnapshotSettlesLatestTurn(address, [
        {
          id: 'turn-1',
          clientUserMessageId: 'client-user-1',
          items: [],
          status: 'done',
        },
      ])
    ).toBe(false)
    expect(
      runtimeConversationSnapshotSettlesLatestTurn(address, [
        {
          id: 'turn-2',
          clientUserMessageId: 'client-user-2',
          items: [],
          status: 'done',
        },
      ])
    ).toBe(true)
  })

  test('keeps a corrected guidance in place without a continuation user row', () => {
    const guidanceTurn = {
      id: 'turn-1',
      status: 'done' as const,
      items: [
        {
          id: 'active-prompt',
          type: 'user_message' as const,
          message: {
            id: 'active-prompt',
            role: 'user' as const,
            content: 'active prompt',
            status: 'done' as const,
            createdAt: '2026-11-25T00:00:00.000Z',
          },
        },
        {
          id: 'guidance-message',
          type: 'user_message' as const,
          message: {
            id: 'guidance-message',
            role: 'user' as const,
            content: 'original guidance',
            status: 'done' as const,
            createdAt: '2026-11-25T00:00:02.000Z',
            runtimeGuidance: true as const,
          },
        },
        {
          id: 'guidance-done',
          type: 'assistant_text' as const,
          content: 'completed guidance',
          createdAt: '2026-11-25T00:00:03.000Z',
        },
      ],
    }
    reconcileRuntimeConversationSnapshot(address, [guidanceTurn as never])
    replaceRuntimeConversationGuidance(address, {
      id: 'guidance-message',
      role: 'user',
      content: 'corrected guidance',
      status: 'done',
      createdAt: '2026-11-25T00:00:02.000Z',
      turnId: 'turn-1',
      runtimeGuidance: true,
    })

    // The runtime echoes the continuation as its own turn. Its prompt is
    // suppressed, so the corrected guidance remains the only user row.
    reconcileRuntimeConversationSnapshot(address, [
      {
        ...guidanceTurn,
        items: guidanceTurn.items.map(item =>
          item.id === 'guidance-message'
            ? {
                ...item,
                message: { ...item.message, content: 'corrected guidance' },
              }
            : item
        ),
      } as never,
      {
        id: 'turn-2',
        clientUserMessageId: 'correction-message',
        status: 'done' as const,
        items: [
          {
            id: 'correction-done',
            type: 'assistant_text' as const,
            content: 'correction completed',
            createdAt: '2026-11-25T00:00:05.000Z',
          },
        ],
      } as never,
    ])

    const users = getRuntimeConversationMessages(address).filter(message => message.role === 'user')
    expect(users.map(message => [message.id, message.content])).toEqual([
      ['active-prompt', 'active prompt'],
      ['guidance-message', 'corrected guidance'],
    ])
  })

  test('settles a bound turn only when the same real turn id is complete', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-2',
    })

    expect(
      runtimeConversationSnapshotSettlesLatestTurn(address, [
        { id: 'turn-1', items: [], status: 'done' },
      ])
    ).toBe(false)
    expect(
      runtimeConversationSnapshotSettlesLatestTurn(address, [
        { id: 'turn-2', items: [], status: 'streaming' },
      ])
    ).toBe(false)
    expect(
      runtimeConversationSnapshotSettlesLatestTurn(address, [
        { id: 'turn-2', items: [], status: 'done' },
      ])
    ).toBe(true)
  })

  test('settles background guidance into the conversation cache until transcript refresh', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'subtask-1',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'subtask-1',
      itemId: 'assistant-item-1',
      content: 'working',
    })
    cacheRuntimeConversationQueuedMessages(address, [
      {
        id: 'client-guidance-1',
        content: 'follow the updated direction',
        status: 'sending',
        deliveryMode: 'guidance',
        createdAt: '2026-07-27T00:00:01.000Z',
      },
    ])

    const settled = settleRuntimeConversationGuidance(address, {
      taskId: address.taskId,
      deviceId: address.deviceId,
      subtaskId: 'subtask-1',
      guidanceId: 'runtime-guidance-1',
      clientGuidanceId: 'client-guidance-1',
      message: 'follow the updated direction',
      appliedAtMs: Date.parse('2026-07-27T00:00:02.000Z'),
    })

    expect(settled?.id).toBe('client-guidance-1')
    expect(getRuntimeConversationQueuedMessages(address)).toEqual([])
    expect(getRuntimeConversationMessages(address)).toMatchObject([
      {
        role: 'assistant',
        content: 'working',
        status: 'done',
        runtimeGuidanceSplitBefore: true,
      },
      {
        id: 'client-guidance-1',
        role: 'user',
        content: 'follow the updated direction',
        status: 'done',
        createdAt: '2026-07-27T00:00:02.000Z',
        runtimeGuidance: true,
      },
      {
        role: 'assistant',
        content: '',
        status: 'streaming',
        subtaskId: 'subtask-1',
        runtimeGuidanceContinuation: true,
      },
    ])

    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'subtask-1',
      itemId: 'assistant-item-2',
      content: ' after guidance',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_done',
      subtaskId: 'subtask-1',
    })

    expect(getRuntimeConversationMessages(address).map(message => message.content)).toEqual([
      'working',
      'follow the updated direction',
      ' after guidance',
    ])
  })

  test('places executor-originated guidance at its applied position without a frontend queue item', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'subtask-1',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'subtask-1',
      itemId: 'assistant-item-1',
      content: 'working',
    })

    const settled = settleRuntimeConversationGuidance(address, {
      taskId: address.taskId,
      deviceId: address.deviceId,
      subtaskId: 'subtask-1',
      guidanceId: 'runtime-guidance-1',
      clientGuidanceId: 'supervisor-correction-1',
      message: 'Return to the required language.',
      appliedAtMs: Date.parse('2026-07-27T00:00:02.000Z'),
    })

    expect(settled?.id).toBe('supervisor-correction-1')
    expect(getRuntimeConversationMessages(address).map(message => message.content)).toEqual([
      'working',
      'Return to the required language.',
      '',
    ])
  })

  test('keeps late-delivered pre-guidance blocks before the applied guidance', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'subtask-1',
    })
    const guidance = {
      id: 'client-guidance-1',
      content: 'follow the updated direction',
      status: 'sending' as const,
      deliveryMode: 'guidance' as const,
      createdAt: '2026-07-27T00:00:01.000Z',
    }
    appendOptimisticRuntimeConversationGuidance(address, 'subtask-1', guidance, 'steer')
    cacheRuntimeConversationQueuedMessages(address, [guidance])
    settleRuntimeConversationGuidance(address, {
      taskId: address.taskId,
      deviceId: address.deviceId,
      subtaskId: 'subtask-1',
      guidanceId: 'runtime-guidance-1',
      clientGuidanceId: guidance.id,
      message: guidance.content,
      appliedAtMs: Date.parse('2026-07-27T00:00:02.000Z'),
    })

    applyRuntimeConversationAction(address, {
      type: 'block_created',
      subtaskId: 'subtask-1',
      block: {
        id: 'pre-guidance-text',
        subtaskId: 'subtask-1',
        type: 'text',
        content: 'working before guidance',
        status: 'done',
        createdAt: Date.parse('2026-07-27T00:00:01.500Z'),
      },
    })
    applyRuntimeConversationAction(address, {
      type: 'block_created',
      subtaskId: 'subtask-1',
      block: {
        id: 'post-guidance-tool',
        subtaskId: 'subtask-1',
        type: 'tool',
        toolName: 'bash',
        status: 'streaming',
        createdAt: Date.parse('2026-07-27T00:00:02.500Z'),
      },
    })

    expect(getRuntimeConversationMessages(address)).toMatchObject([
      {
        role: 'assistant',
        runtimeGuidanceSplitBefore: true,
        blocks: [{ id: 'pre-guidance-text' }],
      },
      {
        id: guidance.id,
        role: 'user',
        runtimeGuidance: true,
      },
      {
        role: 'assistant',
        runtimeGuidanceContinuation: true,
        blocks: [
          {
            type: 'tool',
            toolName: 'conversation_guidance',
          },
          {
            id: 'post-guidance-tool',
          },
        ],
      },
    ])
  })

  test('settles an optimistic guidance message into the active turn without duplicating its id', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'previous-turn',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'subtask-1',
    })
    applyRuntimeConversationAction(address, {
      type: 'user_added',
      message: {
        id: 'client-guidance-1',
        role: 'user',
        content: 'follow the updated direction',
        status: 'done',
        createdAt: '2026-07-27T00:00:01.000Z',
      },
    })
    cacheRuntimeConversationQueuedMessages(address, [
      {
        id: 'client-guidance-1',
        content: 'follow the updated direction',
        status: 'sending',
        deliveryMode: 'guidance',
        createdAt: '2026-07-27T00:00:01.000Z',
      },
    ])

    const settled = settleRuntimeConversationGuidance(address, {
      taskId: address.taskId,
      deviceId: address.deviceId,
      subtaskId: 'subtask-1',
      guidanceId: 'runtime-guidance-1',
      clientGuidanceId: 'client-guidance-1',
      message: 'follow the updated direction',
      appliedAtMs: Date.parse('2026-07-27T00:00:02.000Z'),
    })

    // A late turn/steer receipt must not revert this applied item to pending.
    expect(settled).toBeTruthy()
    const listener = vi.fn()
    const unsubscribe = subscribeRuntimeConversation(address, listener)
    try {
      appendOptimisticRuntimeConversationGuidance(address, 'subtask-1', settled!, 'steer')
      appendOptimisticRuntimeConversationGuidance(address, 'previous-turn', settled!, 'steer')
      expect(listener).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
    const guidanceMessages = getRuntimeConversationMessages(address).filter(
      message => message.id === 'client-guidance-1'
    )
    expect(guidanceMessages).toHaveLength(1)
    expect(guidanceMessages[0]).toMatchObject({
      status: 'done',
      runtimeGuidance: true,
      subtaskId: 'subtask-1',
      turnId: 'subtask-1',
    })
  })

  test('inserts guidance optimistically and rebinds it to the accepted turn', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-stale',
    })
    const guidance = {
      id: 'client-guidance-rebound',
      content: 'Use the safer approach',
      status: 'sending' as const,
      deliveryMode: 'guidance' as const,
      createdAt: '2026-08-02T12:00:00.000Z',
    }

    appendOptimisticRuntimeConversationGuidance(address, 'turn-stale', guidance)
    expect(
      getRuntimeConversationMessages(address).find(
        message => message.id === 'client-guidance-rebound'
      )
    ).toMatchObject({
      status: 'pending',
      runtimeGuidance: true,
      turnId: 'turn-stale',
    })

    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-actual',
    })
    appendOptimisticRuntimeConversationGuidance(address, 'turn-actual', guidance)

    const rebound = getRuntimeConversationMessages(address).filter(
      message => message.id === 'client-guidance-rebound'
    )
    expect(rebound).toHaveLength(1)
    expect(rebound[0]).toMatchObject({
      status: 'pending',
      runtimeGuidance: true,
      turnId: 'turn-actual',
    })
    expect(
      getRuntimeConversationMessages(address)
        .flatMap(message => message.blocks ?? [])
        .find(block => block.toolName === 'conversation_guidance')
    ).toMatchObject({
      status: 'streaming',
    })

    removeOptimisticRuntimeConversationGuidance(address, guidance.id)
    expect(
      getRuntimeConversationMessages(address).some(message => message.id === guidance.id)
    ).toBe(false)
  })

  test('optimistically interrupts the active turn and can restore it after rejection', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-running',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      taskId: address.taskId,
      subtaskId: 'turn-running',
      itemId: 'assistant-1',
      content: 'Working',
    })

    const interruption = optimisticallyInterruptRuntimeConversation(address)
    expect(interruption).toMatchObject({
      turnId: 'turn-running',
      status: 'streaming',
    })
    expect(getRuntimeConversationMessages(address).at(-1)).toMatchObject({
      runtimeStatus: 'cancelled',
      stoppedNotice: true,
    })

    restoreOptimisticallyInterruptedRuntimeConversation(address, interruption!)
    expect(getRuntimeConversationMessages(address).at(-1)).toMatchObject({
      runtimeStatus: 'streaming',
    })
  })

  test('keeps an acknowledged cancelled turn stopped when late stream events bind it', () => {
    applyRuntimeConversationAction(address, {
      type: 'user_added',
      message: {
        id: 'client-user-cancelled',
        role: 'user',
        content: 'Stop before the assistant starts',
        status: 'done',
      },
    })

    const interruption = optimisticallyInterruptRuntimeConversation(address)
    expect(interruption).toMatchObject({
      turnId: null,
      clientUserMessageId: 'client-user-cancelled',
      status: 'pending',
    })
    settleOptimisticallyInterruptedRuntimeConversation(address, interruption!)

    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-late',
      clientUserMessageId: 'client-user-cancelled',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'turn-late',
      itemId: 'assistant-late',
      content: 'Late content',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_done',
      subtaskId: 'turn-late',
      itemId: 'assistant-late',
      content: 'Late completion',
    })

    expect(getRuntimeConversationMessages(address)).toEqual([
      expect.objectContaining({
        id: 'client-user-cancelled',
        role: 'user',
      }),
      expect.objectContaining({
        role: 'assistant',
        runtimeStatus: 'cancelled',
        stoppedNotice: true,
        content: '',
      }),
    ])
  })

  test('records terminal completion while an optimistic cancellation awaits acknowledgement', () => {
    applyRuntimeConversationAction(address, {
      type: 'user_added',
      message: {
        id: 'client-user-completes',
        role: 'user',
        content: 'Finish before the cancellation acknowledgement',
        status: 'done',
      },
    })

    const interruption = optimisticallyInterruptRuntimeConversation(address)
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-completes',
      clientUserMessageId: 'client-user-completes',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_done',
      subtaskId: 'turn-completes',
      itemId: 'assistant-completes',
      content: 'Completed response',
    })

    expect(interruption).toMatchObject({ terminalObserved: true })
    expect(getRuntimeConversationMessages(address)).toEqual([
      expect.objectContaining({
        id: 'client-user-completes',
        role: 'user',
      }),
      expect.objectContaining({
        role: 'assistant',
        runtimeStatus: 'done',
        content: 'Completed response',
      }),
    ])
  })

  test.each([
    {
      type: 'assistant_done' as const,
      itemId: 'old-answer',
      content: 'Stale completion',
    },
    {
      type: 'assistant_error' as const,
      error: 'stale failure',
      errorType: 'runtime_error',
    },
  ])('ignores a late $type from another turn during cancellation', terminalAction => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-old',
    })
    applyRuntimeConversationAction(address, {
      type: 'user_added',
      message: {
        id: 'client-user-current',
        role: 'user',
        content: 'Stop this prompt',
        status: 'done',
      },
    })

    const interruption = optimisticallyInterruptRuntimeConversation(address)
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-current',
      clientUserMessageId: 'client-user-current',
    })
    applyRuntimeConversationAction(address, {
      ...terminalAction,
      subtaskId: 'turn-old',
    })

    expect(interruption).toMatchObject({ terminalObserved: false })
    expect(getRuntimeConversationTurns(address).at(-1)).toMatchObject({
      id: 'turn-current',
      status: 'cancelled',
      stoppedNotice: true,
    })
  })

  test('ignores a late cancellation from another turn when cancellation is rejected', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-old',
    })
    applyRuntimeConversationAction(address, {
      type: 'user_added',
      message: {
        id: 'client-user-current-cancel',
        role: 'user',
        content: 'Keep this prompt after rejection',
        status: 'done',
      },
    })

    const interruption = optimisticallyInterruptRuntimeConversation(address)
    applyRuntimeConversationAction(address, {
      type: 'assistant_cancelled',
      subtaskId: 'turn-old',
    })

    expect(interruption).toMatchObject({ terminalObserved: false })
    restoreOptimisticallyInterruptedRuntimeConversation(address, interruption!)
    expect(getRuntimeConversationTurns(address).at(-1)).toMatchObject({
      id: null,
      clientUserMessageId: 'client-user-current-cancel',
      status: 'pending',
    })
  })

  test('keeps a cancelled turn stopped when a late assistant error arrives', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-cancelled',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_cancelled',
      subtaskId: 'turn-cancelled',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_error',
      subtaskId: 'turn-cancelled',
      error: 'late upstream failure',
      errorType: 'runtime_error',
    })

    expect(getRuntimeConversationMessages(address)).toEqual([
      expect.objectContaining({
        role: 'assistant',
        runtimeStatus: 'cancelled',
        stoppedNotice: true,
        error: undefined,
      }),
    ])
  })

  test('preserves multiple guidance messages applied during one assistant turn', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'subtask-1',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'subtask-1',
      itemId: 'assistant-item-1',
      content: 'working',
    })
    cacheRuntimeConversationQueuedMessages(address, [
      {
        id: 'client-guidance-1',
        content: 'first direction',
        status: 'sending',
        deliveryMode: 'guidance',
        createdAt: '2026-07-27T00:00:01.000Z',
      },
    ])
    settleRuntimeConversationGuidance(address, {
      taskId: address.taskId,
      deviceId: address.deviceId,
      subtaskId: 'subtask-1',
      guidanceId: 'client-guidance-1',
      clientGuidanceId: 'client-guidance-1',
      message: 'first direction',
      appliedAtMs: Date.parse('2026-07-27T00:00:02.000Z'),
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'subtask-1',
      itemId: 'assistant-item-2',
      content: ' after first',
    })

    cacheRuntimeConversationQueuedMessages(address, [
      {
        id: 'client-guidance-2',
        content: 'second direction',
        status: 'sending',
        deliveryMode: 'guidance',
        createdAt: '2026-07-27T00:00:03.000Z',
      },
    ])
    settleRuntimeConversationGuidance(address, {
      taskId: address.taskId,
      deviceId: address.deviceId,
      subtaskId: 'subtask-1',
      guidanceId: 'client-guidance-2',
      clientGuidanceId: 'client-guidance-2',
      message: 'second direction',
      appliedAtMs: Date.parse('2026-07-27T00:00:04.000Z'),
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'subtask-1',
      itemId: 'assistant-item-3',
      content: ' after second',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_done',
      subtaskId: 'subtask-1',
    })

    expect(getRuntimeConversationMessages(address).map(message => message.content)).toEqual([
      'working',
      'first direction',
      ' after first',
      'second direction',
      ' after second',
    ])
  })

  test('uses a valid timestamp when the runtime guidance timestamp is non-finite', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'subtask-1',
    })
    cacheRuntimeConversationQueuedMessages(address, [
      {
        id: 'client-guidance-1',
        content: 'follow the updated direction',
        status: 'sending',
        deliveryMode: 'guidance',
        createdAt: '2026-07-27T00:00:01.000Z',
      },
    ])

    expect(() =>
      settleRuntimeConversationGuidance(address, {
        taskId: address.taskId,
        deviceId: address.deviceId,
        subtaskId: 'subtask-1',
        guidanceId: 'client-guidance-1',
        clientGuidanceId: 'client-guidance-1',
        message: 'follow the updated direction',
        appliedAtMs: Number.NaN,
      })
    ).not.toThrow()

    const [guidanceMessage] = getRuntimeConversationMessages(address)
    expect(guidanceMessage?.runtimeGuidance).toBe(true)
    expect(Number.isFinite(Date.parse(guidanceMessage?.createdAt ?? ''))).toBe(true)
  })

  test('keeps a canonical guided turn warm under cache pressure', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'subtask-1',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'subtask-1',
      itemId: 'assistant-item-1',
      content: 'working',
    })
    cacheRuntimeConversationQueuedMessages(address, [
      {
        id: 'client-guidance-1',
        content: 'follow the updated direction',
        status: 'sending',
        deliveryMode: 'guidance',
        createdAt: '2026-07-27T00:00:01.000Z',
      },
    ])
    settleRuntimeConversationGuidance(address, {
      taskId: address.taskId,
      deviceId: address.deviceId,
      subtaskId: 'subtask-1',
      guidanceId: 'runtime-guidance-1',
      clientGuidanceId: 'client-guidance-1',
      message: 'follow the updated direction',
      appliedAtMs: Date.parse('2026-07-27T00:00:02.000Z'),
    })

    for (let index = 0; index < 50; index += 1) {
      const otherAddress = { ...address, taskId: `other-task-${index}` }
      applyRuntimeConversationAction(otherAddress, {
        type: 'assistant_started',
        taskId: otherAddress.taskId,
        subtaskId: `other-subtask-${index}`,
      })
      applyRuntimeConversationAction(otherAddress, {
        type: 'assistant_chunk',
        subtaskId: `other-subtask-${index}`,
        itemId: `other-assistant-${index}`,
        content: 'other output',
      })
      cacheRuntimeConversationQueuedMessages(otherAddress, [
        {
          id: `other-guidance-${index}`,
          content: 'other guidance',
          status: 'sending',
          deliveryMode: 'guidance',
          createdAt: '2026-07-27T00:00:01.000Z',
        },
      ])
      settleRuntimeConversationGuidance(otherAddress, {
        taskId: otherAddress.taskId,
        deviceId: otherAddress.deviceId,
        guidanceId: `other-guidance-${index}`,
        clientGuidanceId: `other-guidance-${index}`,
        message: 'other guidance',
        appliedAtMs: Date.parse('2026-07-27T00:00:02.000Z'),
      })
      applyRuntimeConversationAction(address, {
        type: 'assistant_chunk',
        subtaskId: 'subtask-1',
        itemId: 'assistant-item-2',
        content: ` update ${index}`,
      })
    }

    applyRuntimeConversationAction(address, {
      type: 'assistant_done',
      subtaskId: 'subtask-1',
    })

    const messages = getRuntimeConversationMessages(address)
    expect(messages.slice(0, 2).map(message => message.content)).toEqual([
      'working',
      'follow the updated direction',
    ])
    expect(messages[2].content).toContain(' update 0')
    expect(messages[2].content).toContain(' update 49')
  })

  test('returns an applied guidance to only one subscriber', () => {
    cacheRuntimeConversationQueuedMessages(address, [
      {
        id: 'client-guidance-1',
        content: 'follow the updated direction',
        status: 'sending',
        deliveryMode: 'guidance',
        createdAt: '2026-07-27T00:00:01.000Z',
      },
    ])
    const payload = {
      taskId: address.taskId,
      deviceId: address.deviceId,
      guidanceId: 'client-guidance-1',
      clientGuidanceId: 'client-guidance-1',
      message: 'follow the updated direction',
      appliedAtMs: Date.now(),
    }

    expect(takeAppliedRuntimeConversationGuidance(address, payload)).not.toBeNull()
    expect(takeAppliedRuntimeConversationGuidance(address, payload)).toBeNull()
    expect(getRuntimeConversationMessages(address)).toEqual([])
  })

  test('bounds cached transcripts when many conversations are opened', () => {
    for (let index = 0; index <= 50; index += 1) {
      applyRuntimeConversationAction(
        { ...address, taskId: `task-${index}` },
        {
          type: 'user_added',
          message: {
            id: `user-${index}`,
            role: 'user',
            content: `message ${index}`,
            status: 'done',
            createdAt: '2026-07-24T00:00:00.000Z',
          },
        }
      )
    }

    expect(getRuntimeConversationMessages({ ...address, taskId: 'task-0' })).toEqual([])
    expect(getRuntimeConversationMessages({ ...address, taskId: 'task-50' })).toHaveLength(1)
  })

  test('evicts transcript and view state immediately when a task is archived', () => {
    applyRuntimeConversationAction(address, {
      type: 'user_added',
      message: {
        id: 'user-1',
        role: 'user',
        content: 'archived content',
        status: 'done',
        createdAt: '2026-07-24T00:00:00.000Z',
      },
    })
    cacheConversationScrollSnapshot('device-1:task-1', {
      distanceFromBottomPx: 240,
      pinnedToBottom: false,
    })
    cacheConversationVirtualMeasurements('device-1:task-1', [
      { index: 0, key: 'user-1', start: 0, end: 120, size: 120, lane: 0 },
    ])
    cacheRuntimeConversationQueuedMessages(address, [
      {
        id: 'queued-1',
        content: 'follow up',
        status: 'queued',
        createdAt: '2026-07-27T00:00:00.000Z',
      },
    ])
    cacheRuntimeConversationQueuePaused(address, true)
    markRuntimeConversationGuidanceInterrupted(address, ['client-guidance-1'])

    evictRuntimeConversation(address)

    expect(getRuntimeConversationMessages(address)).toEqual([])
    expect(getRuntimeConversationQueuedMessages(address)).toEqual([])
    expect(getRuntimeConversationQueuePaused(address)).toBe(false)
    expect(getConversationScrollSnapshot('device-1:task-1')).toBeUndefined()
    expect(getConversationVirtualMeasurements('device-1:task-1')).toBeUndefined()
    expect(takeInterruptedRuntimeConversationGuidance(address, 'client-guidance-1')).toBe(false)
  })

  test('message structure revision stays constant on streaming deltas and bumps on structural changes', () => {
    applyRuntimeConversationAction(address, {
      type: 'user_added',
      message: {
        id: 'u-1',
        role: 'user',
        content: 'hello',
        status: 'done',
        createdAt: '2026-07-27T00:00:00.000Z',
      },
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: address.taskId,
      subtaskId: 'turn-1',
    })
    const revAfterStart = getRuntimeConversationMessageStructureRevision(address)
    expect(revAfterStart).toBeGreaterThan(0)

    for (let i = 0; i < 20; i += 1) {
      applyRuntimeConversationAction(address, {
        type: 'assistant_chunk',
        taskId: address.taskId,
        subtaskId: 'turn-1',
        itemId: 'item-1',
        content: `delta-${i} `,
      })
    }
    const streamed = getRuntimeConversationMessages(address).find(m => m.role === 'assistant')
    expect(streamed?.content).toContain('delta-0')
    expect(streamed?.content).toContain('delta-19')
    expect(getRuntimeConversationMessageStructureRevision(address)).toBe(revAfterStart)

    applyRuntimeConversationAction(address, {
      type: 'assistant_done',
      taskId: address.taskId,
      subtaskId: 'turn-1',
      content: 'final reply',
    })
    expect(getRuntimeConversationMessageStructureRevision(address)).toBeGreaterThan(revAfterStart)
  })
})
