import { describe, expect, test } from 'vitest'
import type { RuntimeTaskSummary, RuntimeWorkListResponse } from '@/types/api'
import { compareRuntimeTaskSnapshotFreshness, pickFresherRuntimeTaskSummary } from './projection'
import { createWorkbenchModelSource } from '../workbenchModelSource'
import { restoreSessionPermissions } from '../runtimeModelSelection'
import { RuntimeTaskLifecycleStore } from './RuntimeTaskLifecycleStore'
import { initialWorkbenchState, workbenchReducer } from '../workbenchReducer'
import { findRuntimeTaskForPinRequest } from '../workbenchRuntimeHelpers'
import { mergeRuntimeWorkLists } from '../runtimeWorkMerge'
import { reconcileCurrentRuntimeTaskAddress } from '../workbenchInventoryState'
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
  test('a failed handoff stays unbound through late lists and binds only to the retried turn', () => {
    const bound = {
      ...address,
      title: 'Native task',
      runtime: 'codex',
      threadId: 'original',
      snapshotRevision: '100',
      pinned: true,
      pinnedOrder: 2,
      sidebarOrder: 8,
    }
    let state = workbenchReducer(initialWorkbenchState, {
      type: 'runtime_work_refreshed',
      runtimeWork: work(bound),
    })
    const refresh = (task: RuntimeTaskSummary) => {
      state = workbenchReducer(state, { type: 'runtime_work_refreshed', runtimeWork: work(task) })
      return state.runtimeWork!.chats[0].tasks[0]
    }
    const pinTarget = (threadId: string) =>
      findRuntimeTaskForPinRequest(state.runtimeWork, {
        deviceId: address.deviceId,
        threadId,
        pinned: true,
      })
    expect(pinTarget(bound.threadId)?.taskId).toBe(bound.taskId)
    for (const handoffCount of [1, 2]) {
      const segment = { handoffCount, activeSegmentId: 'segment-' + handoffCount }
      const revision = 100 + handoffCount * 10
      const candidate = {
        ...bound,
        ...segment,
        snapshotRevision: String(revision),
        threadId: 'outgoing-' + handoffCount,
      }
      const detached = {
        ...address,
        ...segment,
        title: bound.title,
        runtime: bound.runtime,
        runtimeHandle: { threadId: null },
        snapshotRevision: String(revision + 1),
        pinned: false,
      }
      if (handoffCount === 1) {
        state = workbenchReducer(state, {
          type: 'runtime_task_snapshot_updated',
          address,
          task: detached,
        })
        expect(state.runtimeWork!.chats[0].tasks[0].threadId).toBeNull()
      } else {
        expect(refresh(candidate)).toMatchObject(candidate)
        // The list response omits the top-level id and explicitly clears the handle.
        expect(refresh(detached).threadId).toBeUndefined()
      }
      for (const task of [state.runtimeWork!.chats[0].tasks[0], refresh(candidate)]) {
        expect(task.threadId ?? task.runtimeHandle?.threadId).toBeNull()
        expect(task.snapshotRevision).toBe(detached.snapshotRevision)
        expect(task.runtimeHandle?.threadId).toBeNull()
        expect(task.pinned).toBe(false)
        expect(task.pinnedOrder).toBeUndefined()
        expect(task.sidebarOrder).toBeUndefined()
      }
      expect(pinTarget(address.taskId)).toBeNull()
      expect(pinTarget(candidate.threadId)).toBeNull()
      const retry = {
        ...candidate,
        threadId: 'retry-' + handoffCount,
        snapshotRevision: String(revision + 2),
      }
      expect(refresh(retry)).toMatchObject(retry)
      expect(refresh(detached)).toMatchObject(retry)
      expect(pinTarget(retry.threadId)?.taskId).toBe(bound.taskId)
      expect(pinTarget(address.taskId)).toBeNull()
    }
  })

  test('a newer permission supersedes an automatic selection while a user edit remains explicit', () => {
    const listed = {
      ...previous,
      snapshotRevision: '9',
      runtimeHandle: { runtimePermissionProfile: ':danger-full-access' },
    }
    const live = {
      ...previous,
      snapshotRevision: '10',
      runtimeHandle: { runtimePermissionProfile: ':read-only' },
    }
    const source = createWorkbenchModelSource(
      {
        listModels: async () => {
          throw new Error('Unexpected catalog request')
        },
      },
      'test'
    )
    const old = { permissionMode: 'full-access' }
    source.seed('task', null, old, 'old')
    for (const [a, b] of [
      [listed, live],
      [live, listed],
    ]) {
      const latest = pickFresherRuntimeTaskSummary(a, b)
      const effective = restoreSessionPermissions(
        old,
        latest?.runtimeHandle?.runtimePermissionProfile,
        undefined
      )
      expect(
        source.getSelectedModelOptionsForScope('task', effective.permissionMode).permissionMode
      ).toBe('read-only')
    }
    source.option('task', { ...old, reasoning: 'high' }, 'reasoning')
    expect(source.getSelectedModelOptionsForScope('task', 'read-only').permissionMode).toBe(
      'read-only'
    )
    source.option('task', { permissionMode: 'workspace-write' }, 'permissionMode')
    expect(source.getSelectedModelOptionsForScope('task', 'read-only').permissionMode).toBe(
      'workspace-write'
    )
    const model = { name: 'example', type: 'runtime' as const }
    source.seed('task', model, old, 'accepted')
    expect(source.getSelectedModelOptionsForScope('task', 'read-only').permissionMode).toBe(
      'read-only'
    )
    source.select('task', model, { ...old, permissionMode: 'workspace-write' }, true)
    expect(source.getSelectedModelOptionsForScope('task', 'read-only').permissionMode).toBe(
      'read-only'
    )
  })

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
  test('a newer list can rebind a thread without advancing its execution revision', () => {
    const first = {
      ...previous,
      activeSegmentId: 'same',
      threadId: 'native-thread',
      pinned: true,
      pinnedOrder: 2,
      sidebarOrder: 3,
    }
    const second = {
      ...first,
      threadId: 'next-thread',
      runtimeHandle: { ...first.runtimeHandle, threadId: 'next-thread' },
      snapshotRevision: '101',
      pinned: false,
      pinnedOrder: undefined,
      sidebarOrder: 5,
    }
    const checkBinding = (task: RuntimeTaskSummary | undefined) => {
      expect(task).toMatchObject({
        threadId: 'next-thread',
        runtimeHandle: { threadId: 'next-thread' },
        pinned: false,
        sidebarOrder: 5,
        executionState: first.executionState,
      })
      expect(task?.pinnedOrder).toBeUndefined()
    }
    let state = workbenchReducer(initialWorkbenchState, {
      type: 'runtime_work_refreshed',
      runtimeWork: work(first),
    })
    for (const task of [second, first, { ...second, snapshotRevision: '102' }]) {
      state = workbenchReducer(state, { type: 'runtime_work_refreshed', runtimeWork: work(task) })
      checkBinding(state.runtimeWork?.chats[0].tasks[0])
    }
    for (const [a, b] of [
      [first, second],
      [second, first],
    ]) {
      checkBinding(mergeRuntimeWorkLists(work(a), work(b)).chats[0].tasks[0])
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
  test('preserves ACP provider and session handle fields across partial runtime.tasks.get snapshots and clears them on handoff', () => {
    const store = new RuntimeTaskLifecycleStore('acp-partial-metadata')
    const acpInitial: RuntimeTaskSummary = {
      ...previous,
      runtime: 'acp',
      snapshotRevision: '100',
      runtimeHandle: {
        runtime: 'acp',
        providerInstanceId: 'antigravity-local',
        providerRevision: 'rev-1',
        runtimePermissionProfile: { mode: 'full-access' },
        executorSession: { sessionId: 'acp-sess-1' },
      },
    }
    store.syncRuntimeTask(address, acpInitial)
    // Partial `runtime.tasks.get` snapshot omits `runtimePermissionProfile`/`executorSession`/provider fields.
    store.syncRuntimeTask(address, {
      ...acpInitial,
      snapshotRevision: '101',
      runtimeHandle: { runtime: 'acp' },
    })
    expect(store.getTask(address)?.task.runtimeHandle).toMatchObject({
      runtime: 'acp',
      providerInstanceId: 'antigravity-local',
      providerRevision: 'rev-1',
      runtimePermissionProfile: { mode: 'full-access' },
      executorSession: { sessionId: 'acp-sess-1' },
    })
    // A real handoff transition to `claude_code` clears stale ACP provider/session fields.
    store.syncRuntimeTask(address, {
      ...acpInitial,
      runtime: 'claude_code',
      activeSegmentId: 'seg-1',
      handoffCount: 1,
      snapshotRevision: '102',
      runtimeHandle: { runtime: 'claude_code' },
    })
    const handedOffHandle = store.getTask(address)?.task.runtimeHandle as Record<string, unknown>
    expect(handedOffHandle.runtime).toBe('claude_code')
    expect(handedOffHandle.providerInstanceId).toBeUndefined()
    expect(handedOffHandle.providerRevision).toBeUndefined()
    expect(handedOffHandle.runtimePermissionProfile).toBeUndefined()
    expect(handedOffHandle.executorSession).toBeUndefined()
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
  test('a late list cannot restore the retired thread or provider when returning to implicit Codex', () => {
    const original = {
      ...address,
      title: 'Conversation',
      runtime: 'codex',
      threadId: 'original',
      activeSegmentId: 'initial',
      snapshotRevision: '100',
    }
    let state = workbenchReducer(
      { ...initialWorkbenchState, currentRuntimeTask: { ...address, threadId: original.threadId } },
      { type: 'runtime_work_refreshed', runtimeWork: work(original) }
    )
    const refresh = (task: RuntimeTaskSummary) => {
      state = workbenchReducer(state, { type: 'runtime_work_refreshed', runtimeWork: work(task) })
      return state.currentRuntimeTask
    }
    let retired = original
    for (const count of [1, 3]) {
      const acp = {
        ...address,
        title: original.title,
        runtime: 'acp',
        handoffCount: count,
        activeSegmentId: 'agent-' + count,
        snapshotRevision: String(100 + count),
        runtimeHandle: { runtime: 'acp', providerInstanceId: 'tool', executionRequest: {} },
      }
      expect(refresh(acp)?.runtime).toBe('acp')
      expect(refresh(retired)?.threadId).toBeUndefined()
      const returned = {
        ...original,
        handoffCount: count + 1,
        activeSegmentId: 'code-' + count,
        threadId: 'thread-' + count,
        snapshotRevision: String(101 + count),
        runtimeHandle: { runtime: 'codex' },
      }
      const active = refresh(returned)
      expect(active?.runtime).toBeUndefined()
      expect(active?.threadId).toBe(returned.threadId)
      expect(active?.runtimeHandle?.providerInstanceId).toBeUndefined()
      expect(active?.runtimeHandle?.executionRequest).toBeUndefined()
      expect(refresh(retired)).toBe(active)
      retired = returned
    }
  })
  test('merges portable handoff runtime, segment metadata, and reconciles active runtime address', () => {
    const store = new RuntimeTaskLifecycleStore('handoff-metadata')
    store.syncRuntimeTask(address, previous)
    const afterHandoff: RuntimeTaskSummary = {
      ...previous,
      runtime: 'claude_code',
      threadId: null,
      executionState: undefined,
      snapshotRevision: '101',
      activeSegmentId: 'seg-2',
      activeSegmentSeq: 1,
      handoffCount: 1,
      supervisorConfigRevision: 2,
      runtimeHandle: {
        ...previous.runtimeHandle,
        runtime: 'claude_code',
      },
    }
    store.syncRuntimeTask(address, afterHandoff)
    store.syncRuntimeTask(address, previous)
    expect(store.getTask(address)?.task?.executionState).toBeUndefined()
    const synced = store.getTask(address)?.task
    expect(synced).toMatchObject({
      runtime: 'claude_code',
      threadId: null,
      snapshotRevision: '101',
      activeSegmentId: 'seg-2',
      activeSegmentSeq: 1,
      handoffCount: 1,
      supervisorConfigRevision: 2,
      runtimeHandle: {
        runtime: 'claude_code',
      },
    })
    expect(synced?.runtimeHandle?.executorSession).toBeUndefined()
    const reconciled = reconcileCurrentRuntimeTaskAddress(
      {
        ...address,
        runtime: 'codex',
        threadId: 'thread-0',
        runtimeHandle: {
          providerInstanceId: 'old-acp',
          providerRevision: 'old-rev',
          executorSession: { sessionId: 'old-sess' },
        },
      },
      [],
      work(afterHandoff)
    )
    expect(reconciled?.runtime).toBe('claude_code')
    expect(reconciled?.threadId).toBeUndefined()
    expect(reconciled?.runtimeHandle?.providerInstanceId).toBeUndefined()
    expect(reconciled?.runtimeHandle?.providerRevision).toBeUndefined()
    expect(reconciled?.runtimeHandle?.executorSession).toBeUndefined()
  })
})
