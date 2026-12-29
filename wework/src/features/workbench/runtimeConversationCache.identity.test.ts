// @vitest-environment node

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DeviceInfo, RuntimeTaskAddress } from '@/types/api'
import type { RuntimeConversationTurn, RuntimePaneQueuedMessage } from '@/types/workbench'
import {
  applyRuntimeConversationAction,
  adoptRuntimeConversationThread,
  applyRuntimeConversationSubagentActivity,
  beginRuntimeConversationHydration,
  cacheConversationScrollSnapshot,
  cacheRuntimeConversationQueuedMessages,
  clearRuntimeConversationCacheForTests,
  completeRuntimeConversationHydration,
  evictRuntimeConversation,
  getConversationScrollSnapshot,
  getRuntimeConversationHandoffSegments,
  getRuntimeConversationCacheStats,
  getRuntimeConversationMessages,
  getRuntimeConversationMetadata,
  getRuntimeConversationQueuedMessages,
  getRuntimeConversationTurns,
  replaceRuntimeConversationSnapshot,
  runtimeConversationKey,
  setRuntimeConversationGoal,
  setRuntimeConversationHandoffSegments,
  subscribeRuntimeConversation,
  syncRuntimeConversationDeviceAliases,
} from './runtimeConversationCache'
import { synchronizeRuntimeConversation } from './runtimeConversationSynchronization'

const canonical = { deviceId: 'electron-local', taskId: 'task-1' }
const alias = { ...canonical, deviceId: 'app-record-65' }
const device: DeviceInfo = {
  id: 65,
  device_id: canonical.deviceId,
  socket_device_id: alias.deviceId,
  runtime_instance_id: 'runtime-local',
  name: 'Local Executor',
  status: 'online',
  is_default: true,
  device_type: 'local',
  bind_shell: 'codex',
}

function turns(content: string, status: RuntimeConversationTurn['status'] = 'streaming') {
  return [
    {
      id: 'turn-1',
      status,
      items: [{ id: 'text-1', type: 'assistant_text', content }],
    },
  ] satisfies RuntimeConversationTurn[]
}

function queue(id: string, content = id): RuntimePaneQueuedMessage {
  return { id, content, status: 'queued', createdAt: '2026-10-16T00:00:00Z' }
}

describe('runtime conversation identity synchronization', () => {
  it.each([
    [alias, canonical],
    [canonical, alias],
  ])('rejects a superseded turn when %o is merged into the same thread', (stale, current) => {
    replaceRuntimeConversationSnapshot(stale, turns('Retired'))
    completeRuntimeConversationHydration(
      current,
      beginRuntimeConversationHydration(current),
      [],
      'thread',
      ['turn-1']
    )
    syncRuntimeConversationDeviceAliases([device])
    applyRuntimeConversationAction(current, { type: 'assistant_started', subtaskId: 'next' })
    expect(getRuntimeConversationTurns(canonical).map(turn => turn.id)).toEqual(['next'])
  })

  it('retains only the latest handoff attempt when device aliases converge', () => {
    const failed = {
      taskId: canonical.taskId,
      segmentSeq: 1,
      segmentId: 'segment',
      runtime: 'claude_code' as const,
      modelLabel: 'Example',
      handoffReason: 'provider_switch',
      startedAt: 1,
      firstTurnId: 'turn-1',
      executionState: 'failed' as const,
    }
    setRuntimeConversationHandoffSegments(alias, [failed])
    replaceRuntimeConversationSnapshot(alias, turns('Failed', 'done'))
    setRuntimeConversationHandoffSegments(canonical, [
      {
        ...failed,
        firstTurnId: 'turn-2',
        handoffMeta: { retryAttempt: 1 },
        executionState: 'completed',
      },
    ])
    replaceRuntimeConversationSnapshot(canonical, [{ ...turns('Retry', 'done')[0], id: 'turn-2' }])
    syncRuntimeConversationDeviceAliases([device])
    expect(getRuntimeConversationMessages(canonical).map(message => message.content)).toEqual([
      'Retry',
    ])
  })

  it.each([alias, canonical])('retains late retry markers from either device alias %o', source => {
    const segment = {
      taskId: canonical.taskId,
      segmentSeq: 1,
      segmentId: 'segment',
      runtime: 'claude_code' as const,
      modelLabel: 'Example',
      handoffReason: 'provider_switch',
      startedAt: 1,
      executionState: 'failed' as const,
      sourceClientMessageId: 'original',
    }
    const attempt = (n: number) => ({
      ...segment,
      firstTurnId: 'turn-' + n,
      handoffMeta: { retryAttempt: n, retryClientMessageId: 'retry-' + n },
    })
    setRuntimeConversationHandoffSegments(source, [
      { ...segment, firstTurnId: 'turn-0' },
      attempt(1),
      attempt(2),
    ])
    setRuntimeConversationHandoffSegments(source === alias ? canonical : alias, [attempt(2)])
    syncRuntimeConversationDeviceAliases([device])
    const index = getRuntimeConversationMetadata(canonical).handoffSegments
    for (const id of ['original', 'retry-1']) {
      expect(
        index.reconcileNavigation([
          { id, turnIndex: 2, messageIndex: 4, promptPreview: 'Review' },
        ])[0].turnId
      ).toBe('turn-2')
    }
  })

  it('keeps the edited Claude divider and session when earlier attempts and revisions arrive late', async () => {
    const claude = { ...canonical, runtime: 'claude_code' as const }
    const response = (content: string) => ({
      runtime: claude.runtime,
      workspacePath: '/workspace',
      messages: [],
      running: true,
      turns: [{ ...turns(content)[0], id: 'turn', position: 10 }],
    })
    const base = {
      taskId: canonical.taskId,
      modelLabel: 'Example',
      executionState: 'completed' as const,
      handoffReason: 'provider_switch',
      startedAt: 1,
    }
    const prior = {
      ...base,
      runtime: 'codex' as const,
      segmentId: 'start',
      segmentSeq: 0,
      endedAt: 1,
    }
    const original = {
      ...base,
      segmentSeq: 1,
      segmentId: 'handoff',
      runtime: claude.runtime,
      sourceClientMessageId: 'initial',
      nativeSessionId: 'retry-session',
      firstTurnId: 'turn',
      handoffMeta: { retryAttempt: 1, retryClientMessageId: 'retry' },
    }
    const edit = (generation: number) => ({
      ...original,
      nativeSessionId: 'session-' + generation,
      firstTurnId: 'edit:client-' + generation,
      handoffMeta: {
        ...original.handoffMeta,
        shellRevisionGeneration: generation,
        shellRevisionClientMessageId: 'client-' + generation,
      },
    })
    const index = () => getRuntimeConversationHandoffSegments(claude)
    setRuntimeConversationHandoffSegments(claude, [prior, { ...original, nativeSessionId: null }])
    await synchronizeRuntimeConversation(async request => {
      expect(request.knownCompletedHandoffSegmentId).toBeUndefined()
      return {
        ...response('Initial'),
        threadId: original.nativeSessionId,
        handoffSegments: [original],
      }
    }, claude)
    const page = [
      {
        id: 'retry',
        turnIndex: 1,
        messageIndex: 2,
        promptPreview: 'Previous',
        responsePreview: 'Old',
      },
    ]
    let previous = original
    for (const generation of [1, 2]) {
      const current = edit(generation)
      await synchronizeRuntimeConversation(
        async request => {
          expect(request.knownCompletedHandoffSegmentId).toBe(original.segmentId)
          expect(request.knownCompletedHandoffSessionId).toBe(previous.nativeSessionId)
          return {
            ...response('Updated'),
            threadId: current.nativeSessionId,
            turns: [{ ...response('Updated').turns[0], id: current.firstTurnId }],
            supersededTurnIds: [previous.firstTurnId],
            handoffSegments: [current],
          }
        },
        claude,
        { refresh: true, refreshAfterTurnId: current.firstTurnId }
      )
      const committed = index()
      setRuntimeConversationHandoffSegments(claude, [
        previous,
        original,
        current,
        { ...current, nativeSessionId: 'different-session', firstTurnId: 'unrelated' },
        { ...edit(generation + 1), runtime: prior.runtime },
        { ...edit(generation + 1), sourceClientMessageId: 'different-launch' },
      ])
      expect(index()).toBe(committed)
      expect(index().active).toEqual(current)
      expect(index().byTurn.has(previous.firstTurnId)).toBe(false)
      expect(index().byTurn.get(current.firstTurnId)?.[0].segment).toEqual(current)
      expect([...index().byMessage.keys()]).toEqual(['client-' + generation])
      expect(index().reconcileNavigation(page)[0]).toMatchObject({
        turnId: current.firstTurnId,
        userMessageId: 'client-' + generation,
      })
      applyRuntimeConversationAction(claude, {
        type: 'assistant_started',
        subtaskId: previous.firstTurnId,
      })
      expect(getRuntimeConversationTurns(claude).map(turn => turn.id)).toEqual([
        current.firstTurnId,
      ])
      previous = current
    }
    const latest = {
      ...edit(2),
      nativeSessionId: 'session-3',
      handoffMeta: {
        ...edit(2).handoffMeta,
        shellRevisionGeneration: 3,
      },
    }
    const next = {
      ...base,
      runtime: prior.runtime,
      segmentSeq: 2,
      segmentId: 'next',
      firstTurnId: 'next-turn',
    }
    // A reconnect may deliver the new turn before the previous edit and switch.
    const codex = { ...canonical, runtime: next.runtime }
    setRuntimeConversationHandoffSegments(codex, [next])
    const beforeRefresh = index()
    expect(beforeRefresh.currentBySequence(1)).toBeUndefined()
    const snapshot = { ...response('Switched'), runtime: next.runtime, threadId: 'new-thread' }
    await synchronizeRuntimeConversation(async request => {
      expect(request.knownCompletedHandoffSegmentId).toBeUndefined()
      return { ...snapshot, handoffSegments: [{ ...latest, endedAt: 5 }, next] }
    }, codex)
    setRuntimeConversationHandoffSegments(codex, [latest, edit(2), { ...latest, endedAt: 5 }])
    await synchronizeRuntimeConversation(async request => {
      expect(request.knownCompletedHandoffSegmentId).toBe(next.segmentId)
      return snapshot
    }, codex)
    expect(beforeRefresh.currentBySequence(1)).toBeUndefined()
    expect(index().byTurn.get('next-turn')?.[0].previousSessionId).toBe('session-3')
    expect(index().at(1)?.endedAt).toBe(5)
    evictRuntimeConversation(claude)
    setRuntimeConversationHandoffSegments(claude, [latest])
    expect([...index().byMessage.keys()]).toEqual(['client-2'])
    expect(index().byTurn.get('edit:client-2')?.[0].segment).toEqual(latest)
  })

  it('does not merge old native thread positions when device aliases converge', () => {
    adoptRuntimeConversationThread(alias, 'old-thread')
    adoptRuntimeConversationThread(canonical, 'current-thread')
    replaceRuntimeConversationSnapshot(alias, turns('Old branch', 'done'))
    replaceRuntimeConversationSnapshot(canonical, turns('Current branch', 'done'))
    syncRuntimeConversationDeviceAliases([device])
    expect(getRuntimeConversationMessages(canonical).map(message => message.content)).toEqual([
      'Current branch',
    ])
  })
  afterEach(() => {
    clearRuntimeConversationCacheForTests()
    vi.useRealTimers()
  })

  it('notifies migrated subscribers when the follow-up queue changes or clears', () => {
    cacheRuntimeConversationQueuedMessages(alias, [queue('original')])
    const listener = vi.fn()
    const unsubscribe = subscribeRuntimeConversation(alias, listener)
    syncRuntimeConversationDeviceAliases([device])
    listener.mockClear()

    cacheRuntimeConversationQueuedMessages(canonical, [queue('reply')])

    expect(listener).toHaveBeenCalledTimes(1)
    expect(getRuntimeConversationQueuedMessages(alias)).toEqual([queue('reply')])

    cacheRuntimeConversationQueuedMessages(alias, [])

    expect(listener).toHaveBeenCalledTimes(2)
    expect(getRuntimeConversationQueuedMessages(canonical)).toEqual([])
    unsubscribe()
  })

  it('merges existing state without replacing a completed canonical turn with stale streaming', () => {
    replaceRuntimeConversationSnapshot(alias, turns('Old progress'))
    replaceRuntimeConversationSnapshot(canonical, turns('Completed result', 'done'))
    cacheRuntimeConversationQueuedMessages(alias, [queue('raw-only'), queue('shared', 'Old draft')])
    cacheRuntimeConversationQueuedMessages(canonical, [
      queue('canonical-only'),
      queue('shared', 'Updated draft'),
    ])
    cacheConversationScrollSnapshot(runtimeConversationKey(alias), {
      distanceFromBottomPx: 125,
      pinnedToBottom: false,
    })
    const goal = {
      threadId: 'thread-1',
      objective: 'Check CPU',
      status: 'active' as const,
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: 1,
      updatedAt: 2,
    }
    setRuntimeConversationGoal(canonical, goal)
    setRuntimeConversationGoal(alias, { ...goal, status: 'complete', updatedAt: 3 })
    applyRuntimeConversationSubagentActivity(alias, {
      agentPath: 'worker',
      status: 'running',
      occurredAtMs: 1,
    })
    applyRuntimeConversationSubagentActivity(canonical, {
      agentPath: 'worker',
      status: 'done',
      occurredAtMs: 2,
    })
    const separateTask: RuntimeTaskAddress = { ...alias, taskId: 'task-2' }
    replaceRuntimeConversationSnapshot(separateTask, turns('Independent task'))

    syncRuntimeConversationDeviceAliases([device])

    expect(getRuntimeConversationTurns(alias)).toEqual(turns('Completed result', 'done'))
    expect(getRuntimeConversationTurns(alias)).toBe(getRuntimeConversationTurns(canonical))
    expect(getRuntimeConversationQueuedMessages(canonical)).toEqual([
      queue('raw-only'),
      queue('shared', 'Updated draft'),
      queue('canonical-only'),
    ])
    expect(getRuntimeConversationMetadata(canonical).goal?.status).toBe('complete')
    expect(getRuntimeConversationMetadata(canonical).subagentStatuses[0]?.status).toBe('done')
    expect(getConversationScrollSnapshot(runtimeConversationKey(canonical))).toEqual({
      distanceFromBottomPx: 125,
      pinnedToBottom: false,
    })
    expect(getRuntimeConversationMessages(separateTask)[0]?.content).toBe('Independent task')
    expect(getRuntimeConversationCacheStats().messageEntries).toBe(2)
  })

  it('moves existing subscriptions and releases retention when they unsubscribe after alias sync', () => {
    vi.useFakeTimers()
    replaceRuntimeConversationSnapshot(alias, turns('Old result', 'done'))
    const listener = vi.fn()
    const unsubscribe = subscribeRuntimeConversation(alias, listener)

    syncRuntimeConversationDeviceAliases([device])
    expect(listener).toHaveBeenCalledTimes(1)
    syncRuntimeConversationDeviceAliases([device])
    expect(listener).toHaveBeenCalledTimes(1)

    replaceRuntimeConversationSnapshot(canonical, turns('New result', 'done'))
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
    vi.advanceTimersByTime(5 * 60 * 1000 + 1)

    expect(getRuntimeConversationMessages(canonical)).toEqual([])
    expect(getRuntimeConversationCacheStats().messageEntries).toBe(0)
    expect(listener).toHaveBeenCalledTimes(2)
    replaceRuntimeConversationSnapshot(canonical, turns('After unmount', 'done'))
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('unsubscribes from its owned cache when a previously unique address becomes ambiguous', () => {
    vi.useFakeTimers()
    syncRuntimeConversationDeviceAliases([device])
    replaceRuntimeConversationSnapshot(alias, turns('Original result', 'done'))
    const listener = vi.fn()
    const unsubscribe = subscribeRuntimeConversation(alias, listener)
    syncRuntimeConversationDeviceAliases([
      device,
      {
        ...device,
        id: 66,
        device_id: 'remote-device',
        app_device_id: alias.deviceId,
        runtime_instance_id: 'other-runtime',
        socket_device_id: 'app-record-66',
        device_type: 'remote',
      },
    ])
    expect(runtimeConversationKey(alias)).not.toBe(runtimeConversationKey(canonical))

    unsubscribe()
    replaceRuntimeConversationSnapshot(canonical, turns('Later result', 'done'))

    expect(listener).not.toHaveBeenCalled()
    vi.advanceTimersByTime(5 * 60 * 1000 + 1)
    expect(getRuntimeConversationMessages(canonical)).toEqual([])
    expect(getRuntimeConversationCacheStats().messageEntries).toBe(0)
  })

  it.each([alias, canonical])(
    'keeps the latest streaming text and queue update from $deviceId',
    latest => {
      const older = latest === alias ? canonical : alias
      replaceRuntimeConversationSnapshot(older, turns('Old progress'))
      cacheRuntimeConversationQueuedMessages(older, [queue('shared', 'Old draft')])
      replaceRuntimeConversationSnapshot(latest, turns('New progress'))
      cacheRuntimeConversationQueuedMessages(latest, [queue('shared', 'Updated draft')])

      syncRuntimeConversationDeviceAliases([device])

      expect(getRuntimeConversationMessages(canonical)[0]?.content).toBe('New progress')
      expect(getRuntimeConversationQueuedMessages(canonical)[0]?.content).toBe('Updated draft')
    }
  )

  it('keeps a newer cleared goal when the old alias still contains a goal', () => {
    setRuntimeConversationGoal(alias, {
      threadId: 'thread-1',
      objective: 'Old goal',
      status: 'active',
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: 1,
      updatedAt: 2,
    })
    setRuntimeConversationGoal(canonical, null)

    syncRuntimeConversationDeviceAliases([device])

    expect(getRuntimeConversationMetadata(canonical).goal).toBeNull()
  })

  it('removes an old sending message once the canonical transcript has accepted it', () => {
    cacheRuntimeConversationQueuedMessages(alias, [
      { ...queue('accepted'), status: 'sending', deliveryMode: 'message' },
      queue('next'),
    ])
    replaceRuntimeConversationSnapshot(canonical, [
      {
        id: 'turn-1',
        clientUserMessageId: 'accepted',
        status: 'streaming',
        items: [],
      },
    ])

    syncRuntimeConversationDeviceAliases([device])

    expect(getRuntimeConversationQueuedMessages(canonical)).toEqual([queue('next')])
  })

  it('preserves an in-flight hydration token and buffered events when its address gains an alias', () => {
    const token = beginRuntimeConversationHydration(alias)
    applyRuntimeConversationAction(alias, {
      type: 'user_added',
      message: {
        id: 'user-1',
        role: 'user',
        content: 'Follow up',
        status: 'done',
        createdAt: '2026-10-16T00:00:00Z',
      },
    })

    syncRuntimeConversationDeviceAliases([device])
    completeRuntimeConversationHydration(alias, token, turns('History', 'done'))

    expect(getRuntimeConversationMessages(canonical).map(message => message.content)).toEqual([
      'History',
      'Follow up',
    ])
  })

  it('keeps canonical hydration ownership when both aliases had an in-flight request', () => {
    const oldToken = beginRuntimeConversationHydration(alias)
    const token = beginRuntimeConversationHydration(canonical)
    applyRuntimeConversationAction(alias, {
      type: 'user_added',
      message: {
        id: 'user-1',
        role: 'user',
        content: 'Buffered follow up',
        status: 'done',
        createdAt: '2026-10-16T00:00:00Z',
      },
    })

    syncRuntimeConversationDeviceAliases([device])
    const liveTurns = getRuntimeConversationTurns(canonical)
    expect(getRuntimeConversationMessages(canonical).map(message => message.content)).toEqual([
      'Buffered follow up',
    ])
    completeRuntimeConversationHydration(alias, oldToken, turns('Stale request', 'done'))
    expect(getRuntimeConversationTurns(canonical)).toBe(liveTurns)
    completeRuntimeConversationHydration(canonical, token, turns('Current request', 'done'))

    expect(getRuntimeConversationMessages(canonical).map(message => message.content)).toEqual([
      'Current request',
      'Buffered follow up',
    ])
  })

  it('does not merge devices from different runtimes when their advertised aliases collide', () => {
    const otherDevice = {
      ...device,
      id: 66,
      device_id: 'remote-device',
      app_device_id: canonical.deviceId,
      socket_device_id: 'app-record-66',
      runtime_instance_id: 'other-runtime',
      device_type: 'remote',
    } satisfies DeviceInfo
    const other = { ...canonical, deviceId: otherDevice.device_id }
    replaceRuntimeConversationSnapshot(canonical, turns('Local task'))
    replaceRuntimeConversationSnapshot(other, turns('Remote task'))

    syncRuntimeConversationDeviceAliases([device, otherDevice])

    expect(runtimeConversationKey(canonical)).not.toBe(runtimeConversationKey(other))
    expect(getRuntimeConversationMessages(canonical)[0]?.content).toBe('Local task')
    expect(getRuntimeConversationMessages(other)[0]?.content).toBe('Remote task')
    expect(getRuntimeConversationCacheStats().messageEntries).toBe(2)
  })
})
