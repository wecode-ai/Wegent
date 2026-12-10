import { describe, expect, test } from 'vitest'
import type { RuntimeTaskSummary, RuntimeWorkListResponse } from '@/types/api'
import { compareRuntimeTaskSnapshotFreshness } from './projection'
import { RuntimeTaskLifecycleStore } from './RuntimeTaskLifecycleStore'
import { initialWorkbenchState, workbenchReducer } from '../workbenchReducer'
import { mergeRuntimeWorkLists } from '../runtimeWorkMerge'
import { resolveConversationActiveModelState } from '@/components/layout/workspace-panels/conversationModelControls'

const address = { deviceId: 'device', taskId: 'task', workspacePath: '/work' }
const previous: RuntimeTaskSummary = {
  ...address,
  title: 'Waiting',
  runtime: 'codex',
  snapshotRevision: '100',
  executionState: {
    epoch: 'before-restart',
    revision: '900',
    phase: 'idle',
    turnId: null,
    latestTurnId: 'completed-turn',
    outcome: 'succeeded',
  },
  runtimeHandle: {
    lastTurnId: 'completed-turn',
    threadId: 'native-thread',
    origin: { type: 'project_session', id: 'original-binding' },
    conversationSessions: [{ threadId: 'native-thread' }],
    connectionEventSubscriptions: [{ status: 'armed', error_code: 'connection_unavailable' }],
  },
}
const recovered: RuntimeTaskSummary = {
  ...address,
  title: 'Waiting',
  runtime: 'codex',
  snapshotRevision: '101',
  runtimeHandle: {
    connectionEventSubscriptions: [{ status: 'armed', error_code: null }],
    lastTurnId: 'another-turn',
    threadId: 'another-thread',
    origin: { type: 'unrelated-binding' },
    conversationSessions: [],
  },
}
const work = (task: RuntimeTaskSummary): RuntimeWorkListResponse => ({
  projects: [],
  chats: [{ deviceId: 'device', workspacePath: '/work', tasks: [task] }],
  totalTasks: 1,
})

describe('persistent metadata and native lifecycle ownership', () => {
  const assertRecovered = (task: RuntimeTaskSummary | null | undefined) => {
    expect(task?.executionState).toEqual(previous.executionState)
    expect(task?.snapshotRevision).toBe('101')
    expect(task?.runtimeHandle).toEqual({
      ...previous.runtimeHandle,
      connectionEventSubscriptions: recovered.runtimeHandle!.connectionEventSubscriptions,
    })
  }
  test('refreshing the workbench recovers listener health without replacing native execution', () => {
    let state = workbenchReducer(initialWorkbenchState, {
      type: 'runtime_work_refreshed',
      runtimeWork: work(previous),
    })
    state = workbenchReducer(state, {
      type: 'runtime_work_refreshed',
      runtimeWork: work(recovered),
    })
    assertRecovered(state.runtimeWork?.chats[0].tasks[0])
    state = workbenchReducer(state, { type: 'runtime_work_refreshed', runtimeWork: work(previous) })
    assertRecovered(state.runtimeWork?.chats[0].tasks[0])
  })
  test('local and remote list merges preserve newer metadata in both source orders', () => {
    for (const [first, second] of [
      [previous, recovered],
      [recovered, previous],
    ]) {
      assertRecovered(mergeRuntimeWorkLists(work(first), work(second)).chats[0].tasks[0])
    }
  })
  test('lifecycle consumers accept new metadata and reject a late error snapshot', () => {
    const store = new RuntimeTaskLifecycleStore('event-recovery-metadata')
    store.syncRuntimeTask(address, previous)
    store.syncRuntimeTask(address, recovered)
    assertRecovered(store.getTask(address)?.task)
    store.syncRuntimeTask(address, previous)
    assertRecovered(store.getTask(address)?.task)
  })
  test('updates task permissions without replacing the native execution projection', () => {
    const store = new RuntimeTaskLifecycleStore('permission-metadata')
    const initial: RuntimeTaskSummary = {
      ...previous,
      runtimeHandle: {
        origin: { type: 'stand_in_task', userId: 7 },
        taskPermissions: { permissionMode: 'workspace-write' },
      },
    }
    store.syncRuntimeTask(address, initial)
    store.syncRuntimeTask(address, {
      ...initial,
      snapshotRevision: '101',
      runtimeHandle: { ...initial.runtimeHandle, taskPermissions: { permissionMode: 'read-only' } },
    })
    store.syncRuntimeTask(address, initial)
    expect(store.getTask(address)?.task).toMatchObject({
      executionState: previous.executionState,
      snapshotRevision: '101',
      runtimeHandle: { taskPermissions: { permissionMode: 'read-only' } },
    })
  })
  test('duplicate project and chat projections share metadata without changing the lifecycle winner', () => {
    const project: RuntimeWorkListResponse = {
      projects: [
        {
          project: { id: 7, name: 'Project' },
          deviceWorkspaces: [
            { deviceId: address.deviceId, workspacePath: address.workspacePath, tasks: [previous] },
          ],
        },
      ],
      chats: [],
      totalTasks: 1,
    }
    const merged = mergeRuntimeWorkLists(project, work(recovered))
    const tasks = [
      ...merged.chats,
      ...merged.projects.flatMap(project => project.deviceWorkspaces),
    ].flatMap(workspace => workspace.tasks)
    expect(tasks).toHaveLength(1)
    assertRecovered(tasks[0])
  })
  test('unifies conversation active thread and model state by snapshot freshness', () => {
    const olderDetailTask: RuntimeTaskSummary = {
      ...address,
      title: 'Shared',
      runtime: 'codex',
      threadId: 'thread-1',
      snapshotRevision: '10',
      modelSelection: { modelName: 'gpt-6.1-sol', modelType: 'runtime' },
      runtimeHandle: {
        threadId: 'thread-1',
        activeModelProvider: { threadId: 'thread-1', provider: 'openai' },
      },
    }
    const newerLifecycleTask: RuntimeTaskSummary = {
      ...address,
      title: 'Shared',
      runtime: 'codex',
      threadId: 'thread-2',
      snapshotRevision: '11',
      modelSelection: { modelName: 'Huoshan', modelType: 'public' },
      runtimeHandle: {
        threadId: 'thread-2',
        activeModelProvider: { threadId: 'thread-2', provider: 'router' },
      },
    }
    const detailState = {
      taskId: address.taskId,
      selection: olderDetailTask.modelSelection ?? null,
      runtimeHandle: olderDetailTask.runtimeHandle,
      threadId: olderDetailTask.threadId,
      task: olderDetailTask,
      revalidatedLifecycleTask: olderDetailTask,
    }
    expect(resolveConversationActiveModelState(detailState, newerLifecycleTask)).toMatchObject({
      threadId: 'thread-2',
      selection: { modelName: 'Huoshan', modelType: 'public' },
      needsRevalidation: false,
    })
    // A newer confirmed detail read (even with explicit null modelSelection) beats an older lifecycle task.
    const newerEmptyDetail = {
      taskId: address.taskId,
      selection: null,
      runtimeHandle: { threadId: 'thread-2' },
      threadId: 'thread-2',
      task: { ...newerLifecycleTask, snapshotRevision: '12', modelSelection: null },
      revalidatedLifecycleTask: olderDetailTask,
    }
    expect(resolveConversationActiveModelState(newerEmptyDetail, newerLifecycleTask)).toBe(
      newerEmptyDetail
    )
    // Closed conversationSessions causally proves thread-2 succeeded thread-1 even without revisions/timestamps.
    const legacyDetail = {
      taskId: address.taskId,
      selection: olderDetailTask.modelSelection ?? null,
      runtimeHandle: { threadId: 'thread-1' },
      threadId: 'thread-1',
      task: {
        ...olderDetailTask,
        snapshotRevision: undefined,
        runtimeHandle: { threadId: 'thread-1' },
      },
      revalidatedLifecycleTask: null,
    }
    const causalLifecycleTask: RuntimeTaskSummary = {
      ...newerLifecycleTask,
      snapshotRevision: undefined,
      runtimeHandle: {
        threadId: 'thread-2',
        conversationSessions: [{ threadId: 'thread-1', startedAt: 1, closedAt: 2 }],
      },
    }
    expect(resolveConversationActiveModelState(legacyDetail, causalLifecycleTask)).toMatchObject({
      threadId: 'thread-2',
      needsRevalidation: false,
    })
    // Without verifiable ordering, a conflicting thread does not overwrite confirmed detail; it triggers revalidation.
    const unverifiedStaleTask: RuntimeTaskSummary = {
      ...olderDetailTask,
      snapshotRevision: undefined,
      runtimeHandle: { threadId: 'thread-1' },
    }
    const unverifiedCurrentDetail = {
      taskId: address.taskId,
      selection: newerLifecycleTask.modelSelection ?? null,
      runtimeHandle: { threadId: 'thread-2' },
      threadId: 'thread-2',
      task: {
        ...newerLifecycleTask,
        snapshotRevision: undefined,
        runtimeHandle: { threadId: 'thread-2' },
      },
      revalidatedLifecycleTask: null,
    }
    expect(
      resolveConversationActiveModelState(unverifiedCurrentDetail, unverifiedStaleTask)
    ).toMatchObject({
      threadId: 'thread-2',
      needsRevalidation: true,
    })
    // Optimistic or cached projections never override confirmed detail.
    expect(
      resolveConversationActiveModelState(detailState, {
        ...newerLifecycleTask,
        optimistic: true,
      })
    ).toBe(detailState)

    // Same active thread skips scanning closed conversationSessions, and repeated cross-thread checks reuse the cached index.
    let sessionReads = 0
    const trackedSessions = [
      new Proxy(
        { threadId: 'thread-1', startedAt: 1, closedAt: 2 },
        {
          get(target, prop, receiver) {
            if (prop === 'threadId') sessionReads += 1
            return Reflect.get(target, prop, receiver)
          },
        }
      ),
    ]
    const sameThreadA = {
      threadId: 'thread-2',
      runtimeHandle: { threadId: 'thread-2', conversationSessions: trackedSessions },
    }
    const sameThreadB = {
      threadId: 'thread-2',
      runtimeHandle: { threadId: 'thread-2', conversationSessions: trackedSessions },
    }
    expect(compareRuntimeTaskSnapshotFreshness(sameThreadA, sameThreadB)).toBe(0)
    expect(sessionReads).toBe(0)

    const earlierThread = { threadId: 'thread-1', runtimeHandle: { threadId: 'thread-1' } }
    expect(compareRuntimeTaskSnapshotFreshness(sameThreadA, earlierThread)).toBe(1)
    expect(sessionReads).toBe(1)
    expect(compareRuntimeTaskSnapshotFreshness(sameThreadA, earlierThread)).toBe(1)
    expect(sessionReads).toBe(1)
  })
})
