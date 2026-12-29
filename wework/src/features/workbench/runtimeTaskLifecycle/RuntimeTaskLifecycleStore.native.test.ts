// @vitest-environment node

import { describe, expect, test, vi } from 'vitest'
import type { RuntimeTaskSummary } from '@/types/api'
import { RuntimeTaskLifecycleStore } from './RuntimeTaskLifecycleStore'
import { deriveRuntimePaneStatus } from '../runtimePaneStatus'

const address = { deviceId: 'device-1', taskId: 'task-1', workspacePath: '/project' }

function task(
  revision: string,
  phase: NonNullable<RuntimeTaskSummary['executionState']>['phase'],
  turnId: string | null,
  latestTurnId = turnId
): RuntimeTaskSummary {
  return {
    ...address,
    title: 'Native Goal',
    runtime: 'codex',
    goalStatus: 'active',
    running: phase !== 'idle' && phase !== 'queued',
    continuable: true,
    executionState: {
      revision,
      epoch: 'executor-1',
      phase,
      turnId,
      latestTurnId,
      outcome: turnId ? null : 'succeeded',
    },
  }
}

describe('native lifecycle ownership', () => {
  test.each([true, false])(
    'only a matching startup failure releases a repeated admission (native: %s)',
    native => {
      const store = new RuntimeTaskLifecycleStore('startup-failure-retry')
      const failure = (revision: number, clientUserMessageId: string): RuntimeTaskSummary => {
        const failed = task(String(revision), 'idle', null, 'previous-turn')
        if (native) failed.executionState!.executionOutcome = 'failed'
        else delete failed.executionState
        return {
          ...failed,
          goalStatus: null,
          status: 'failed',
          completedAt: 1000 + revision,
          runtimeHandle: { lastTurnId: 'previous-turn', startupFailure: { clientUserMessageId } },
        }
      }
      store.syncRuntimeTask(address, failure(1, 'first'))
      store.sendRequested(address, { clientUserMessageId: 'second' })
      store.sendAccepted(address, 'second')
      store.syncRuntimeTask(address, failure(2, 'first'))
      expect(store.getTask(address)?.derived.isBusy).toBe(true)
      store.syncRuntimeTask(address, failure(3, 'second'))
      expect(store.getTask(address)?.derived.canSend).toBe(true)

      store.sendRequested(address, { clientUserMessageId: 'third' })
      store.sendQueued(address, 6, 'second')
      expect(store.getTask(address)?.turn.phase).toBe('submitting')
      store.syncRuntimeTask(address, failure(4, 'third'))
      store.sendAccepted(address, 'third')
      expect(store.getTask(address)?.derived.canSend).toBe(true)
    }
  )

  test('a newer failure receipt releases only the matching pending send, never a running turn', () => {
    const store = new RuntimeTaskLifecycleStore('startup-failure-metadata')
    const idle = { ...task('3', 'idle', null, 'previous-turn'), snapshotRevision: '10' }
    const receipt = {
      ...idle,
      snapshotRevision: '11',
      runtimeHandle: { startupFailure: { clientUserMessageId: 'retry' } },
    }
    store.syncRuntimeTask(address, idle)
    store.sendRequested(address, { clientUserMessageId: 'retry' })
    store.sendAccepted(address, 'retry')
    store.syncRuntimeTask(address, { ...receipt, snapshotRevision: '9' })
    expect(store.getTask(address)?.derived.isBusy).toBe(true)
    store.syncRuntimeTask(address, receipt)
    expect(store.getTask(address)?.derived.canSend).toBe(true)
    store.syncRuntimeTask(address, task('4', 'running', 'new-turn'))
    store.syncRuntimeTask(address, { ...receipt, snapshotRevision: '12' })
    expect(store.getTask(address)?.turn.id).toBe('new-turn')
  })

  test('keeps an authoritative Goal clear stable until the Goal status changes', () => {
    const store = new RuntimeTaskLifecycleStore('native-goal-clear-identity')
    store.syncRuntimeTask(address, { ...task('2', 'idle', null, 'turn-1'), goalStatus: null })
    const snapshot = store.getSnapshot()
    const listener = vi.fn()
    const unsubscribe = store.subscribe(listener)

    store.goalStatusReceived(address, null)

    expect(store.getSnapshot()).toBe(snapshot)
    expect(listener).not.toHaveBeenCalled()

    store.goalStatusReceived(address, 'active')
    expect(store.getTask(address)?.goalStatus).toBe('active')
    expect(listener).toHaveBeenCalledOnce()
    store.goalStatusReceived(address, null)
    expect(store.getTask(address)?.goalStatus).toBeNull()
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
  })

  test.each(['waitingForUserInput', 'awaitingUserReply'] as const)(
    'one accepted answer cannot clear native aggregate %s before its revision advances',
    interactionStatus => {
      const store = new RuntimeTaskLifecycleStore('native-concurrent-inputs')
      const pending = { ...task('2', 'running', 'turn-1'), interactionStatus }
      store.syncRuntimeTask(address, pending)
      store.userInputResponded(address)
      expect(store.getTask(address)?.derived.shouldShowSidebarWaiting).toBe(true)
      store.syncRuntimeTask(address, pending)
      expect(store.getTask(address)?.interactionStatus).toBe(interactionStatus)
      expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(false)

      store.syncRuntimeTask(address, {
        ...task('3', 'running', 'turn-1'),
        interactionStatus: null,
      })
      expect(store.getTask(address)?.derived.shouldShowSidebarWaiting).toBe(false)
      expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)
      store.syncRuntimeTask(address, pending)
      expect(store.getTask(address)?.interactionStatus).toBeNull()
      expect(store.getTask(address)?.turn.id).toBe('turn-1')
    }
  )

  test('accepts versioned turn updates after history arrives before the native starting snapshot', () => {
    const store = new RuntimeTaskLifecycleStore('native-startup-history-race')
    const initial = task('1', 'starting', null)
    delete initial.executionState
    store.syncRuntimeTask(address, initial)
    store.sendRequested(address)
    store.sendAccepted(address)
    store.syncTranscript(address, {
      messages: [],
      turns: [{ id: 'turn-1', status: 'streaming', items: [] }],
      running: true,
    })
    expect(store.getTask(address)?.turn.id).toBe('turn-1')

    store.syncRuntimeTask(address, task('2', 'starting', null))
    const running = {
      ...task('3', 'running', 'turn-1'),
      runtimeHandle: { lastTurnId: 'turn-1' },
    }
    store.syncRuntimeTask(address, running)
    expect(store.getTask(address)?.turn.id).toBe('turn-1')
    store.stopRequested(address)
    store.syncRuntimeTask(address, {
      ...task('4', 'idle', null, 'turn-1'),
      runtimeHandle: { lastTurnId: 'turn-1' },
    })
    expect(store.getTask(address)?.derived.canSend).toBe(true)
    store.syncRuntimeTask(address, running)
    expect(store.getTask(address)?.derived.isBusy).toBe(false)
  })

  test('keeps queued Goal recovery owned without inventing a running model turn', () => {
    const store = new RuntimeTaskLifecycleStore('native-goal-recovery-admission')
    store.syncRuntimeTask(address, {
      ...task('2', 'recovering', null),
      running: false,
      status: 'queued',
      goalExecutionStatus: 'recovering',
    })
    const lifecycle = store.getTask(address)!
    expect(lifecycle.derived.shouldShowSidebarRunning).toBe(true)
    expect(lifecycle.turn.active).toBe(false)
    const pane = deriveRuntimePaneStatus({ messages: [], currentRuntimeTask: address, lifecycle })
    expect(pane.isBusy).toBe(true)
    expect(pane.isWaitingForAssistantIndicator).toBe(false)
  })
  test('queue cancellation releases admission and rejects a delayed queued snapshot', () => {
    const store = new RuntimeTaskLifecycleStore('native-queue-cancel')
    store.syncRuntimeTask(address, { ...task('2', 'queued', null, 'old-turn'), status: 'queued' })
    expect(store.getTask(address)?.execution.phase).toBe('queued')
    expect(store.getTask(address)?.derived.isBusy).toBe(true)
    expect(store.getTask(address)?.execution.running).toBe(false)
    expect(store.getTask(address)?.turn.active).toBe(false)
    const cancelled = task('3', 'idle', null, 'old-turn')
    cancelled.executionState!.executionOutcome = 'cancelled'
    store.syncRuntimeTask(address, cancelled)
    store.syncRuntimeTask(address, task('2', 'queued', null, 'old-turn'))
    expect(store.getTask(address)?.execution.phase).toBe('idle')
    expect(store.getTask(address)?.derived.isBusy).toBe(false)
    expect(store.getTask(address)?.derived.canSend).toBe(true)
  })
  test('invalidates execution evidence from a replaced executor before accepting its new snapshot', () => {
    const store = new RuntimeTaskLifecycleStore('native-executor-replacement')
    store.syncRuntimeTask(address, task('100', 'running', 'old-turn'))
    store.invalidateNativeExecutions()
    expect(store.getTask(address)?.execution.known).toBe(false)
    expect(store.getTask(address)?.derived.isThinking).toBe(false)
    const next = task('1', 'idle', null, 'old-turn')
    next.executionState!.epoch = 'executor-2'
    store.syncRuntimeTask(address, next)
    store.syncRuntimeTask(address, task('101', 'running', 'old-turn'))
    expect(store.getTask(address)?.execution.phase).toBe('idle')
    expect(store.getTask(address)?.derived.isBusy).toBe(false)
  })
  test('invalidates indexed native tasks in machine order even inside a batch', () => {
    const store = new RuntimeTaskLifecycleStore('native-executor-replacement-index')
    const legacy = { ...address, taskId: 'legacy' }
    const second = { ...address, taskId: 'second' }
    const removed = { ...address, taskId: 'removed' }
    const renamed = { ...second, taskId: 'renamed' }

    store.syncRuntimeTask(address, { ...task('1', 'idle', null), executionState: undefined })
    store.syncRuntimeTask(legacy, {
      ...task('1', 'idle', null),
      ...legacy,
      executionState: undefined,
    })
    store.syncRuntimeTask(second, { ...task('2', 'running', 'turn-2'), ...second })
    store.syncRuntimeTask(removed, { ...task('2', 'running', 'turn-3'), ...removed })
    store.remove(removed)

    const legacySnapshot = store.getTask(legacy)
    store.batch(() => {
      store.rename(second, renamed)
      store.syncRuntimeTask(address, task('2', 'idle', null))
      expect(store.invalidateNativeExecutions()).toEqual([address, renamed])
      expect(store.invalidateNativeExecutions()).toEqual([])
    })

    expect(store.getTask(address)?.task?.executionState).toBeUndefined()
    expect(store.getTask(renamed)?.task?.executionState).toBeUndefined()
    expect(store.getTask(legacy)).toBe(legacySnapshot)
  })

  test('RPC completion cannot stop an existing Goal continuation', () => {
    const store = new RuntimeTaskLifecycleStore('native-rpc-handoff')
    store.syncRuntimeTask(address, task('1793351778604000000', 'running', 'turn-2'))
    store.turnSettled(address, 'turn-1', 'succeeded')
    store.executorSettled(address)
    const lifecycle = store.getTask(address)!
    const pane = deriveRuntimePaneStatus({ messages: [], currentRuntimeTask: address, lifecycle })
    expect(lifecycle.derived.shouldShowSidebarRunning).toBe(true)
    expect(lifecycle.turn.id).toBe('turn-2')
    expect(pane.taskExecution.running).toBe(true)
    expect(pane.isBusy).toBe(true)
    expect(pane.canSendQueuedMessage).toBe(false)
  })

  test('publishes newer turn revisions without replacing an unchanged active address', () => {
    const store = new RuntimeTaskLifecycleStore('native-active-address')
    store.syncRuntimeTask(address, task('1', 'running', 'turn-1'))
    const [current] = store.getActiveTurnAddresses()
    expect(current).not.toBe(address)

    store.syncRuntimeTask(current, task('2', 'running', 'turn-1'))
    expect(store.getTask(address)?.task?.executionState?.revision).toBe('2')
    expect(store.getTaskAddressById(address.taskId)).toBe(current)
    expect(store.getActiveTurnAddresses()[0]).toBe(current)

    store.syncRuntimeTask({ ...current, threadId: 'new-thread' }, task('3', 'running', 'turn-1'))
    expect(store.getTaskAddressById(address.taskId)?.threadId).toBe('new-thread')
    expect(store.getActiveTurnAddresses()[0].threadId).toBe('new-thread')
    expect(current.threadId).toBeUndefined()
  })

  test('orders snapshots precisely even beyond the JavaScript integer limit', () => {
    const store = new RuntimeTaskLifecycleStore('native-snapshot-order')
    store.syncRuntimeTask(address, task('1793351778604000001', 'running', 'turn-2'))
    store.syncRuntimeTask(address, task('1793351778604000000', 'idle', null, 'turn-1'))
    expect(store.getTask(address)?.turn.id).toBe('turn-2')
    expect(store.getTask(address)?.execution.running).toBe(true)
  })

  test('history and an unversioned task snapshot cannot override native state', () => {
    const store = new RuntimeTaskLifecycleStore('native-history-order')
    store.syncRuntimeTask(address, task('2', 'running', 'turn-2'))
    store.syncTranscript(address, {
      messages: [],
      turns: [{ id: 'turn-1', status: 'done', items: [], completedAt: 100 }],
      running: false,
    })
    const old = task('1', 'idle', null, 'turn-1')
    delete old.executionState
    store.syncRuntimeTask(address, old)
    expect(store.getTask(address)?.turn.id).toBe('turn-2')
    expect(store.getTask(address)?.execution.running).toBe(true)
  })

  test('keeps the between-turn phase busy without inventing an active turn', () => {
    const store = new RuntimeTaskLifecycleStore('native-between-turns')
    store.syncRuntimeTask(address, task('2', 'continuing', null, 'turn-1'))
    expect(store.getTask(address)?.derived.isBusy).toBe(true)
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)
    expect(store.getTask(address)?.turn.id).toBeNull()
  })

  test('late content cannot revive a genuinely stopped execution', () => {
    const store = new RuntimeTaskLifecycleStore('native-stopped-content')
    store.syncRuntimeTask(address, task('3', 'idle', null, 'turn-2'))
    store.turnStarted(address, 'turn-2')
    store.executorStarted(address)
    expect(store.getTask(address)?.derived.isBusy).toBe(false)
    expect(store.getTask(address)?.derived.isThinking).toBe(false)
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(false)
  })

  test('completing the Goal does not stop the still-open native turn', () => {
    const store = new RuntimeTaskLifecycleStore('native-goal-complete-open-turn')
    store.syncRuntimeTask(address, task('2', 'running', 'turn-2'))
    store.goalStatusReceived(address, 'complete')
    expect(store.getTask(address)?.execution.running).toBe(true)
  })
})
