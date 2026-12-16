import { describe, expect, test, vi } from 'vitest'
import {
  getRuntimeTaskLifecycleKey,
  RuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'
import type { RuntimeTaskAddress } from '@/types/api'
import { createPriorityLifecycleAttentionSource } from './desktopSidebarPriorityAttention'

function address(taskId: string): RuntimeTaskAddress {
  return {
    deviceId: 'local-device',
    taskId,
    workspacePath: '/repo/example-project',
  }
}

describe('createPriorityLifecycleAttentionSource', () => {
  test('tracks matched running and waiting tasks incrementally via subscribeTaskChanges', () => {
    const store = new RuntimeTaskLifecycleStore('priority-attention-incremental')
    const trackedA = address('task-a')
    const trackedB = address('task-b')
    const unrelated = address('task-unrelated')
    const keyA = getRuntimeTaskLifecycleKey(trackedA)
    const keyB = getRuntimeTaskLifecycleKey(trackedB)

    const globalSubscribeSpy = vi.spyOn(store, 'subscribe')
    const source = createPriorityLifecycleAttentionSource(new Set([keyA, keyB]), store)
    const listener = vi.fn()
    const unsubscribe = source.subscribe(listener)

    expect(globalSubscribeSpy).not.toHaveBeenCalled()
    expect(source.getNeedsAttention()).toBe(false)

    // Unrelated task changes must not notify listeners or flip attention.
    store.turnStarted(unrelated, 'turn-u')
    expect(source.getNeedsAttention()).toBe(false)
    expect(listener).not.toHaveBeenCalled()

    // Tracked task starts running -> flips false -> true (1 notification).
    store.turnStarted(trackedA, 'turn-a')
    expect(source.getNeedsAttention()).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)

    // Second tracked task also starts running -> stays true (no extra notification).
    store.turnStarted(trackedB, 'turn-b')
    expect(source.getNeedsAttention()).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)

    // First task settles and stops running while second is still running -> stays true (no notification).
    store.turnSettled(trackedA, 'turn-a')
    store.syncRuntimeTask(trackedA, {
      taskId: trackedA.taskId,
      workspacePath: trackedA.workspacePath ?? '',
      title: 'Task A',
      runtime: 'codex',
      running: false,
    })
    expect(store.getSidebarSnapshot().runningTaskKeys.has(keyA)).toBe(false)
    expect(source.getNeedsAttention()).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)

    // Unchanged sidebarSnapshot (e.g. title update) must not re-scan or notify.
    const sidebarBefore = store.getSidebarSnapshot()
    const runningHasSpy = vi.spyOn(sidebarBefore.runningTaskKeys, 'has')
    store.syncRuntimeTask(trackedB, {
      taskId: trackedB.taskId,
      workspacePath: trackedB.workspacePath ?? '',
      title: 'Task B updated',
      runtime: 'codex',
      running: true,
    })
    expect(store.getSidebarSnapshot()).toBe(sidebarBefore)
    expect(runningHasSpy).not.toHaveBeenCalled()
    expect(listener).toHaveBeenCalledTimes(1)

    // Task enters waiting while running, then stops running -> stays true via waiting alone.
    store.userInputRequested(trackedB)
    store.turnSettled(trackedB, 'turn-b')
    store.syncRuntimeTask(trackedB, {
      taskId: trackedB.taskId,
      workspacePath: trackedB.workspacePath ?? '',
      title: 'Task B updated',
      runtime: 'codex',
      running: false,
    })
    expect(store.getSidebarSnapshot().runningTaskKeys.has(keyB)).toBe(false)
    expect(store.getSidebarSnapshot().waitingTaskKeys.has(keyB)).toBe(true)
    expect(source.getNeedsAttention()).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)

    // Responding to user input moves the task from waiting back to running -> stays true.
    store.userInputResponded(trackedB)
    expect(store.getSidebarSnapshot().waitingTaskKeys.has(keyB)).toBe(false)
    expect(store.getSidebarSnapshot().runningTaskKeys.has(keyB)).toBe(true)
    expect(source.getNeedsAttention()).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)

    // Settling the resumed turn clears the last matched task -> flips true -> false (2nd notification).
    store.turnStarted(trackedB, 'turn-b2')
    store.turnSettled(trackedB, 'turn-b2')
    store.syncRuntimeTask(trackedB, {
      taskId: trackedB.taskId,
      workspacePath: trackedB.workspacePath ?? '',
      title: 'Task B updated',
      runtime: 'codex',
      running: false,
    })
    expect(store.getSidebarSnapshot().runningTaskKeys.has(keyB)).toBe(false)
    expect(source.getNeedsAttention()).toBe(false)
    expect(listener).toHaveBeenCalledTimes(2)

    unsubscribe()
  })

  test('catches up lifecycle changes made between source creation and subscribe', () => {
    const store = new RuntimeTaskLifecycleStore('priority-attention-sync')
    const tracked = address('task-sync')
    const key = getRuntimeTaskLifecycleKey(tracked)
    const source = createPriorityLifecycleAttentionSource(new Set([key]), store)
    expect(source.getNeedsAttention()).toBe(false)

    // Mutate before subscribing (simulates render-to-commit gap).
    store.turnStarted(tracked, 'turn-1')
    const listener = vi.fn()
    const unsubscribe = source.subscribe(listener)

    expect(source.getNeedsAttention()).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)

    unsubscribe()
  })
})
