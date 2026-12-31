import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { RuntimeTaskAddress, RuntimeTaskSummary, RuntimeWorkListResponse } from '@/types/api'
import type { RuntimePaneTranscript } from '@/types/workbench'
import {
  consumeRuntimeTaskLifecycleBlock,
  createRuntimeTaskLifecycleOwnershipView,
  runtimeTaskLifecycleTransitionChanged,
  RuntimeTaskLifecycleStore,
} from './RuntimeTaskLifecycleStore'
import { getRuntimeTaskLifecycleKey, RuntimeTaskMachine } from './RuntimeTaskMachine'
import { deriveRuntimePaneStatus } from '../runtimePaneStatus'

const address: RuntimeTaskAddress = {
  deviceId: 'local-device',
  taskId: 'task-1',
  workspacePath: '/repo/Wegent',
}

function task(overrides: Partial<RuntimeTaskSummary> = {}): RuntimeTaskSummary {
  return {
    taskId: address.taskId,
    workspacePath: address.workspacePath ?? '',
    title: 'Task',
    runtime: 'codex',
    running: false,
    continuable: true,
    ...overrides,
  }
}

function runtimeWork(
  summary: RuntimeTaskSummary,
  deviceId = address.deviceId
): RuntimeWorkListResponse {
  return {
    projects: [
      {
        project: { key: 'project-1', id: 1, name: 'Wegent' },
        deviceWorkspaces: [
          {
            deviceId,
            available: true,
            workspacePath: address.workspacePath ?? '',
            tasks: [summary],
          },
        ],
      },
    ],
    chats: [],
    totalTasks: 1,
  }
}

function transcript(overrides: Partial<RuntimePaneTranscript> = {}): RuntimePaneTranscript {
  return {
    taskId: address.taskId,
    messages: [],
    turns: [],
    ...overrides,
  }
}

describe('RuntimeTaskLifecycleStore', () => {
  test('notifies only the changed task and follows its device alias', () => {
    const store = new RuntimeTaskLifecycleStore('task-subscriptions')
    const alias = { ...address, deviceId: 'app-record-70' }
    const other = { ...address, deviceId: 'other-device' }
    const onAlias = vi.fn()
    const onCanonical = vi.fn()
    const onOther = vi.fn()
    const unsubscribe = store.subscribeTask(alias, onAlias)
    store.subscribeTask(address, onCanonical)
    store.subscribeTask(other, onOther)

    store.turnStarted(other, 'other-turn')
    expect(onOther).toHaveBeenCalledOnce()
    expect(onAlias).not.toHaveBeenCalled()
    expect(onCanonical).not.toHaveBeenCalled()
    store.turnStarted(alias, 'alias-turn')
    expect(onAlias).toHaveBeenCalledOnce()
    expect(onCanonical).not.toHaveBeenCalled()

    const work = runtimeWork(task({ running: true }))
    work.projects[0].deviceWorkspaces[0].remoteHostId = alias.deviceId
    store.syncRuntimeWork(work)
    expect(onAlias).toHaveBeenCalledTimes(2)
    expect(onCanonical).toHaveBeenCalledOnce()
    store.remove(address)
    expect(onAlias).toHaveBeenCalledTimes(3)
    expect(onCanonical).toHaveBeenCalledTimes(2)

    unsubscribe()
    store.turnStarted(address, 'new-turn')
    expect(onAlias).toHaveBeenCalledTimes(3)
    expect(onCanonical).toHaveBeenCalledTimes(3)
    expect(onOther).toHaveBeenCalledOnce()
  })

  test.each(['done', 'failed', 'cancelled'])(
    'settles a recovered %s historical turn with the latest transcript outcome',
    historicalStatus => {
      const store = new RuntimeTaskLifecycleStore('cold-history-settlement')
      const completedWork = runtimeWork(
        task({
          status: 'done',
          completedAt: 2000,
          runtimeHandle: { lastTurnId: 'turn-2' },
        })
      )
      store.syncRuntimeWork(completedWork)
      const alias = { ...address, deviceId: 'app-record-70' }
      store.turnStarted(alias, 'turn-1')
      completedWork.projects[0].deviceWorkspaces[0].remoteHostId = alias.deviceId
      store.syncRuntimeWork(completedWork)
      expect(store.getTask(address)?.turn.id).toBe('turn-1')

      store.syncTranscript(
        address,
        transcript({
          running: false,
          turns: [
            { id: 'turn-1', status: historicalStatus, completedAt: 1000, items: [] },
            { id: 'turn-2', status: 'done', completedAt: 2000, items: [] },
          ],
        })
      )

      expect(store.getTask(address)?.derived.isBusy).toBe(false)
      expect(store.getTask(address)?.turn.latestId).toBe('turn-2')
      expect(store.getTask(address)?.turn.outcome).toBe('succeeded')
    }
  )

  test('retains the latest turn identity after a terminal task snapshot clears the active turn', () => {
    const store = new RuntimeTaskLifecycleStore('latest-turn')
    store.syncRuntimeWork(runtimeWork(task({ running: true, status: 'running' })))
    store.turnStarted(address, 'turn-1')
    store.turnSettled(address, 'turn-1', 'succeeded')
    store.syncRuntimeWork(runtimeWork(task({ status: 'done', completedAt: 1000 })))
    expect(store.getTask(address)?.turn.id).toBeNull()
    expect(store.getTask(address)?.turn.latestId).toBe('turn-1')
    store.syncRuntimeWork(runtimeWork(task({ status: 'done', completedAt: 1000, updatedAt: 2000 })))
    expect(store.getTask(address)?.turn.latestId).toBe('turn-1')
  })

  test('preserves a completed turn identity when resolving a Runtime route alias', () => {
    const store = new RuntimeTaskLifecycleStore('settled-alias')
    const alias = { ...address, deviceId: 'cloud-device' }
    store.turnStarted(alias, 'turn-1')
    store.turnSettled(alias, 'turn-1')
    store.executorSettled(alias)
    const work = runtimeWork(task({ status: 'done', completedAt: 1000 }))
    work.projects[0].deviceWorkspaces[0].remoteHostId = alias.deviceId
    store.syncRuntimeWork(work)
    expect(store.getTask(address)?.turn.latestId).toBe('turn-1')
    expect(store.getTask(alias)?.turn.latestId).toBe('turn-1')
  })

  test('restores the latest completed turn identity from the transcript', () => {
    const store = new RuntimeTaskLifecycleStore('restored-turn')
    store.syncRuntimeWork(runtimeWork(task({ status: 'done', completedAt: 1000 })))
    store.syncTranscript(
      address,
      transcript({
        running: false,
        turns: [{ id: 'turn-1', status: 'done', items: [], completedAt: 1000 }],
      })
    )
    expect(store.getTask(address)?.turn.latestId).toBe('turn-1')
    expect(store.getTask(address)?.derived.isBusy).toBe(false)
  })

  test('keeps an unresolved action running when the previous completion gains precision', () => {
    const store = new RuntimeTaskLifecycleStore('pending-action-completion-test')
    store.syncRuntimeWork(
      runtimeWork(
        task({ status: 'done', completedAt: 1_791_829_759_000, updatedAt: 1_791_829_758_994 })
      )
    )
    store.sendRequested(address)

    store.syncRuntimeWork(
      runtimeWork(
        task({ status: 'done', completedAt: 1_791_829_759_167, updatedAt: 1_791_829_759_167 })
      )
    )

    expect(store.getTask(address)?.execution.phase).toBe('starting')
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)
    store.sendAccepted(address)
    store.executorSettled(address)
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(false)
  })

  test('accepts completion once the executor confirms the pending action is running', () => {
    const store = new RuntimeTaskLifecycleStore('confirmed-pending-action-test')
    store.syncRuntimeWork(
      runtimeWork(task({ status: 'done', completedAt: 1_000, updatedAt: 1_000 }))
    )
    store.sendRequested(address)
    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: true,
          status: 'running',
          threadStatus: 'active',
          turnStatus: 'inProgress',
          updatedAt: 2_000,
        })
      )
    )
    store.syncRuntimeWork(
      runtimeWork(task({ status: 'done', completedAt: 3_000, updatedAt: 3_000 }))
    )

    expect(store.getTask(address)?.execution.phase).toBe('idle')
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(false)
  })

  test('preserves a live turn when an older completion snapshot arrives late', () => {
    const store = new RuntimeTaskLifecycleStore('late-completion-test')
    store.syncRuntimeWork(
      runtimeWork(
        task({ running: true, status: 'running', turnStatus: 'inProgress', updatedAt: 20_200 })
      )
    )
    store.turnStarted(address, 'current-turn')

    store.syncRuntimeWork(
      runtimeWork(task({ running: false, status: 'done', completedAt: 10_000, updatedAt: 30_000 }))
    )

    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)
    expect(store.getTask(address)?.turn.id).toBe('current-turn')
    store.syncRuntimeWork(
      runtimeWork(task({ running: false, status: 'done', completedAt: 30_000, updatedAt: 30_000 }))
    )
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(false)
  })

  test('does not revive a completed turn from its earlier millisecond-precision snapshot', () => {
    const store = new RuntimeTaskLifecycleStore('completion-precision-test')
    const started = task({
      running: true,
      status: 'running',
      threadStatus: 'active',
      turnStatus: 'inProgress',
      updatedAt: 1_791_522_458_204,
    })
    store.syncRuntimeWork(runtimeWork(started))
    store.turnStarted(address, 'turn-1')
    store.turnSettled(address, 'turn-1', 'succeeded')
    store.syncTranscript(
      address,
      transcript({
        running: false,
        turns: [{ id: 'turn-1', items: [], status: 'completed', completedAt: 1_791_522_458_000 }],
      })
    )

    store.syncRuntimeWork(runtimeWork(started))

    expect(store.getTask(address)?.derived.isRunning).toBe(false)
    expect(store.getTask(address)?.task?.status).toBe('done')
  })

  test('compares lifecycle transitions by stable fields instead of snapshot identity', () => {
    const store = new RuntimeTaskLifecycleStore('stable-transition-test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))

    const first = store.getTask(address)
    const equivalent = structuredClone(first)

    expect(first).not.toBe(equivalent)
    expect(store.getTask(address)).toBe(first)
    expect(runtimeTaskLifecycleTransitionChanged(first, equivalent)).toBe(false)
    expect(runtimeTaskLifecycleTransitionChanged(null, null)).toBe(false)
    expect(runtimeTaskLifecycleTransitionChanged(null, first)).toBe(true)

    store.turnStarted(address, 'turn-1')
    expect(runtimeTaskLifecycleTransitionChanged(first, store.getTask(address))).toBe(true)

    const beforeContinuableChange = store.getTask(address)
    store.syncRuntimeWork(runtimeWork(task({ running: true, continuable: false })))
    expect(
      runtimeTaskLifecycleTransitionChanged(beforeContinuableChange, store.getTask(address))
    ).toBe(true)
  })

  test('tracks task-local lifecycle revisions across a complete running cycle', () => {
    const store = new RuntimeTaskLifecycleStore('task-revision-test')

    expect(store.getTaskRevision(address)).toBe(0)
    store.syncRuntimeWork(runtimeWork(task({ running: false })))
    const idleRevision = store.getTaskRevision(address)

    store.executorStarted(address)
    const runningRevision = store.getTaskRevision(address)
    store.executorSettled(address)

    expect(store.getTask(address)?.execution.phase).toBe('idle')
    expect(runningRevision).toBeGreaterThan(idleRevision)
    expect(store.getTaskRevision(address)).toBeGreaterThan(runningRevision)
  })

  test('consumes a queued lifecycle block only after a stable transition', () => {
    const store = new RuntimeTaskLifecycleStore('queued-block-transition-test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    const blocked = store.getTask(address)
    const blocks = new Map([['message-1', blocked]])

    expect(consumeRuntimeTaskLifecycleBlock(blocks, 'message-1', store.getTask(address))).toBe(
      false
    )
    expect(blocks.has('message-1')).toBe(true)

    store.turnStarted(address, 'turn-1')
    expect(consumeRuntimeTaskLifecycleBlock(blocks, 'message-1', store.getTask(address))).toBe(true)
    expect(blocks.has('message-1')).toBe(false)
  })

  beforeEach(() => localStorage.clear())

  test('routes executor snapshots to the matching task machine', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))

    expect(store.getTask(address)?.execution).toMatchObject({
      known: true,
      running: true,
      phase: 'running',
    })
    expect(new Set(store.getSnapshot().runningTaskKeys)).toEqual(
      new Set([getRuntimeTaskLifecycleKey(address)])
    )
  })

  test('reconciles a repeated inventory after an address or local admission changes', () => {
    const store = new RuntimeTaskLifecycleStore('inventory-replay')
    const work = runtimeWork(task({ running: true, status: 'running', workspacePath: '' }))
    const workspace = work.projects[0].deviceWorkspaces[0]
    store.syncRuntimeWork(work)
    store.syncRuntimeWork(work)
    store.syncRuntimeWorkspaces([{ ...workspace, workspacePath: '/moved' }])
    expect(store.getTask(address)?.address.workspacePath).toBe('/moved')

    store.syncRuntimeWork(work)
    store.syncRuntimeWork(work)
    store.sendRequested(address)
    expect(store.getTask(address)?.execution.phase).toBe('starting')
    store.syncRuntimeWork(work)
    expect(store.getTask(address)?.execution.phase).toBe('running')
  })

  test('publishes the task snapshot and start transition together', () => {
    const store = new RuntimeTaskLifecycleStore('batched-turn')
    store.syncRuntimeWork(runtimeWork(task()))
    const listener = vi.fn()
    store.subscribe(listener)

    store.batch(() => {
      store.syncRuntimeTask(address, task({ running: true }))
      store.turnStarted(address, 'turn-1')
    })

    expect(listener).toHaveBeenCalledOnce()
    const observed = store.selectTask(store.getSnapshot(), address)
    expect(observed?.execution.running).toBe(true)
    expect(observed?.turn.id).toBe('turn-1')
  })

  test('changes the sidebar snapshot only when a displayed state changes', () => {
    const store = new RuntimeTaskLifecycleStore('sidebar-states')
    const otherAccount = new RuntimeTaskLifecycleStore('another-account')
    expect(store.getSidebarSnapshot().runningRevision).not.toBe(
      otherAccount.getSidebarSnapshot().runningRevision
    )
    store.syncRuntimeTask(address, task({ running: true }))
    const initial = store.getSidebarSnapshot()
    const key = getRuntimeTaskLifecycleKey(address)
    expect(initial.runningTaskKeys.has(key)).toBe(true)
    expect(initial.busyTaskKeys.has(key)).toBe(true)

    store.syncRuntimeTask(address, task({ running: true, title: 'Updated title' }))
    expect(store.getSidebarSnapshot()).toBe(initial)

    store.userInputRequested(address)
    expect(store.getSidebarSnapshot().waitingTaskKeys.has(key)).toBe(true)
    expect(store.getSidebarSnapshot().busyTaskKeys).toBe(initial.busyTaskKeys)
    expect(store.getSidebarSnapshot().runningRevision).toBe(initial.runningRevision)

    const other = { ...address, taskId: 'task-2' }
    store.batch(() => {
      store.remove(address)
      store.syncRuntimeTask(other, task({ taskId: other.taskId, running: true }))
    })
    const swapped = store.getSidebarSnapshot()
    expect(swapped.runningTaskKeys.size).toBe(initial.runningTaskKeys.size)
    expect(swapped.runningRevision).toBeGreaterThan(initial.runningRevision)
  })

  test('keeps execution busy while replacing the running spinner with a waiting signal', () => {
    const store = new RuntimeTaskLifecycleStore('waiting-input-snapshot-test')
    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: true,
          status: 'running',
          interactionStatus: 'waitingForUserInput',
        })
      )
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.running).toBe(true)
    expect(snapshot?.derived.isBusy).toBe(true)
    expect(snapshot?.derived.canSend).toBe(false)
    expect(snapshot?.derived.shouldShowSidebarRunning).toBe(false)
    expect(snapshot?.derived.shouldShowSidebarWaiting).toBe(true)
  })

  test('keeps an idle execution busy when its independent interaction state awaits input', () => {
    const store = new RuntimeTaskLifecycleStore('waiting-input-idle-execution-test')
    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: false,
          status: 'running',
          interactionStatus: 'waitingForUserInput',
        })
      )
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.running).toBe(false)
    expect(snapshot?.derived.isBusy).toBe(true)
    expect(snapshot?.derived.canSend).toBe(false)
    expect(snapshot?.derived.shouldShowSidebarRunning).toBe(false)
    expect(snapshot?.derived.shouldShowSidebarWaiting).toBe(true)
  })

  test('preserves realtime waiting state until an explicit response or snapshot clears it', () => {
    const store = new RuntimeTaskLifecycleStore('waiting-input-realtime-test')
    store.syncRuntimeWork(runtimeWork(task({ running: true, status: 'running' })))

    store.userInputRequested(address)
    expect(store.getTask(address)?.interactionStatus).toBe('waitingForUserInput')

    store.syncRuntimeWork(runtimeWork(task({ running: true, status: 'running' })))
    expect(store.getTask(address)?.derived.shouldShowSidebarWaiting).toBe(true)

    store.turnSettled(address, 'turn-1', 'succeeded')
    expect(store.getTask(address)?.derived.shouldShowSidebarWaiting).toBe(true)

    store.executorSettled(address)
    expect(store.getTask(address)?.execution.running).toBe(false)
    expect(store.getTask(address)?.derived.isBusy).toBe(true)
    expect(store.getTask(address)?.derived.shouldShowSidebarWaiting).toBe(true)

    store.userInputResponded(address)
    expect(store.getTask(address)?.interactionStatus).toBeNull()
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)

    store.userInputRequested(address)
    store.syncRuntimeWork(
      runtimeWork(task({ running: true, status: 'running', interactionStatus: null }))
    )
    expect(store.getTask(address)?.derived.shouldShowSidebarWaiting).toBe(false)
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)
  })

  test('keeps an unanswered async question visible after execution completes and reloads', () => {
    const store = new RuntimeTaskLifecycleStore('async-question-test')
    store.syncRuntimeWork(runtimeWork(task({ running: true, status: 'running' })))
    store.userInputRequested(address, 'async')
    expect(store.getTask(address)?.derived.isBusy).toBe(true)
    expect(store.getTask(address)?.derived.shouldShowSidebarWaiting).toBe(true)
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(false)

    const completedTask = task({
      running: false,
      status: 'done',
      completedAt: 123,
      interactionStatus: 'awaitingUserReply',
    })
    store.turnSettled(address, null, 'succeeded')
    store.syncRuntimeWork(runtimeWork(completedTask))
    expect(store.getTask(address)?.derived).toMatchObject({
      isBusy: false,
      canSend: true,
      shouldShowSidebarWaiting: true,
    })

    const restored = new RuntimeTaskLifecycleStore('async-question-restored-test')
    restored.syncRuntimeWork(runtimeWork(completedTask))
    expect(restored.getTask(address)?.derived.shouldShowSidebarWaiting).toBe(true)
    restored.userInputResponded(address)
    expect(restored.getTask(address)?.derived).toMatchObject({
      isBusy: false,
      shouldShowSidebarWaiting: false,
    })
    restored.syncRuntimeWork(runtimeWork(completedTask))
    restored.sendRequested(address)
    expect(restored.getTask(address)?.derived.shouldShowSidebarWaiting).toBe(true)
    restored.sendRejected(address)
    expect(restored.getTask(address)?.derived.shouldShowSidebarWaiting).toBe(true)
    restored.sendRequested(address)
    restored.sendAccepted(address)
    restored.syncRuntimeWork(
      runtimeWork(
        task({
          running: true,
          status: 'running',
          threadStatus: 'active',
          updatedAt: 124,
          interactionStatus: null,
        })
      )
    )
    expect(restored.getTask(address)?.derived.shouldShowSidebarWaiting).toBe(false)
  })

  test('keeps realtime async input through a terminal snapshot without interaction metadata', () => {
    const store = new RuntimeTaskLifecycleStore('async-question-terminal-test')
    store.syncRuntimeWork(runtimeWork(task({ running: true, status: 'running' })))
    store.userInputRequested(address, 'async')
    store.syncRuntimeWork(runtimeWork(task({ running: false, status: 'done', completedAt: 123 })))
    expect(store.getTask(address)?.derived.shouldShowSidebarWaiting).toBe(true)
    store.syncRuntimeWork(
      runtimeWork(
        task({ running: false, status: 'done', completedAt: 123, interactionStatus: null })
      )
    )
    expect(store.getTask(address)?.derived.shouldShowSidebarWaiting).toBe(false)
  })

  test('does not let a terminal transcript clear newer async interaction state', () => {
    const store = new RuntimeTaskLifecycleStore('async-question-transcript-test')
    store.syncRuntimeWork(
      runtimeWork(task({ running: true, status: 'running', interactionStatus: null }))
    )
    store.userInputRequested(address, 'async')
    store.syncRuntimeTranscriptSnapshot(address, {
      running: false,
      turns: [{ id: 'turn-1', status: 'completed', completedAt: 123 }],
    })
    expect(store.getTask(address)?.derived).toMatchObject({
      isBusy: false,
      shouldShowSidebarWaiting: true,
    })
  })

  test('does not publish a new store snapshot for identical executor work', () => {
    const store = new RuntimeTaskLifecycleStore('identical-executor-work-test')
    const work = runtimeWork(
      task({
        running: true,
        status: 'running',
        threadStatus: 'active',
        turnStatus: 'inProgress',
        updatedAt: 1_786_676_400_000,
        gitInfo: {
          branch: 'fix/runtime-lifecycle',
          changes: [{ path: 'RuntimeTaskLifecycleStore.ts', status: 'modified' }],
        },
      })
    )
    store.syncRuntimeWork(work)
    const snapshot = store.getSnapshot()
    const listener = vi.fn()
    const unsubscribe = store.subscribe(listener)

    store.syncRuntimeWork(structuredClone(work))

    expect(store.getSnapshot()).toBe(snapshot)
    expect(listener).not.toHaveBeenCalled()
    unsubscribe()
  })

  test('applies a point update without replaying an unrelated list entry', () => {
    const store = new RuntimeTaskLifecycleStore('point-executor-work-test')
    const other = { ...address, taskId: 'task-2' }
    const work = runtimeWork(task())
    const workspace = work.projects[0].deviceWorkspaces[0]
    workspace.tasks.push(task({ taskId: other.taskId }))
    store.syncRuntimeWork(work)
    store.syncRuntimeTask(other, task({ taskId: other.taskId, title: 'Newer title' }))
    const otherSnapshot = store.getTask(other)
    workspace.tasks[0] = task({ title: 'Updated title' })
    const pointUpdates: string[] = []
    store.subscribeTaskChanges((keys, before, after) => {
      for (const key of keys) {
        const previous = before.get(key)?.task?.title
        const current = after.get(key)?.task
        pointUpdates.push(`${current?.taskId}: ${previous} → ${current?.title}`)
      }
    })
    const previousTitle = store.getTask(address)?.task?.title

    store.syncRuntimeTask(address, workspace.tasks[0])

    expect(store.getTask(address)?.task?.title).toBe('Updated title')
    expect(pointUpdates).toEqual([`${address.taskId}: ${previousTitle} → Updated title`])
    expect(store.getTask(other)?.task?.title).toBe('Newer title')
    expect(store.getTask(other)).toBe(otherSnapshot)
  })

  test.each([10, 10_000])(
    'publishes a point change using only the affected machine among %i tasks',
    count => {
      const store = new RuntimeTaskLifecycleStore('point-publication-test')
      const work = runtimeWork(task())
      const workspace = work.projects[0].deviceWorkspaces[0]
      workspace.tasks.push(
        ...Array.from({ length: count - 1 }, (_, index) => task({ taskId: 'historical-' + index }))
      )
      store.syncRuntimeWork(work)
      const before = store.getSnapshot()
      const sidebar = store.getSidebarSnapshot()
      const key = getRuntimeTaskLifecycleKey(address)
      const reads = new Set<RuntimeTaskMachine>()
      const getSnapshot = RuntimeTaskMachine.prototype.getSnapshot
      const spy = vi
        .spyOn(RuntimeTaskMachine.prototype, 'getSnapshot')
        .mockImplementation(function (this: RuntimeTaskMachine) {
          reads.add(this)
          return getSnapshot.call(this)
        })

      try {
        store.syncRuntimeTask(address, task({ title: 'New title' }))
        expect(reads.size).toBe(1)
        expect(before.tasks.get(key)?.task?.title).toBe('Task')
        expect(store.getSnapshot().tasks.get(key)?.task?.title).toBe('New title')
        expect(store.getSnapshot().tasks.size).toBe(count)
        expect(store.getSidebarSnapshot()).toBe(sidebar)

        store.sendRequested(address)
        expect(reads.size).toBe(1)
        expect(store.getSnapshot().runningTaskKeys.has(key)).toBe(true)
        expect(before.runningTaskKeys.has(key)).toBe(false)

        store.remove(address)
        expect(reads.size).toBe(1)
        expect(store.getSnapshot().tasks.size).toBe(count - 1)
        expect(store.getTaskAddressById(address.taskId)).toBeNull()
        expect(before.tasks.has(key)).toBe(true)
      } finally {
        spy.mockRestore()
      }
    }
  )

  test('preserves task creation order across status changes and a same-batch recreation', () => {
    const store = new RuntimeTaskLifecycleStore('task-insertion-order')
    const other = { ...address, deviceId: 'another-device' }
    for (const target of [address, other]) store.syncRuntimeTask(target, task())
    const oldSnapshot = store.getSnapshot()
    const originalOrder = [address, other].map(getRuntimeTaskLifecycleKey)

    expect(store.getTaskAddressById(address.taskId)?.deviceId).toBe(address.deviceId)
    store.sendRequested(other)
    store.sendRequested(address)
    expect([...store.getSnapshot().runningTaskKeys]).toEqual(originalOrder)

    store.batch(() => {
      store.remove(address)
      store.syncRuntimeTask(address, task())
    })

    expect([...oldSnapshot.tasks.keys()]).toEqual(originalOrder)
    expect([...store.getSnapshot().tasks.keys()]).toEqual([...originalOrder].reverse())
    expect(store.getTaskAddressById(address.taskId)?.deviceId).toBe(other.deviceId)
  })

  test('uses one lifecycle machine for canonical workspace and remote host addresses', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const remoteAddress = {
      ...address,
      deviceId: 'cloud-device',
      runtime: 'claude_code',
    }

    store.sendRequested(remoteAddress)
    store.sendAccepted(remoteAddress)
    store.turnStarted(remoteAddress, 'turn-1')
    store.syncRuntimeWork({
      projects: [
        {
          project: { key: 'project-1', id: 1, name: 'Wegent' },
          deviceWorkspaces: [
            {
              deviceId: address.deviceId,
              remoteHostId: remoteAddress.deviceId,
              available: true,
              workspacePath: address.workspacePath ?? '',
              tasks: [
                task({
                  runtime: 'claude_code',
                  status: 'done',
                  running: false,
                  completedAt: 1_786_692_066_192,
                  turnStatus: 'completed',
                }),
              ],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 1,
    })

    expect(store.getTask(remoteAddress)?.key).toBe(getRuntimeTaskLifecycleKey(address))
    expect(store.getTask(address)?.task).toMatchObject({
      status: 'done',
      running: false,
      completedAt: 1_786_692_066_192,
    })
    expect(store.getTask(address)?.derived.isRunning).toBe(false)
    expect([...store.getSnapshot().tasks.keys()]).toEqual([getRuntimeTaskLifecycleKey(address)])
  })

  test('uses one lifecycle machine for app devices and their runtime route aliases', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const runtimeAddress = {
      ...address,
      deviceId: 'electron-runtime-device',
    }
    const appAddress = {
      ...address,
      deviceId: 'app-record-65',
    }

    store.syncDevices([
      {
        id: 65,
        device_id: runtimeAddress.deviceId,
        name: 'Local Executor',
        status: 'online',
        is_default: true,
        device_type: 'app',
        bind_shell: 'claudecode',
        socket_device_id: appAddress.deviceId,
        runtime_routes: [
          {
            kind: 'local-ipc',
            device_id: appAddress.deviceId,
            runtime_device_id: runtimeAddress.deviceId,
            status: 'online',
          },
        ],
      },
    ])
    store.syncRuntimeWork({
      projects: [
        {
          project: { key: 'project-1', id: 1, name: 'Wegent' },
          deviceWorkspaces: [
            {
              deviceId: runtimeAddress.deviceId,
              available: true,
              workspacePath: address.workspacePath ?? '',
              tasks: [task({ running: true, status: 'running' })],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 1,
    })
    store.turnStarted(appAddress, 'turn-1')
    store.turnSettled(appAddress, 'turn-1', 'succeeded')

    expect(store.getTask(appAddress)?.key).toBe(getRuntimeTaskLifecycleKey(runtimeAddress))
    expect(store.getTask(runtimeAddress)?.turn).toMatchObject({
      id: null,
      phase: 'idle',
      outcome: 'succeeded',
    })
    expect([...store.getSnapshot().tasks.keys()]).toEqual([
      getRuntimeTaskLifecycleKey(runtimeAddress),
    ])
  })

  test('preserves an alias streaming turn when the canonical machine already exists', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const remoteAddress = {
      ...address,
      deviceId: 'cloud-device',
      runtime: 'claude_code',
    }
    const completedAt = 1_786_692_066_192
    store.syncRuntimeWork(
      runtimeWork(
        task({
          runtime: 'claude_code',
          status: 'done',
          running: false,
          completedAt,
          turnStatus: 'completed',
        })
      )
    )
    store.sendRequested(remoteAddress)
    store.sendAccepted(remoteAddress)
    store.turnStarted(remoteAddress, 'streaming-turn')

    store.syncRuntimeWork({
      projects: [
        {
          project: { key: 'project-1', id: 1, name: 'Wegent' },
          deviceWorkspaces: [
            {
              deviceId: address.deviceId,
              remoteHostId: remoteAddress.deviceId,
              available: true,
              workspacePath: address.workspacePath ?? '',
              tasks: [
                task({
                  runtime: 'claude_code',
                  status: 'done',
                  running: false,
                  completedAt,
                  turnStatus: 'completed',
                }),
              ],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 1,
    })

    expect(store.getTask(remoteAddress)?.key).toBe(getRuntimeTaskLifecycleKey(address))
    expect(store.getTask(address)?.turn).toMatchObject({
      phase: 'streaming',
      id: 'streaming-turn',
    })
    expect(store.getTask(address)?.derived.isRunning).toBe(true)
    expect([...store.getSnapshot().tasks.keys()]).toEqual([getRuntimeTaskLifecycleKey(address)])
  })

  test('reconciles an optimistic start into a queued executor snapshot', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.sendRequested(address)
    store.sendAccepted(address)

    store.syncRuntimeWork(runtimeWork(task({ running: false, status: 'queued' })))

    const snapshot = store.getTask(address)
    expect(snapshot?.execution).toMatchObject({
      known: true,
      running: false,
      phase: 'queued',
    })
    expect(snapshot?.derived).toMatchObject({
      isQueued: true,
      isBusy: true,
      shouldShowSidebarRunning: false,
    })
    expect(new Set(store.getSnapshot().queuedTaskKeys)).toEqual(
      new Set([getRuntimeTaskLifecycleKey(address)])
    )
    expect(new Set(store.getSnapshot().unreadTaskKeys)).toEqual(new Set())
  })

  test('records an accepted send as queued before the next executor snapshot', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: false })))
    store.sendRequested(address)

    store.sendQueued(address, 2)

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('queued')
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.task).toMatchObject({
      running: false,
      status: 'queued',
      queuePosition: 2,
    })
    expect(snapshot?.derived.isQueued).toBe(true)
  })

  test('preserves an active turn when a follow-up is queued', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true, status: 'running' })))
    store.turnStarted(address, 'turn-1')
    store.sendRequested(address)

    store.sendQueued(address, 2)

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('running')
    expect(snapshot?.turn).toMatchObject({
      phase: 'streaming',
      id: 'turn-1',
    })
    expect(snapshot?.task).toMatchObject({
      running: true,
      status: 'running',
    })
    expect(snapshot?.task?.queuePosition).toBeUndefined()
  })

  test('clears a stale queue position when the executor returns null', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: false, status: 'queued', queuePosition: 3 })))
    store.sendRequested(address)

    store.sendQueued(address, null)

    expect(store.getTask(address)?.task?.queuePosition).toBeUndefined()
  })

  test('owns optimistic send, accepted, stream, and settled turn transitions', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task()))

    store.sendRequested(address)
    expect(store.getTask(address)?.turn.phase).toBe('submitting')
    expect(store.getTask(address)?.derived.isRunning).toBe(true)

    store.sendAccepted(address)
    expect(store.getTask(address)?.turn.phase).toBe('awaiting')

    store.turnStarted(address)
    expect(store.getTask(address)?.turn.phase).toBe('streaming')

    store.turnSettled(address, null, 'succeeded')
    expect(store.getTask(address)?.turn.phase).toBe('idle')
    expect(store.getTask(address)?.turn.outcome).toBe('succeeded')
    expect(store.getTask(address)?.derived.isRunning).toBe(true)

    store.syncRuntimeWork(runtimeWork(task({ running: false })))
    expect(store.getTask(address)?.derived.isRunning).toBe(false)
  })

  test('tracks terminal turn outcome without relying on persisted task status', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ status: 'active' })))

    store.turnStarted(address, 'turn-1')
    store.turnSettled(address, 'turn-1', 'succeeded')

    expect(store.getTask(address)?.task?.status).toBe('active')
    expect(store.getTask(address)?.turn.outcome).toBe('succeeded')

    store.turnStarted(address, 'turn-2')
    expect(store.getTask(address)?.turn.outcome).toBeNull()
  })

  test('keeps execution running after turn settlement until the executor becomes idle', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))

    store.turnSettled(address, null, 'succeeded')

    expect(store.getTask(address)?.turn.phase).toBe('idle')
    expect(store.getTask(address)?.turn.outcome).toBe('succeeded')
    expect(store.getTask(address)?.execution.running).toBe(true)

    const accepted = store.syncRuntimeTask(address, task({ running: false }))

    expect(accepted).toBe(true)
    expect(store.getTask(address)?.execution.running).toBe(false)
  })

  test('does not settle execution from a stale idle snapshot cached before the turn', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: false })))
    store.sendRequested(address)
    store.sendAccepted(address)
    store.turnStarted(address, 'turn-1')

    store.turnSettled(address, 'turn-1', 'succeeded')

    expect(store.getTask(address)?.turn.phase).toBe('idle')
    expect(store.getTask(address)?.execution.phase).toBe('running')

    store.syncRuntimeTask(address, task({ running: false }))
    expect(store.getTask(address)?.execution.phase).toBe('idle')
  })

  test('keeps a confirmed-active executor snapshot running after a terminal event', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: true,
          status: 'active',
          threadStatus: 'active',
          turnStatus: 'inProgress',
        })
      )
    )

    store.turnSettled(address, null, 'succeeded')
    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: true,
          status: 'active',
          threadStatus: 'active',
          turnStatus: 'inProgress',
        })
      )
    )

    expect(store.getTask(address)?.execution.running).toBe(true)
    expect(store.getTask(address)?.turn.outcome).toBe('succeeded')
  })

  test('does not revive a completed task from a late active snapshot after its Goal completes', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: false,
          status: 'done',
          completedAt: 1_787_321_634_000,
          goalStatus: 'complete',
        })
      )
    )
    store.goalStatusReceived(address, 'complete')

    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: true,
          status: 'active',
          threadStatus: 'active',
          turnStatus: 'inProgress',
          goalStatus: 'complete',
        })
      )
    )

    expect(store.getTask(address)?.execution.phase).toBe('idle')
    expect(store.getTask(address)?.task).toMatchObject({
      running: false,
      status: 'done',
      goalStatus: 'complete',
    })
  })

  test('allows an explicit send to restart a completed task after its Goal completes', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: false,
          status: 'done',
          completedAt: 1_787_321_634_000,
          goalStatus: 'complete',
        })
      )
    )
    store.goalStatusReceived(address, 'complete')
    store.sendRequested(address)
    store.sendAccepted(address)

    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: true,
          status: 'active',
          threadStatus: 'active',
          turnStatus: 'inProgress',
          goalStatus: 'complete',
        })
      )
    )

    expect(store.getTask(address)?.execution.phase).toBe('running')
    expect(store.getTask(address)?.turn.phase).toBe('awaiting')
  })

  test('ignores the previous terminal snapshot while a completed Goal continuation starts', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const completedAt = 1_787_321_634_000
    const completedTask = task({
      running: false,
      status: 'done',
      completedAt,
      goalStatus: 'complete',
    })
    store.syncRuntimeWork(runtimeWork(completedTask))
    store.goalStatusReceived(address, 'complete')
    store.sendRequested(address)
    store.sendAccepted(address)

    store.syncRuntimeWork(runtimeWork(completedTask))

    expect(store.getTask(address)?.execution.phase).toBe('running')
    expect(store.getTask(address)?.turn.phase).toBe('awaiting')

    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: true,
          status: 'running',
          threadStatus: 'active',
          turnStatus: 'inProgress',
          goalStatus: 'complete',
        })
      )
    )

    expect(store.getTask(address)?.execution.phase).toBe('running')
    expect(store.getTask(address)?.task).toMatchObject({
      running: true,
      status: 'running',
    })
  })

  test('keeps an explicit continuation running when a completed Goal snapshot arrives late', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: false,
          status: 'done',
          completedAt: 1_787_321_634_000,
          goalStatus: 'complete',
        })
      )
    )
    store.goalStatusReceived(address, 'complete')
    store.sendRequested(address)
    store.sendAccepted(address)
    store.turnStarted(address, 'continuation-turn')

    store.goalStatusReceived(address, 'complete')

    expect(store.getTask(address)?.goalStatus).toBe('complete')
    expect(store.getTask(address)?.execution.phase).toBe('running')
    expect(store.getTask(address)?.turn.phase).toBe('streaming')
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)
  })

  test('keeps a live turn running when its active Goal reaches a terminal status', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: 'active' })))
    store.turnStarted(address, 'live-turn')

    store.goalStatusReceived(address, 'complete')

    expect(store.getTask(address)?.goalStatus).toBe('complete')
    expect(store.getTask(address)?.execution.phase).toBe('running')
    expect(store.getTask(address)?.turn.phase).toBe('streaming')
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)
  })

  test('settles a completed Goal before stale running history can recover its final turn', () => {
    const store = new RuntimeTaskLifecycleStore('goal-completion-before-turn')
    const runningWork = runtimeWork(
      task({ running: true, goalStatus: 'active', goalExecutionStatus: 'running' })
    )
    store.syncRuntimeWork(runningWork)
    store.turnStarted(address, 'goal-turn')
    store.goalStatusReceived(address, 'complete')

    store.turnSettled(address, 'goal-turn', 'succeeded')

    expect(store.getTask(address)?.derived.isBusy).toBe(false)
    store.syncRuntimeWork(runningWork)
    store.syncTranscript(
      address,
      transcript({
        running: true,
        turns: [{ id: 'goal-turn', items: [], status: 'streaming' }],
      })
    )
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(false)
    expect(store.getTask(address)?.derived.canSend).toBe(true)

    store.sendRequested(address)
    store.sendAccepted(address)
    store.turnStarted(address, 'continuation-turn')
    store.goalStatusReceived(address, 'complete')
    expect(store.getTask(address)?.derived.isBusy).toBe(true)
    expect(store.getTask(address)?.turn.id).toBe('continuation-turn')
  })

  test('retains a restored native Goal turn identity until its completion arrives', () => {
    const store = new RuntimeTaskLifecycleStore('restored-goal-identity')
    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: true,
          threadStatus: 'active',
          turnStatus: 'inProgress',
          goalStatus: 'active',
          runtimeHandle: { lastTurnId: 'native-goal-turn' },
        })
      )
    )
    store.syncTranscript(
      address,
      transcript({
        running: false,
        turns: [{ id: 'stale-running-state-turn', status: 'streaming', items: [] }],
      })
    )
    expect(store.getTask(address)?.turn.id).toBe('native-goal-turn')
    store.goalStatusReceived(address, 'complete')
    store.turnSettled(address, 'native-goal-turn', 'succeeded')
    expect(store.getTask(address)?.derived.isBusy).toBe(false)
    expect(store.getTask(address)?.derived.canSend).toBe(true)
  })

  test.each(['before', 'after'] as const)(
    'does not restore a completed native turn from a stale snapshot %s executor settlement',
    order => {
      const store = new RuntimeTaskLifecycleStore(`settled-snapshot-${order}`)
      const running = task({
        running: true,
        status: 'running',
        turnStatus: 'inProgress',
        threadStatus: 'active',
        runtimeHandle: { lastTurnId: 'completed-native-turn' },
      })
      store.syncRuntimeWork(runtimeWork(running))
      store.turnStarted(address, 'completed-native-turn')
      store.turnSettled(address, 'completed-native-turn', 'succeeded')
      if (order === 'after') store.executorSettled(address)
      store.syncRuntimeWork(runtimeWork({ ...running, updatedAt: 2000 }))
      expect(store.getTask(address)?.turn.active).toBe(false)
      if (order === 'before') store.executorSettled(address)
      expect(store.getTask(address)?.derived.canSend).toBe(true)
    }
  )

  test('a delayed settled-turn snapshot cannot revive a turn during a rejected send', () => {
    const store = new RuntimeTaskLifecycleStore('settled-turn-rejected-send')
    const running = task({
      running: true,
      status: 'running',
      turnStatus: 'inProgress',
      threadStatus: 'active',
      runtimeHandle: { lastTurnId: 'old-turn' },
    })
    store.syncRuntimeWork(runtimeWork(running))
    store.turnStarted(address, 'old-turn')
    store.turnSettled(address, 'old-turn', 'succeeded')
    store.executorSettled(address)
    store.sendRequested(address)
    store.syncRuntimeWork(runtimeWork({ ...running, updatedAt: 2000 }))
    expect(store.getTask(address)?.turn.id).toBeNull()
    store.sendRejected(address)
    expect(store.getTask(address)?.derived.isBusy).toBe(false)
    expect(store.getTask(address)?.derived.canSend).toBe(true)
  })

  test('restoring another active turn clears the previous turn outcome', () => {
    const store = new RuntimeTaskLifecycleStore('restored-turn-outcome')
    store.turnStarted(address, 'old-turn')
    store.turnSettled(address, 'old-turn', 'failed')
    store.executorSettled(address)
    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: true,
          status: 'running',
          turnStatus: 'inProgress',
          threadStatus: 'active',
          runtimeHandle: { lastTurnId: 'new-turn' },
        })
      )
    )
    expect(store.getTask(address)?.turn.id).toBe('new-turn')
    expect(store.getTask(address)?.turn.outcome).toBeNull()
  })

  test('settles a live turn when its active Goal is explicitly paused', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: 'active' })))
    store.turnStarted(address, 'live-turn')

    store.goalStatusReceived(address, 'paused')

    expect(store.getTask(address)?.goalStatus).toBe('paused')
    expect(store.getTask(address)?.execution.phase).toBe('idle')
    expect(store.getTask(address)?.turn.phase).toBe('idle')
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(false)
  })

  test('recovers a completed task from a confirmed active snapshot without a terminal Goal', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: false,
          status: 'done',
          completedAt: 1_787_321_634_000,
        })
      )
    )
    store.sendRequested(address)
    store.sendAccepted(address)
    store.turnStarted(address, 'follow-up-turn')
    store.executorSettled(address)

    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: true,
          status: 'running',
          threadStatus: 'active',
          turnStatus: 'inProgress',
        })
      )
    )

    expect(store.getTask(address)?.execution.phase).toBe('running')
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)
  })

  test('keeps terminal executor snapshots idle even when running remains true', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const terminalTask = task({ running: true, status: 'complete' })

    store.syncRuntimeWork(runtimeWork(terminalTask))
    store.syncRuntimeWork(runtimeWork(terminalTask))

    expect(store.getTask(address)?.execution.running).toBe(false)
    expect(store.getTask(address)?.turn.phase).toBe('idle')
  })

  test('records worktree creation intent without changing the task address', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address, { workspaceCreationKind: 'worktree' })

    expect(store.getTask(address)?.workspaceCreationKind).toBe('worktree')
    expect(store.getTask(address)?.address).toEqual(address)
  })

  test('rejects a snapshot when a newer send starts before the response arrives', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    store.turnSettled(address, null, 'succeeded')
    const expectedSnapshot = store.getTask(address)

    store.sendRequested(address)
    const accepted = store.syncRuntimeTask(address, task({ running: true }), expectedSnapshot)

    expect(accepted).toBe(false)
    expect(store.getTask(address)?.turn.phase).toBe('submitting')
  })

  test('accepts canonical completion after an equivalent optimistic projection update', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true, status: 'active' })))
    store.turnStarted(address, 'turn-1')
    store.turnSettled(address, 'turn-1', 'succeeded')
    const expectedSnapshot = store.getTask(address)

    store.syncRuntimeWork(runtimeWork(task({ running: false, status: 'active', optimistic: true })))
    expect(runtimeTaskLifecycleTransitionChanged(expectedSnapshot, store.getTask(address))).toBe(
      false
    )

    const accepted = store.syncRuntimeTask(
      address,
      task({
        running: false,
        status: 'active',
        completedAt: 1_786_692_066_192,
      }),
      expectedSnapshot
    )

    expect(accepted).toBe(true)
    expect(store.getTask(address)?.task).toMatchObject({
      running: false,
      status: 'done',
      completedAt: 1_786_692_066_192,
    })
    expect(store.getTask(address)?.execution.phase).toBe('idle')
  })

  test('does not regress a stream that starts before the create acknowledgement', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.turnStarted(address)
    store.sendAccepted(address)

    expect(store.getTask(address)?.turn.phase).toBe('streaming')
    expect(store.getTask(address)?.derived.isThinking).toBe(false)
  })

  test('does not clear an optimistic send from a transcript without executor state', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.syncTranscript(address, transcript())

    expect(store.getTask(address)?.execution.phase).toBe('starting')
    expect(store.getTask(address)?.turn.phase).toBe('submitting')
  })

  test('keeps worktree preparation visible when history arrives before task creation', () => {
    const store = new RuntimeTaskLifecycleStore('pending-worktree')
    store.sendRequested(address, { workspaceCreationKind: 'worktree' })

    // An executor without a task link returns history but no execution state.
    store.syncTranscript(address, transcript())
    expect(store.getTask(address)?.turn.phase).toBe('submitting')
    expect(store.getTask(address)?.workspaceCreationKind).toBe('worktree')
    expect(store.getTask(address)?.derived.isThinking).toBe(true)

    store.sendAccepted(address)
    expect(store.getTask(address)?.turn.phase).toBe('awaiting')

    // The active cache arrives after worktree creation, before MCP startup and
    // the model produce any assistant events.
    store.syncTranscript(address, transcript({ running: true }))
    expect(
      deriveRuntimePaneStatus({
        messages: [],
        currentRuntimeTask: address,
        lifecycle: store.getTask(address),
      }).isWaitingForAssistantIndicator
    ).toBe(true)

    store.syncTranscript(
      address,
      transcript({
        running: false,
        turns: [{ id: 'completed-turn', items: [], status: 'completed', completedAt: 123 }],
      })
    )
    expect(store.getTask(address)?.derived.isBusy).toBe(false)
  })

  test('does not clear an in-flight send from an early idle transcript', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.syncTranscript(address, transcript({ running: false }), {
      preserveActiveTurn: true,
    })

    expect(store.getTask(address)?.execution.phase).toBe('starting')
    expect(store.getTask(address)?.turn.phase).toBe('submitting')

    store.sendAccepted(address)
    store.syncTranscript(address, transcript({ running: false }), {
      preserveActiveTurn: true,
    })

    expect(store.getTask(address)?.execution.phase).toBe('running')
    expect(store.getTask(address)?.turn.phase).toBe('awaiting')
  })

  test('preserves a recovered Goal when an older completed transcript arrives after turn start', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(task({ running: false, status: 'queued', goalStatus: 'active' }))
    )
    store.turnStarted(address, 'recovered-turn')
    const before = store.getTask(address)
    const listener = vi.fn()
    store.subscribe(listener)

    store.syncTranscript(
      address,
      transcript({
        running: false,
        turns: [
          {
            id: 'previous-turn',
            items: [],
            status: 'completed',
            completedAt: 1_786_676_400_000,
          },
        ],
      }),
      { preserveActiveTurn: true }
    )

    expect(store.getTask(address)).toEqual(before)
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)
    expect(listener).not.toHaveBeenCalled()

    store.syncTranscript(
      address,
      transcript({
        running: false,
        turns: [
          {
            id: 'recovered-turn',
            items: [],
            status: 'completed',
            completedAt: 1_786_676_401_000,
          },
        ],
      })
    )
    expect(store.getTask(address)?.execution.phase).toBe('idle')
    expect(store.getTask(address)?.turn.phase).toBe('idle')
    expect(store.getTask(address)?.task?.completedAt).toBe(1_786_676_401_000)
  })

  test('ignores a stale running transcript after the current turn settles', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.sendAccepted(address)
    store.turnStarted(address, 'turn-1')
    store.turnSettled(address, 'turn-1', 'succeeded')
    store.executorSettled(address)
    store.syncTranscript(address, transcript({ running: true }))

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('idle')
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.turn.outcome).toBe('succeeded')
    expect(snapshot?.derived.isBusy).toBe(false)
  })

  test('does not revive a completed turn from its unchanged millisecond start snapshot', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const running = task({
      running: true,
      status: 'running',
      threadStatus: 'active',
      turnStatus: 'inProgress',
      updatedAt: 1_791_473_979_351,
    })
    store.syncRuntimeWork(runtimeWork(running))
    store.turnStarted(address, 'turn-1')
    store.turnSettled(address, 'turn-1', 'succeeded')
    store.syncTranscript(
      address,
      transcript({
        running: false,
        turns: [
          {
            id: 'turn-1',
            items: [],
            status: 'completed',
            completedAt: 1_791_473_979_000,
          },
        ],
      })
    )
    expect(store.getTask(address)?.derived.isBusy).toBe(false)

    store.syncRuntimeWork(runtimeWork(running))

    expect(store.getTask(address)?.derived.isBusy).toBe(false)
    expect(store.getTask(address)?.task?.running).toBe(false)
  })

  test('ignores a stale streaming transcript after the current turn settles', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.sendAccepted(address)
    store.turnStarted(address, 'turn-1')
    store.turnSettled(address, 'turn-1', 'succeeded')
    store.executorSettled(address)
    store.syncTranscript(
      address,
      transcript({
        running: true,
        turns: [{ id: 'turn-1', items: [], status: 'streaming' }],
      })
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('idle')
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.turn.outcome).toBe('succeeded')
    expect(snapshot?.derived.isBusy).toBe(false)
  })

  test('does not revive authoritative completion from a stale streaming transcript', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: false,
          status: 'done',
          completedAt: 1_787_200_000_000,
          turnStatus: 'completed',
          runtimeHandle: { lastTurnId: 'stale-turn' },
        })
      )
    )
    store.syncTranscript(
      address,
      transcript({
        running: true,
        turns: [{ id: 'stale-turn', items: [], status: 'streaming' }],
      })
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('idle')
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.derived.isBusy).toBe(false)
  })

  test('waits for executor confirmation before recovering a new transcript turn', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: false,
          status: 'done',
          completedAt: 1_787_200_000_000,
          turnStatus: 'completed',
          runtimeHandle: { lastTurnId: 'turn-1' },
        })
      )
    )
    store.syncTranscript(
      address,
      transcript({
        running: true,
        turns: [{ id: 'turn-2', items: [], status: 'streaming' }],
      })
    )

    expect(store.getTask(address)?.execution.phase).toBe('idle')
    expect(store.getTask(address)?.turn.phase).toBe('idle')

    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: true,
          status: 'active',
          threadStatus: 'active',
          turnStatus: 'inProgress',
          runtimeHandle: { lastTurnId: 'turn-2' },
        })
      )
    )
    store.syncTranscript(
      address,
      transcript({
        running: true,
        turns: [{ id: 'turn-2', items: [], status: 'streaming' }],
      })
    )

    expect(store.getTask(address)?.execution.phase).toBe('running')
    expect(store.getTask(address)?.turn.phase).toBe('streaming')
    expect(store.getTask(address)?.turn.id).toBe('turn-2')
  })

  test('recovers a streaming transcript after an explicit send restarts a completed task', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: false,
          status: 'done',
          completedAt: 1_787_200_000_000,
          turnStatus: 'completed',
        })
      )
    )
    store.sendRequested(address)
    store.sendAccepted(address)
    store.syncTranscript(
      address,
      transcript({
        running: true,
        turns: [{ id: 'turn-2', items: [], status: 'streaming' }],
      })
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('running')
    expect(snapshot?.turn.phase).toBe('streaming')
    expect(snapshot?.turn.id).toBe('turn-2')
  })

  test('recovers a streaming transcript while an active Goal continues', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: false,
          status: 'done',
          completedAt: 1_787_200_000_000,
          turnStatus: 'completed',
          goalStatus: 'active',
        })
      )
    )
    store.syncTranscript(
      address,
      transcript({
        running: true,
        turns: [{ id: 'goal-turn-2', items: [], status: 'streaming' }],
      })
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('running')
    expect(snapshot?.turn.phase).toBe('streaming')
    expect(snapshot?.turn.id).toBe('goal-turn-2')
  })

  test('ignores a stale running transcript snapshot after the current turn settles', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.sendAccepted(address)
    store.turnStarted(address, 'turn-1')
    store.turnSettled(address, 'turn-1', 'succeeded')
    store.executorSettled(address)
    store.syncRuntimeTranscriptSnapshot(address, {
      running: true,
      turns: [],
    })

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('idle')
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.turn.outcome).toBe('succeeded')
    expect(snapshot?.derived.isBusy).toBe(false)
  })

  test('ignores a late send acceptance after an authoritative completion', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: false,
          status: 'done',
          completedAt: 1_787_200_000_000,
          turnStatus: 'completed',
        })
      )
    )
    store.sendAccepted(address)

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('idle')
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.derived.isBusy).toBe(false)
  })

  test('does not settle an in-flight turn from a non-terminal idle snapshot', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.sendAccepted(address)
    store.syncRuntimeWork(
      runtimeWork(task({ runtime: 'claude_code', running: false, status: 'active' }))
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('running')
    expect(snapshot?.turn.phase).toBe('awaiting')
    expect(snapshot?.derived.isThinking).toBe(true)
  })

  test('ignores a settled transcript from the previous turn and converges on the new completion', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(
        task({
          runtime: 'claude_code',
          running: false,
          status: 'done',
          completedAt: 1_786_676_400_000,
          turnStatus: 'completed',
        })
      )
    )
    store.sendRequested(address)
    store.sendAccepted(address)

    store.syncRuntimeTranscriptSnapshot(address, {
      running: false,
      turns: [
        {
          id: 'previous-turn',
          items: [],
          status: 'completed',
          completedAt: 1_786_676_400_000,
        },
      ],
    })

    expect(store.getTask(address)?.execution.phase).toBe('running')

    store.syncRuntimeTranscriptSnapshot(address, {
      running: false,
      turns: [
        {
          id: 'current-turn',
          items: [],
          status: 'completed',
          completedAt: 1_786_676_401_000,
        },
      ],
    })

    expect(store.getTask(address)?.task).toMatchObject({
      running: false,
      status: 'done',
      completedAt: 1_786_676_401_000,
      turnStatus: 'completed',
    })
    expect(store.getTask(address)?.execution.phase).toBe('idle')
    expect(store.getTask(address)?.turn.phase).toBe('idle')
  })

  test('settles a late stream projection from the matching completed transcript turn', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(
        task({
          runtime: 'claude_code',
          running: false,
          status: 'done',
          completedAt: 1_786_676_400_000,
          turnStatus: 'completed',
        })
      )
    )

    store.turnStarted(address, 'completed-turn')
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)

    store.syncRuntimeTranscriptSnapshot(address, {
      running: false,
      turns: [
        {
          id: 'completed-turn',
          items: [],
          status: 'completed',
          completedAt: 1_786_676_400_000,
        },
      ],
    })

    const snapshot = store.getTask(address)
    expect(snapshot?.task).toMatchObject({
      running: false,
      status: 'done',
      completedAt: 1_786_676_400_000,
    })
    expect(snapshot?.execution.phase).toBe('idle')
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.derived.shouldShowSidebarRunning).toBe(false)
  })

  test('does not clear an active send because a transcript contains historical settled output', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.syncTranscript(
      address,
      transcript({
        turns: [
          {
            id: 'historical-turn',
            items: [],
            status: 'done',
          },
        ],
      }),
      { preserveActiveTurn: true }
    )

    expect(store.getTask(address)?.execution.phase).toBe('starting')
    expect(store.getTask(address)?.turn.phase).toBe('submitting')
  })

  test('keeps an executor-confirmed stream when the original send transport rejects late', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.turnStarted(address)
    store.sendRejected(address)

    expect(store.getTask(address)?.execution.phase).toBe('running')
    expect(store.getTask(address)?.turn.phase).toBe('streaming')
  })

  test('returns an unconfirmed optimistic send to idle when its transport rejects', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.sendRejected(address)

    expect(store.getTask(address)?.execution.phase).toBe('idle')
    expect(store.getTask(address)?.turn.phase).toBe('idle')
  })

  test('recovers from a stale idle view when the provider rejects an overlapping turn', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.turnStarted(address, 'stale-client-turn')
    store.sendRequested(address)
    store.sendBlockedByActiveTurn(address)

    expect(store.getTask(address)?.execution.phase).toBe('running')
    expect(store.getTask(address)?.turn.phase).toBe('idle')
    store.turnSettled(address, 'provider-active-turn', 'succeeded')

    expect(store.getTask(address)?.execution.phase).toBe('running')
    expect(store.getTask(address)?.turn.phase).toBe('idle')

    store.executorSettled(address)
    expect(store.getTask(address)?.execution.phase).toBe('idle')
  })

  test('does not let a stale idle transcript override a live streaming turn', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.turnStarted(address)
    store.syncTranscript(
      address,
      transcript({
        running: false,
        turns: [{ id: 'turn-1', items: [], status: 'streaming' }],
      }),
      { preserveActiveTurn: true }
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('running')
    expect(snapshot?.turn.phase).toBe('streaming')
    expect(snapshot?.derived.isTurnActive).toBe(true)
  })

  test.each([false, true])(
    'preserves a native Goal turn over stale streaming history (running: %s)',
    running => {
      const store = new RuntimeTaskLifecycleStore(`goal-stale-stream-${running}`)
      store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: 'active' })))
      store.turnStarted(address, 'previous-turn')
      store.turnSettled(address, 'previous-turn', 'succeeded')
      store.turnStarted(address, 'native-goal-turn')

      store.syncTranscript(
        address,
        transcript({
          running,
          turns: [
            {
              id: running ? 'previous-turn' : 'stale-history-turn',
              status: 'streaming',
              items: [],
            },
          ],
        })
      )

      expect(store.getTask(address)?.turn.id).toBe('native-goal-turn')
      store.goalStatusReceived(address, 'complete')
      store.syncTranscript(
        address,
        transcript({
          running: false,
          turns: [{ id: 'native-goal-turn', status: 'completed', completedAt: 1000, items: [] }],
        })
      )
      expect(store.getTask(address)?.derived.isBusy).toBe(false)
      expect(store.getTask(address)?.unread).toBe(true)
    }
  )

  test('retains the newer turn when idle history only contains its predecessor', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(task({ running: true, runtimeHandle: { lastTurnId: 'initial-turn' } }))
    )
    store.turnStarted(address, 'initial-turn')
    store.turnSettled(address, 'initial-turn', 'succeeded')
    store.turnStarted(address, 'correction-turn')

    store.syncTranscript(
      address,
      transcript({
        running: false,
        turns: [{ id: 'initial-turn', status: 'completed', completedAt: 1000, items: [] }],
      })
    )

    expect(store.getTask(address)?.turn.id).toBe('correction-turn')
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)

    store.syncTranscript(
      address,
      transcript({
        running: false,
        turns: [{ id: 'correction-turn', status: 'completed', completedAt: 2000, items: [] }],
      })
    )
    expect(store.getTask(address)?.derived.isBusy).toBe(false)
    expect(store.getTask(address)?.task?.completedAt).toBe(2000)
    expect(store.getTask(address)?.task?.runtimeHandle?.lastTurnId).toBe('correction-turn')
  })

  test.each([undefined, 1793108413001])(
    'does not revive a completed continuation from its predecessor snapshot (completedAt: %s)',
    completedAt => {
      const store = new RuntimeTaskLifecycleStore('stale-continuation-snapshot')
      const staleRunningTask = task({
        status: 'running',
        running: true,
        threadStatus: 'idle',
        turnStatus: 'inProgress',
        updatedAt: 1793108412640,
        completedAt: null,
        runtimeHandle: { lastTurnId: 'initial-turn' },
      })
      store.syncRuntimeWork(runtimeWork(staleRunningTask))
      store.turnStarted(address, 'initial-turn')
      store.turnSettled(address, 'initial-turn', 'succeeded')
      store.executorSettled(address)
      store.sendRequested(address)
      store.sendAccepted(address)
      store.turnStarted(address, 'continuation-turn')
      store.turnSettled(address, 'continuation-turn', 'succeeded')
      store.syncTranscript(
        address,
        transcript({
          running: false,
          turns: [
            { id: 'initial-turn', status: 'completed', items: [] },
            { id: 'continuation-turn', status: 'completed', completedAt, items: [] },
          ],
        })
      )
      expect(store.getTask(address)?.derived.canSend).toBe(true)

      store.syncRuntimeWork(runtimeWork(staleRunningTask))

      expect(store.getTask(address)?.turn.latestId).toBe('continuation-turn')
      expect(store.getTask(address)?.derived.canSend).toBe(true)
    }
  )

  test('does not replace a live continuation identity with its predecessor snapshot', () => {
    const store = new RuntimeTaskLifecycleStore('live-continuation-snapshot')
    const runningTask = task({
      status: 'running',
      running: true,
      turnStatus: 'inProgress',
      runtimeHandle: { lastTurnId: 'initial-turn' },
    })
    store.syncRuntimeWork(runtimeWork(runningTask))
    store.turnStarted(address, 'initial-turn')
    store.turnSettled(address, 'initial-turn', 'succeeded')
    store.executorSettled(address)
    store.sendRequested(address)
    store.sendAccepted(address)
    store.turnStarted(address, 'continuation-turn')

    store.syncRuntimeWork(runtimeWork(runningTask))

    expect(store.getTask(address)?.turn).toMatchObject({
      id: 'continuation-turn',
      latestId: 'continuation-turn',
      phase: 'streaming',
    })
    expect(store.getTask(address)?.derived.isBusy).toBe(true)
  })

  test('retains the newer turn when a prior completion snapshot advances its timestamp', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const completed = task({
      running: false,
      status: 'done',
      completedAt: 1000,
      runtimeHandle: { lastTurnId: 'initial-turn' },
    })
    store.syncRuntimeWork(runtimeWork(completed))
    store.turnStarted(address, 'correction-turn')

    store.syncRuntimeWork(runtimeWork({ ...completed, completedAt: 1100 }))

    expect(store.getTask(address)?.turn.id).toBe('correction-turn')
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)

    store.syncRuntimeWork(
      runtimeWork({
        ...completed,
        completedAt: 2000,
        runtimeHandle: { lastTurnId: 'correction-turn' },
      })
    )
    expect(store.getTask(address)?.derived.isBusy).toBe(false)
  })

  test('settles a recovered turn from an executor completion without task metadata', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.turnStarted(address, 'initial-turn')
    store.turnSettled(address, 'initial-turn', 'succeeded')
    store.executorSettled(address)
    store.turnStarted(address, 'recovered-turn')

    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: false,
          status: 'done',
          completedAt: 2000,
          runtimeHandle: { lastTurnId: 'initial-turn' },
        })
      )
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.task).toMatchObject({
      running: false,
      status: 'done',
      completedAt: 2000,
    })
    expect(snapshot?.execution.phase).toBe('idle')
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.derived.isBusy).toBe(false)
  })

  test.each(['submitting', 'awaiting'] as const)(
    'retains a %s continuation when its predecessor history arrives',
    phase => {
      const store = new RuntimeTaskLifecycleStore('test')
      store.turnStarted(address, 'initial-turn')
      store.turnSettled(address, 'initial-turn', 'succeeded')
      store.executorSettled(address)
      store.sendRequested(address)
      if (phase === 'awaiting') store.sendAccepted(address)
      store.turnSettled(address, 'initial-turn', 'succeeded')
      expect(store.getTask(address)?.turn.phase).toBe(phase)

      store.syncTranscript(
        address,
        transcript({
          running: false,
          turns: [{ id: 'initial-turn', status: 'completed', completedAt: 1000, items: [] }],
        })
      )

      expect(store.getTask(address)?.turn.phase).toBe(phase)
      expect(store.getTask(address)?.derived.isBusy).toBe(true)
      store.turnStarted(address, 'correction-turn')
      store.syncTranscript(
        address,
        transcript({
          running: false,
          turns: [{ id: 'correction-turn', status: 'completed', completedAt: 2000, items: [] }],
        })
      )
      expect(store.getTask(address)?.derived.isBusy).toBe(false)
    }
  )

  test('recovers a streaming turn after restart when coarse transcript running state is stale', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.syncTranscript(
      address,
      transcript({
        running: false,
        turns: [{ id: 'restored-turn', items: [], status: 'streaming' }],
      })
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('running')
    expect(snapshot?.turn.phase).toBe('streaming')
    expect(snapshot?.derived.shouldShowSidebarRunning).toBe(true)
    expect(new Set(store.getSnapshot().runningTaskKeys)).toEqual(
      new Set([getRuntimeTaskLifecycleKey(address)])
    )
  })

  test('treats an explicit executor snapshot as authoritative over a live turn', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.turnStarted(address)
    store.syncRuntimeWork(runtimeWork(task({ running: false, status: 'done' })))

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('idle')
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.derived.isThinking).toBe(false)
  })

  test('keeps an identified live turn when the task list still reports prior completion', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: false, status: 'done' })))

    store.turnStarted(address, 'correction-turn')
    store.syncRuntimeWork(runtimeWork(task({ running: false, status: 'done' })))
    store.syncRuntimeWork(runtimeWork(task({ running: false, status: 'done' })))

    const runningSnapshot = store.getTask(address)
    expect(runningSnapshot?.execution.phase).toBe('running')
    expect(runningSnapshot?.turn.phase).toBe('streaming')
    expect(runningSnapshot?.derived.shouldShowSidebarRunning).toBe(true)

    store.turnSettled(address, 'correction-turn')
    expect(store.getTask(address)?.execution.phase).toBe('running')
    expect(store.getTask(address)?.turn.phase).toBe('idle')
  })

  test('keeps an identified live turn over an unchanged completed snapshot', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const completedTask = task({
      runtime: 'claude_code',
      running: false,
      status: 'done',
      completedAt: 1_786_676_400_000,
      turnStatus: 'completed',
    })
    store.syncRuntimeWork(runtimeWork(completedTask))

    store.turnStarted(address, 'late-stream-turn')
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)

    store.syncRuntimeWork(runtimeWork(completedTask))

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('running')
    expect(snapshot?.turn.phase).toBe('streaming')
    expect(snapshot?.derived.shouldShowSidebarRunning).toBe(true)
  })

  test('does not let a stale optimistic work list revive authoritative completion', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(
        task({
          runtime: 'claude_code',
          running: false,
          status: 'done',
          completedAt: 1_786_676_400_000,
          turnStatus: 'completed',
        })
      )
    )

    store.syncRuntimeWork(
      runtimeWork(
        task({
          runtime: 'claude_code',
          running: true,
          status: 'active',
          threadStatus: 'active',
          turnStatus: 'inProgress',
          optimistic: true,
        })
      )
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.task).toMatchObject({
      running: false,
      status: 'done',
      completedAt: 1_786_676_400_000,
    })
    expect(snapshot?.execution.phase).toBe('idle')
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.derived.shouldShowSidebarRunning).toBe(false)
  })

  test('keeps task execution running across an active Goal turn gap', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(task({ running: true, goalStatus: 'active', status: 'active' }))
    )

    store.turnStarted(address)
    store.turnSettled(address)

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.running).toBe(true)
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.derived.isThinking).toBe(false)
    expect(snapshot?.derived.shouldShowUnread).toBe(false)
  })

  test('does not reconstruct running from an active Goal after renderer restart', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(task({ running: false, goalStatus: 'active', status: 'active' }))
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.running).toBe(false)
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.derived.shouldShowUnread).toBe(false)
  })

  test.each(['running', 'recovering'] as const)(
    'restores running from the executor Goal execution %s state',
    goalExecutionStatus => {
      const store = new RuntimeTaskLifecycleStore('test')
      store.syncRuntimeWork(
        runtimeWork(
          task({
            running: false,
            goalStatus: 'active',
            goalExecutionStatus,
            status: 'active',
            completedAt: 1_786_676_400_000,
          })
        )
      )

      const snapshot = store.getTask(address)
      expect(snapshot?.execution.phase).toBe('running')
      expect(snapshot?.derived.shouldShowSidebarRunning).toBe(true)
      expect(snapshot?.task?.status).toBe('active')
    }
  )

  test('restores running from a real executor queued active Goal snapshot', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: false,
          goalStatus: 'active',
          status: 'queued',
          completedAt: 1_789_483_225_000,
        })
      )
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('running')
    expect(snapshot?.derived.shouldShowSidebarRunning).toBe(true)
    expect(snapshot?.task?.status).toBe('queued')
  })

  test('keeps a Goal needing attention idle after restart', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: false,
          goalStatus: 'active',
          goalExecutionStatus: 'needsAttention',
          status: 'active',
          completedAt: 1_786_676_400_000,
        })
      )
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('idle')
    expect(snapshot?.derived.shouldShowSidebarRunning).toBe(false)
  })

  test('keeps a stopped Goal idle when history still contains a streaming turn', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const stoppedTask = task({
      running: false,
      goalStatus: 'active',
      goalExecutionStatus: 'needsAttention',
      status: 'failed',
      completedAt: 1_786_676_400_000,
    })
    store.syncRuntimeWork(runtimeWork(stoppedTask))

    store.syncTranscript(
      address,
      transcript({
        running: true,
        turns: [{ id: 'stopped-turn', status: 'streaming', items: [] }],
      })
    )

    expect(store.getTask(address)?.execution.phase).toBe('idle')
    expect(store.getTask(address)?.turn.phase).toBe('idle')
    expect(store.getTask(address)?.derived.isThinking).toBe(false)
    expect(store.getTask(address)?.derived.isBusy).toBe(false)

    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: true,
          status: 'running',
          goalStatus: 'active',
          goalExecutionStatus: 'running',
          completedAt: null,
        })
      )
    )
    store.turnStarted(address, 'resumed-turn')
    expect(store.getTask(address)?.derived.isRunning).toBe(true)
    expect(store.getTask(address)?.turn.id).toBe('resumed-turn')
    store.syncTranscript(
      address,
      transcript({
        running: true,
        turns: [{ id: 'stopped-turn', status: 'streaming', items: [] }],
      })
    )
    expect(store.getTask(address)?.turn.id).toBe('resumed-turn')
    store.turnSettled(address, 'resumed-turn', 'succeeded')
    expect(store.getTask(address)?.turn.outcome).toBe('succeeded')
  })

  test('preserves a known Goal status when a later executor snapshot omits it', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: 'active' })))

    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: undefined })))

    expect(store.getTask(address)?.goalStatus).toBe('active')
  })

  test('ignores stale snapshots while an optimistic start awaits executor confirmation', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: false })))
    store.sendRequested(address)
    store.sendAccepted(address)

    store.syncRuntimeWork(runtimeWork(task({ running: false })))
    expect(store.getTask(address)?.execution.running).toBe(true)
    expect(store.getTask(address)?.turn.phase).toBe('awaiting')

    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    expect(store.getTask(address)?.execution.running).toBe(true)
  })

  test('settles the active turn when an authoritative terminal snapshot is idle', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: false })))
    store.sendRequested(address)
    store.sendAccepted(address)

    store.syncRuntimeWork(runtimeWork(task({ running: false, status: 'failed' })))

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('idle')
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.derived.isBusy).toBe(false)
    expect(snapshot?.derived.isThinking).toBe(false)
  })

  test('ignores stale running snapshots after a terminal transition until idle is confirmed', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    store.executorSettled(address)

    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    expect(store.getTask(address)?.execution.running).toBe(false)

    store.syncRuntimeWork(runtimeWork(task({ running: false })))
    expect(store.getTask(address)?.execution.running).toBe(false)
  })

  test('keeps a completed turn busy while executor snapshots remain active', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    store.turnStarted(address, 'turn-1')
    store.turnSettled(address, 'turn-1')

    store.syncRuntimeWork(
      runtimeWork(
        task({
          completedAt: '2026-08-14T19:26:26+08:00',
          running: true,
          status: 'active',
          threadStatus: 'active',
          turnStatus: 'inProgress',
        })
      )
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.running).toBe(true)
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.derived.isBusy).toBe(true)
  })

  test('accepts an executor-confirmed autonomous turn after the previous turn settles', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    store.turnStarted(address, 'turn-1')
    store.turnSettled(address, 'turn-1', 'succeeded')
    store.executorSettled(address)

    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: true,
          status: 'running',
          threadStatus: 'active',
          turnStatus: 'inProgress',
        })
      )
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.running).toBe(true)
    expect(snapshot?.turn.outcome).toBe('succeeded')
    expect(snapshot?.derived.shouldShowSidebarRunning).toBe(true)
    expect(new Set(store.getSnapshot().runningTaskKeys)).toEqual(
      new Set([getRuntimeTaskLifecycleKey(address)])
    )
  })

  test('does not let an optimistic projection settle an executor that remains active', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    store.turnStarted(address, 'turn-1')
    store.turnSettled(address, 'turn-1', 'succeeded')

    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: true,
          status: 'active',
          threadStatus: 'active',
          turnStatus: 'inProgress',
          optimistic: true,
        })
      )
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('running')
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.derived.shouldShowSidebarRunning).toBe(true)
  })

  test('ignores a settled event from an older turn after a newer turn starts', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.turnStarted(address, 'turn-1')
    store.turnStarted(address, 'turn-2')

    store.turnSettled(address, 'turn-1')

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.running).toBe(true)
    expect(snapshot?.turn.phase).toBe('streaming')
    expect(snapshot?.derived.shouldShowSidebarRunning).toBe(true)
  })

  test('keeps a live stream when an idle executor snapshot lags behind it', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: false })))

    store.turnStarted(address)
    store.syncRuntimeWork(runtimeWork(task({ running: false, status: 'active' })))

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('running')
    expect(snapshot?.turn.phase).toBe('streaming')
    expect(snapshot?.derived.shouldShowSidebarRunning).toBe(true)
  })

  test('marks a running task unread when startup reconciliation settles it', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    store.syncRuntimeWork(runtimeWork(task({ running: true })))

    store.syncRuntimeTranscriptSnapshot(address, {
      running: false,
      turns: [
        {
          id: 'restored-turn',
          items: [],
          status: 'completed',
          completedAt: 1_786_692_066_192,
        },
      ],
    })

    expect(store.getTask(address)?.derived.shouldShowUnread).toBe(true)
  })

  test('marks work interrupted by an app restart unread', () => {
    const previousStore = new RuntimeTaskLifecycleStore('test')
    previousStore.syncRuntimeWork(runtimeWork(task()))
    previousStore.executorStarted(address)

    const restoredStore = new RuntimeTaskLifecycleStore('test')
    restoredStore.syncRuntimeWork(
      runtimeWork(
        task({
          running: false,
          status: 'cancelled',
          completedAt: 1_786_692_066_192,
          turnStatus: 'interrupted',
        })
      )
    )

    expect(restoredStore.getTask(address)?.derived.shouldShowUnread).toBe(true)
    expect(localStorage.getItem('wework.runtimeTaskLifecycle.test.running.v2')).toBe('[]')
  })

  test('marks background non-Goal completion unread and clears it when opened', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    store.executorSettled(address)

    expect(store.getTask(address)?.derived.shouldShowUnread).toBe(true)

    store.setCurrentTask(address)
    expect(store.getTask(address)?.derived.shouldShowUnread).toBe(false)
  })

  test('marks the open task unread when it settles while the window is unfocused', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    store.setCurrentTask(address)
    store.setWindowFocused(false)
    store.executorSettled(address)

    expect(store.getTask(address)?.derived.shouldShowUnread).toBe(true)

    store.setWindowFocused(true)
    expect(store.getTask(address)?.derived.shouldShowUnread).toBe(false)
  })

  test('keeps the open task unread when a late device alias migration resolves', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const appAddress = { ...address, deviceId: 'app-record-65' }
    store.syncRuntimeWork(runtimeWork(task({ running: true }), appAddress.deviceId))
    store.setCurrentTask(appAddress)
    store.setWindowFocused(false)
    store.executorSettled(appAddress)
    store.syncRuntimeWork(runtimeWork(task({ running: false }), appAddress.deviceId))

    expect(store.getTask(appAddress)?.derived.shouldShowUnread).toBe(true)

    store.syncDevices([
      {
        id: 65,
        device_id: address.deviceId,
        name: 'Local Executor',
        status: 'online',
        is_default: true,
        device_type: 'app',
        bind_shell: 'claudecode',
        socket_device_id: appAddress.deviceId,
        runtime_routes: [
          {
            kind: 'local-ipc',
            device_id: appAddress.deviceId,
            runtime_device_id: address.deviceId,
            status: 'online',
          },
        ],
      },
    ])

    expect(store.getCurrentTask()?.address.deviceId).toBe(address.deviceId)
    expect(store.getTask(appAddress)?.derived.shouldShowUnread).toBe(true)
  })

  test('never marks an active Goal turn gap unread', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: 'active' })))
    store.turnStarted(address)
    store.turnSettled(address)

    expect(store.getTask(address)?.derived.shouldShowUnread).toBe(false)
  })

  test('marks background Goal completion unread when Goal inactivity arrives after idle', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: 'active' })))

    store.executorSettled(address)
    expect(store.getTask(address)?.derived.shouldShowUnread).toBe(false)

    store.goalStatusReceived(address, null)

    expect(store.getTask(address)?.derived.shouldShowUnread).toBe(true)
  })

  test('reports auto-supervised completion after the final turn review, even after reload', () => {
    const running = (turnId: string, revision: string) =>
      task({
        running: true,
        snapshotRevision: revision,
        executionState: {
          revision,
          phase: 'running',
          turnId,
          latestTurnId: turnId,
          outcome: null,
        },
      })
    const awaitingReview = (turnId: string, revision: string) =>
      task({
        snapshotRevision: revision,
        executionState: {
          revision,
          phase: 'idle',
          turnId: null,
          latestTurnId: turnId,
          outcome: 'succeeded',
        },
        supervisorCompletionPending: true,
      })
    const store = new RuntimeTaskLifecycleStore('supervisor-completion')
    store.syncRuntimeTask(address, running('first', '1'))
    store.syncRuntimeTask(address, awaitingReview('first', '2'))
    expect(store.getSnapshot().unreadTaskKeys.size).toBe(0)

    store.syncRuntimeTask(address, running('correction', '3'))
    const correction = awaitingReview('correction', '4')
    store.syncRuntimeTask(address, correction)
    expect(store.getSnapshot().unreadTaskKeys.size).toBe(0)

    const restored = new RuntimeTaskLifecycleStore('supervisor-completion')
    restored.syncRuntimeTask(address, correction)
    restored.syncRuntimeTask(address, {
      ...awaitingReview('first', '2'),
      supervisorCompletionPending: false,
    })
    expect(restored.getSnapshot().unreadTaskKeys.size).toBe(0)

    const reviewed = { ...correction, snapshotRevision: '5', supervisorCompletionPending: false }
    restored.syncRuntimeTask(address, reviewed)
    expect(restored.getSnapshot().unreadTaskKeys.size).toBe(1)

    restored.markRead(address)
    restored.syncRuntimeTask(address, reviewed)
    expect(restored.getSnapshot().unreadTaskKeys.size).toBe(0)
  })

  test('does not let a stale active executor snapshot overwrite Goal completion', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: 'active' })))

    store.goalStatusReceived(address, 'complete')
    store.syncRuntimeWork(
      runtimeWork(task({ running: false, goalStatus: 'active', status: 'done' }))
    )

    expect(store.getTask(address)?.goalStatus).toBe('complete')
    expect(store.getTask(address)?.derived.shouldShowUnread).toBe(true)
  })

  test('does not let a stale active executor snapshot restore an authoritative Goal clear', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: 'active' })))

    store.goalStatusReceived(address, null)
    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: 'active' })))

    expect(store.getTask(address)?.goalStatus).toBeNull()
  })

  test('preserves an explicit executor Goal clear against an equal-time stale snapshot', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const updatedAt = 1_789_387_200_000
    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: 'active', updatedAt })))

    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: null, updatedAt })))
    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: 'active', updatedAt })))

    expect(store.getTask(address)?.goalStatus).toBeNull()
  })

  test.each(['paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'] as const)(
    'settles execution when the Goal reports %s',
    goalStatus => {
      const store = new RuntimeTaskLifecycleStore('test')
      store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: 'active' })))
      store.turnStarted(address, 'goal-turn')
      store.turnSettled(address, 'goal-turn')

      store.goalStatusReceived(address, goalStatus)

      expect(store.getTask(address)?.goalStatus).toBe(goalStatus)
      expect(store.getTask(address)?.execution.running).toBe(false)
      expect(store.getTask(address)?.turn.phase).toBe('idle')
    }
  )

  test('migrates optimistic lifecycle state when the executor resolves a new task identity', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const resolved = { ...address, taskId: 'resolved-task' }
    store.sendRequested(address, { workspaceCreationKind: 'worktree' })

    store.rename(address, resolved)
    store.sendAccepted(resolved)

    expect(store.getTask(address)).toBeNull()
    expect(store.getTask(resolved)?.execution.running).toBe(true)
    expect(store.getTask(resolved)?.turn.phase).toBe('awaiting')
    expect(store.getTask(resolved)?.workspaceCreationKind).toBe('worktree')

    // A managed workspace can resolve its first task summary after the address changes.
    const queued = { ...address, taskId: 'queued-task' }
    store.sendRequested(address, { workspaceCreationKind: 'worktree' })
    store.rename(address, queued)
    const summary = task({
      taskId: queued.taskId,
      title: 'Queued task',
      status: 'queued',
      optimistic: true,
      queuePosition: 2,
    })
    store.syncRuntimeTask(queued, summary)
    expect(store.getTask(queued)).toMatchObject({
      task: summary,
      execution: { phase: 'queued' },
      turn: { phase: 'idle' },
    })
  })

  test('migrates Goal status when the executor resolves a new task identity', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const resolved = { ...address, taskId: 'resolved-task' }
    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: 'active' })))

    store.rename(address, resolved)

    expect(store.getTask(address)).toBeNull()
    expect(store.getTask(resolved)?.task?.taskId).toBe(resolved.taskId)
    expect(store.getTask(resolved)?.goalStatus).toBe('active')
    expect(store.getTask(resolved)?.execution.running).toBe(true)
  })

  test('notifies subscribers even when unread persistence fails', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    const listener = vi.fn()
    store.subscribe(listener)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const originalSetItem = Storage.prototype.setItem
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(function (key, value) {
        if (key === 'wework.runtimeTaskLifecycle.test.unread.v2') {
          throw new Error('storage unavailable')
        }
        return originalSetItem.call(this, key, value)
      })

    store.executorSettled(address)

    expect(store.getTask(address)?.derived.shouldShowUnread).toBe(true)
    expect(listener).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledOnce()
    setItem.mockRestore()
    warn.mockRestore()
  })

  test('does not rewrite unchanged unread persistence on unrelated lifecycle events', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    const setItem = vi.spyOn(Storage.prototype, 'setItem')

    store.executorSettled(address)
    store.goalStatusReceived(address, 'paused')

    expect(
      setItem.mock.calls.filter(([key]) => key === 'wework.runtimeTaskLifecycle.test.unread.v2')
    ).toHaveLength(1)
    setItem.mockRestore()
  })

  test('ignores unread and running state persisted by the broken v1 schema', () => {
    const key = getRuntimeTaskLifecycleKey(address)
    localStorage.setItem('wework.runtimeTaskLifecycle.test.unread', JSON.stringify([key]))
    localStorage.setItem('wework.runtimeTaskLifecycle.test.running', JSON.stringify([key]))

    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(
        task({
          running: false,
          status: 'done',
          completedAt: 1_786_692_066_192,
        })
      )
    )

    expect(store.getTask(address)?.derived.shouldShowUnread).toBe(false)
    expect(new Set(store.getSnapshot().runningTaskKeys)).toEqual(new Set())
  })

  test('gates every lifecycle mutation through one provider ownership boundary', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(
        task({
          status: 'done',
          running: false,
          completedAt: 1_786_692_066_192,
          turnStatus: 'completed',
        })
      )
    )
    let ownsWrites = false
    const providerView = createRuntimeTaskLifecycleOwnershipView(store, () => ownsWrites)
    const settledSnapshot = store.getSnapshot()

    expect(providerView.subscribe).toBe(providerView.subscribe)
    expect(providerView.getSnapshot).toBe(providerView.getSnapshot)
    expect(providerView.syncRuntimeWork).toBe(providerView.syncRuntimeWork)

    providerView.syncRuntimeWork(runtimeWork(task({ status: 'active', running: true })))
    providerView.syncRuntimeTask(address, task({ status: 'active', running: true }))
    providerView.setCurrentTask(address)
    providerView.sendRequested(address)
    providerView.sendAccepted(address)
    providerView.sendRejected(address)
    providerView.sendBlockedByActiveTurn(address)
    providerView.stopRequested(address)
    providerView.stopRejected(address)
    providerView.executorStarted(address)
    providerView.executorSettled(address)
    providerView.turnStarted(address, 'hidden-turn')
    providerView.turnSettled(address, 'hidden-turn', 'succeeded')
    providerView.syncTranscript(address, {
      taskId: address.taskId,
      workspacePath: address.workspacePath ?? '',
      runtime: 'claude_code',
      running: true,
      messages: [],
      turns: [],
    })
    providerView.goalStatusReceived(address, 'active')
    providerView.markRead(address)
    providerView.rename(address, { ...address, taskId: 'hidden-renamed-task' })
    providerView.remove(address)

    expect(providerView.getSnapshot()).toBe(settledSnapshot)
    expect(providerView.getTask(address)?.derived.isRunning).toBe(false)
    expect(store.getTask({ ...address, taskId: 'hidden-renamed-task' })).toBeNull()

    ownsWrites = true
    providerView.turnStarted(address, 'owned-turn')

    expect(store.getTask(address)?.derived.isRunning).toBe(true)
    expect(store.getTask(address)?.turn.id).toBe('owned-turn')
  })
})
