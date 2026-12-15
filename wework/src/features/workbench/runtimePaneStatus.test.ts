// @vitest-environment node

import type { RuntimeTaskAddress, RuntimeTaskSummary } from '@/types/api'
import type { RuntimeConversationTurn, WorkbenchMessage } from '@/types/workbench'
import { describe, expect, test } from 'vitest'
import {
  deriveRuntimePaneStatus,
  inlineGuidanceMessageIds,
  persistentTurnTiming,
} from './runtimePaneStatus'
import { RuntimeTaskMachine } from './runtimeTaskLifecycle/RuntimeTaskMachine'

const runtimeAddress: RuntimeTaskAddress = {
  deviceId: 'device-1',
  workspacePath: '/workspace/project',
  taskId: 'runtime-a',
}

function task(overrides: Partial<RuntimeTaskSummary> = {}): RuntimeTaskSummary {
  return {
    taskId: runtimeAddress.taskId,
    workspacePath: runtimeAddress.workspacePath ?? '',
    title: 'Runtime A',
    runtime: 'codex',
    running: false,
    continuable: true,
    ...overrides,
  }
}

function assistantMessage(status: WorkbenchMessage['status']): WorkbenchMessage {
  return {
    id: 'runtime-a:message:1',
    role: 'assistant',
    content: 'working',
    status,
    createdAt: '2026-07-02T00:00:00.000Z',
    subtaskId: 1,
  }
}

function statusFor(machine: RuntimeTaskMachine, messages: WorkbenchMessage[] = []) {
  return deriveRuntimePaneStatus({
    messages,
    currentRuntimeTask: runtimeAddress,
    lifecycle: machine.getSnapshot(),
  })
}

describe('runtime pane status from task lifecycle machine', () => {
  test('tracks only the active persistent turn across sleep, wake and settlement', () => {
    const machine = new RuntimeTaskMachine(runtimeAddress)
    const turn: RuntimeConversationTurn = { id: 't1', items: [], status: 'streaming' }
    const timing = () => persistentTurnTiming(machine.getSnapshot(), turn)
    machine.dispatch({
      type: 'executor_snapshot_received',
      address: runtimeAddress,
      task: task({
        modelSelection: { modelName: 'gpt-6.3-astra', options: { reasoning: 'persistent' } },
      }),
    })
    expect(timing()).toBeNull()
    expect(statusFor(machine).isPersistentTurnActive).toBe(false)
    machine.dispatch({ type: 'send_requested' })
    expect(statusFor(machine).isPersistentTurnActive).toBe(false)
    machine.dispatch({ type: 'send_accepted' })
    expect(statusFor(machine).isPersistentTurnActive).toBe(true)
    expect(timing()).toBeNull()
    machine.dispatch({ type: 'turn_started', turnId: 't1' })
    expect(statusFor(machine).isPersistentTurnActive).toBe(true)
    const working = timing()
    expect(working?.state).toBe('working')
    expect(persistentTurnTiming(machine.getSnapshot(), { ...turn }, working)).toBe(working)
    expect(
      persistentTurnTiming(machine.getSnapshot(), { ...turn, id: 'previous' }, working)
    ).toBeNull()
    const sleep = {
      type: 'tool' as const,
      id: 'sleep-1',
      subtaskId: 't1',
      toolName: 'sleep',
      createdAt: 10,
    }
    turn.items = [{ id: sleep.id, type: 'block', block: { ...sleep, status: 'streaming' } }]
    expect(timing()).toEqual({ state: 'sleeping', wakeAt: undefined })
    turn.items = [
      {
        id: sleep.id,
        type: 'block',
        block: { ...sleep, status: 'pending', toolInput: { duration_ms: 4_000 } },
      },
    ]
    const sleeping = persistentTurnTiming(machine.getSnapshot(), turn, working)
    expect(sleeping).toEqual({ state: 'sleeping', wakeAt: 4_010 })
    expect(persistentTurnTiming(machine.getSnapshot(), { ...turn }, sleeping)).toBe(sleeping)
    expect(statusFor(machine).isPersistentTurnActive).toBe(true)
    turn.items = [{ id: sleep.id, type: 'block', block: { ...sleep, status: 'done' } }]
    expect(persistentTurnTiming(machine.getSnapshot(), turn, sleeping)?.state).toBe('working')
    machine.dispatch({ type: 'turn_settled', turnId: 't1', outcome: 'succeeded' })
    expect(timing()).toBeNull()
    expect(statusFor(machine).isPersistentTurnActive).toBe(false)
    machine.dispatch({
      type: 'executor_snapshot_received',
      address: runtimeAddress,
      task: task({
        modelSelection: { modelName: 'gpt-6.3-astra', options: { reasoning: 'high' } },
      }),
    })
    machine.dispatch({ type: 'turn_started', turnId: 't2' })
    expect(statusFor(machine).isPersistentTurnActive).toBe(false)
    expect(persistentTurnTiming(machine.getSnapshot(), { ...turn, id: 't2', items: [] })).toBeNull()
  })

  test('matches only sending guidance messages already projected into the active turn', () => {
    const queued = [
      {
        id: 'pending-before-receipt',
        content: 'Wait for receipt',
        status: 'sending' as const,
        deliveryMode: 'guidance' as const,
        awaitingGuidanceAcceptance: true,
        createdAt: '',
      },
      {
        id: 'projected-inline',
        content: 'Shown in transcript',
        status: 'sending' as const,
        deliveryMode: 'guidance' as const,
        createdAt: '',
      },
    ]
    const activeTurn: RuntimeConversationTurn = {
      id: 't1',
      status: 'streaming',
      items: [
        {
          id: 'native-transcript-item-1',
          type: 'user_message',
          message: {
            id: 'projected-inline',
            role: 'user',
            content: 'Shown in transcript',
            status: 'pending',
            runtimeGuidance: true,
            createdAt: '',
          },
        },
      ],
    }
    expect([...inlineGuidanceMessageIds(queued, undefined)]).toEqual([])
    expect([...inlineGuidanceMessageIds(queued, activeTurn)]).toEqual(['projected-inline'])
  })

  test('distinguishes optimistic task creation from sending in an existing task', () => {
    const machine = new RuntimeTaskMachine(runtimeAddress)
    machine.dispatch({ type: 'send_requested' })
    expect(statusFor(machine).isCreatingTask).toBe(true)
    machine.dispatch({ type: 'send_accepted' })
    expect(statusFor(machine).isCreatingTask).toBe(false)

    const existing = new RuntimeTaskMachine(runtimeAddress)
    existing.dispatch({ type: 'executor_snapshot_received', address: runtimeAddress, task: task() })
    existing.dispatch({ type: 'send_requested' })
    expect(statusFor(existing).isSubmitting).toBe(true)
    expect(statusFor(existing).isCreatingTask).toBe(false)
  })

  test('shows streaming only when the machine owns an active turn', () => {
    const machine = new RuntimeTaskMachine(runtimeAddress)
    machine.dispatch({ type: 'turn_started' })

    const status = statusFor(machine, [assistantMessage('streaming')])

    expect(status.isAssistantStreaming).toBe(true)
    expect(status.activeAssistantMessage?.id).toBe('runtime-a:message:1')
    expect(status.isWaitingForAssistantIndicator).toBe(false)
  })

  test('shows the waiting indicator until a streaming turn has visible assistant output', () => {
    const machine = new RuntimeTaskMachine(runtimeAddress)
    machine.dispatch({ type: 'turn_started' })

    const status = statusFor(machine, [assistantMessage('done')])

    expect(status.taskExecution.running).toBe(true)
    expect(status.isAssistantStreaming).toBe(true)
    expect(status.activeAssistantMessage).toBeNull()
    expect(status.isWaitingForAssistantIndicator).toBe(true)
  })

  test('ignores a stale streaming message after the machine settles the turn', () => {
    const machine = new RuntimeTaskMachine(runtimeAddress)
    machine.dispatch({
      type: 'executor_snapshot_received',
      address: runtimeAddress,
      task: task({ running: false, status: 'done' }),
    })

    const status = statusFor(machine, [assistantMessage('streaming')])

    expect(status.activeAssistantMessage).toBeNull()
    expect(status.isAssistantStreaming).toBe(false)
    expect(status.isBusy).toBe(false)
  })

  test('keeps an active Goal visibly running between turns', () => {
    const machine = new RuntimeTaskMachine(runtimeAddress)
    machine.dispatch({
      type: 'executor_snapshot_received',
      address: runtimeAddress,
      task: task({ running: true, status: 'active', goalStatus: 'active' }),
    })
    machine.dispatch({ type: 'turn_started' })
    machine.dispatch({ type: 'turn_settled' })

    const status = statusFor(machine, [assistantMessage('done')])

    expect(status.taskExecution.running).toBe(true)
    expect(status.isAssistantStreaming).toBe(false)
    expect(status.isWaitingForAssistantIndicator).toBe(true)
    expect(status.isBusy).toBe(true)
    expect(status.canSendQueuedMessage).toBe(false)
  })

  test('does not infer running from a persisted active Goal after restart', () => {
    const machine = new RuntimeTaskMachine(runtimeAddress)
    machine.dispatch({
      type: 'executor_snapshot_received',
      address: runtimeAddress,
      task: task({ running: false, status: 'active', goalStatus: 'active' }),
    })

    const status = statusFor(machine, [assistantMessage('done')])

    expect(status.taskExecution.running).toBe(false)
    expect(status.isWaitingForAssistantIndicator).toBe(false)
    expect(status.isBusy).toBe(false)
    expect(status.canSendQueuedMessage).toBe(true)
  })
  test('stops thinking after a plain turn settles while awaiting authoritative execution state', () => {
    const machine = new RuntimeTaskMachine(runtimeAddress)
    machine.dispatch({
      type: 'executor_snapshot_received',
      address: runtimeAddress,
      task: task({ running: true, status: 'active', goalStatus: null }),
    })
    machine.dispatch({ type: 'turn_started', turnId: 'turn-1' })
    machine.dispatch({ type: 'turn_settled', turnId: 'turn-1', outcome: 'succeeded' })
    const settled = statusFor(machine, [assistantMessage('done')])
    expect(settled.isWaitingForAssistantIndicator).toBe(false)
    expect(settled.isAssistantStreaming).toBe(false)
    expect(settled.taskExecution.running).toBe(true)
    expect(settled.isBusy).toBe(true)
    expect(settled.canSendQueuedMessage).toBe(false)

    machine.dispatch({ type: 'send_requested' })
    expect(statusFor(machine).isWaitingForAssistantIndicator).toBe(true)
  })

  test('preserves active Goal waiting after a successful intermediate turn', () => {
    const machine = new RuntimeTaskMachine(runtimeAddress)
    machine.dispatch({
      type: 'executor_snapshot_received',
      address: runtimeAddress,
      task: task({ running: true, status: 'active', goalStatus: 'active' }),
    })
    machine.dispatch({ type: 'turn_started', turnId: 'goal-turn-1' })
    machine.dispatch({ type: 'turn_settled', turnId: 'goal-turn-1', outcome: 'succeeded' })
    const status = statusFor(machine, [assistantMessage('done')])
    expect(status.isWaitingForAssistantIndicator).toBe(true)
    expect(status.taskExecution.running).toBe(true)
    expect(status.isBusy).toBe(true)
    expect(status.canSendQueuedMessage).toBe(false)
  })

  test('reports submitting and waiting while a blank pane user message is pending preparation', () => {
    const pendingUserMessage: WorkbenchMessage = {
      id: 'runtime-local-pane-pending',
      role: 'user',
      content: 'Start a new blank chat',
      status: 'pending',
      createdAt: '2026-07-02T00:00:00.000Z',
    }
    const pending = deriveRuntimePaneStatus({
      messages: [pendingUserMessage],
      currentRuntimeTask: null,
      lifecycle: null,
    })
    expect(pending.sendPhase).toBe('submitting')
    expect(pending.isSubmitting).toBe(true)
    expect(pending.isWaitingForAssistantIndicator).toBe(true)
    expect(pending.isBusy).toBe(false)
    expect(pending.isCreatingTask).toBe(false)

    const settled = deriveRuntimePaneStatus({
      messages: [{ ...pendingUserMessage, status: 'done' }],
      currentRuntimeTask: null,
      lifecycle: null,
    })
    expect(settled.sendPhase).toBe('idle')
    expect(settled.isSubmitting).toBe(false)
    expect(settled.isWaitingForAssistantIndicator).toBe(false)
  })
})
