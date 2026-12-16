import { expect, test, vi } from 'vitest'
import { performance as diagnosticsPerformance } from 'node:perf_hooks'
import { LOCAL_USER } from '@/api/local/localSession'
import { beginPluginRefreshDiagnostics } from '@/lib/plugin-refresh-diagnostics'
import { runtimeConversationKey } from './runtimeConversationCache'
import { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle'
import { createWorkbenchSessionState } from './workbenchSessionState'

test('restores and persists the active blank chat scope', () => {
  const onStandaloneChatKeyChange = vi.fn()
  const session = createWorkbenchSessionState(
    LOCAL_USER,
    new RuntimeTaskLifecycleStore('standalone-chat-scope-test'),
    false,
    { initialStandaloneChatKey: 4, onStandaloneChatKeyChange }
  )

  expect(session.getSnapshot().state.standaloneChatKey).toBe(4)
  session.dispatch({ type: 'blank_chat_committed', standaloneChatKey: 4 })

  expect(session.getSnapshot().state.standaloneChatKey).toBe(5)
  expect(onStandaloneChatKeyChange).toHaveBeenCalledOnce()
  expect(onStandaloneChatKeyChange).toHaveBeenCalledWith(5)
})

test('isolates point snapshot and supervisor updates from unrelated task lifecycle state', () => {
  const store = new RuntimeTaskLifecycleStore('workbench-point-update')
  const session = createWorkbenchSessionState(LOCAL_USER, store, true)
  const address = { deviceId: 'local-installation', taskId: 'selected-task' }
  const pointTask = {
    taskId: address.taskId,
    title: 'Selected task',
    runtime: 'acp',
    workspacePath: '/workspace',
  } as const
  const task = { ...pointTask, pinned: true }

  session.dispatch({
    type: 'runtime_work_refreshed',
    runtimeWork: {
      projects: [],
      chats: [
        {
          deviceId: address.deviceId,
          remoteHostId: 'registered-device',
          workspacePath: '/workspace',
          available: true,
          tasks: [task, { ...task, taskId: 'other-task' }],
        },
      ],
      totalTasks: 2,
    },
  })
  const other = store.getTask({ ...address, taskId: 'other-task' })

  const remoteAddress = { ...address, deviceId: 'registered-device' }
  const expectedLifecycle = store.getTask(remoteAddress)
  const updated = {
    ...pointTask,
    threadId: 'native-session',
    snapshotRevision: '2',
    running: true,
    interactionStatus: 'waitingForUserInput',
  } as const

  expect(session.applyRuntimeTaskSnapshot(remoteAddress, updated, expectedLifecycle)).toBe(true)
  const inventory = session.getSnapshot().state.runtimeWork
  const settled = { ...pointTask, snapshotRevision: updated.snapshotRevision, running: false }
  expect(session.applyRuntimeTaskSnapshot(remoteAddress, settled, expectedLifecycle)).toBe(false)
  const stale = { ...updated, title: 'Stale title', snapshotRevision: '1' }
  expect(session.applyRuntimeTaskSnapshot(remoteAddress, stale, store.getTask(remoteAddress))).toBe(
    false
  )
  expect(session.getSnapshot().state.runtimeWork).toBe(inventory)

  expect(store.getTask(address)?.task).toMatchObject({
    threadId: 'native-session',
    pinned: true,
    interactionStatus: 'waitingForUserInput',
  })
  expect(store.getTask({ ...address, taskId: 'other-task' })).toBe(other)

  const otherAddress = { ...address, taskId: 'other-task' }
  store.syncRuntimeTask(otherAddress, { ...task, taskId: 'other-task', title: 'Live title' })
  session.dispatch({
    type: 'runtime_task_supervisor_updated',
    address: remoteAddress,
    supervisor: null,
  })

  expect(session.getSnapshot().state.runtimeWork?.chats[0].tasks[0].supervisor).toBeNull()
  expect(store.getTask(otherAddress)?.task?.title).toBe('Live title')
  session.dispose()
})

test('keeps background context usage available without invalidating the rendered task', () => {
  const session = createWorkbenchSessionState(
    LOCAL_USER,
    new RuntimeTaskLifecycleStore('context-usage-test'),
    false
  )
  const foreground = { deviceId: 'usage-device', taskId: 'foreground-task' }
  const background = { deviceId: 'usage-device', taskId: 'background-task' }
  const tokens = {
    totalTokens: 3,
    inputTokens: 2,
    cachedInputTokens: 0,
    outputTokens: 1,
    reasoningOutputTokens: 0,
  }
  const foregroundUsage = { total: tokens, last: tokens, modelContextWindow: 10 }
  const backgroundUsage = { total: tokens, last: tokens, modelContextWindow: 20 }

  session.dispatch({ type: 'runtime_task_opened', address: foreground, project: null })
  const before = session.getRenderSnapshot()
  session.setContextUsageByRuntimeTask({ [runtimeConversationKey(background)]: backgroundUsage })

  expect(session.getRenderSnapshot()).toBe(before)
  expect(session.getSnapshot().contextUsageByRuntimeTask[runtimeConversationKey(background)]).toBe(
    backgroundUsage
  )

  session.setContextUsageByRuntimeTask(current => ({
    ...current,
    [runtimeConversationKey(foreground)]: foregroundUsage,
  }))
  expect(session.getRenderSnapshot().currentContextUsage).toBe(foregroundUsage)

  session.dispatch({ type: 'runtime_task_opened', address: background, project: null })
  expect(session.getRenderSnapshot().currentContextUsage).toBe(backgroundUsage)
})

test('settles an E2E refresh observation when its scheduled owner is disposed', () => {
  const activityKey = Symbol.for('wework:e2e:plugin-activity')
  Reflect.deleteProperty(globalThis, activityKey)
  vi.stubGlobal('performance', diagnosticsPerformance)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const namespace = 'wework:plugin-composer-refresh'
  try {
    vi.stubEnv('MODE', 'test')
    vi.stubEnv('VITE_WEWORK_E2E', 'false')
    expect(beginPluginRefreshDiagnostics('refresh')).toBeUndefined()
    expect(Reflect.has(globalThis, activityKey)).toBe(false)
    vi.stubEnv('VITE_WEWORK_E2E', 'true')
    const session = createWorkbenchSessionState(
      LOCAL_USER,
      new RuntimeTaskLifecycleStore('disposed-plugin-refresh'),
      false
    )
    const finish = beginPluginRefreshDiagnostics('refresh')!
    session.resources.localAppsRefreshObservationRef.current = finish
    session.resources.localAppsRefreshTimerRef.current = window.setTimeout(() => {
      throw new Error('A disposed refresh must not execute')
    }, 250)
    const started = performance.getEntriesByName(`${namespace}:started`)
    expect(started).toHaveLength(1)
    expect(performance.getEntriesByName(`${namespace}:completed`)).toHaveLength(0)
    expect(Reflect.get(globalThis, activityKey).total.pending).toBe(1)

    session.dispose()
    expect(performance.getEntriesByName(`${namespace}:completed`)).toHaveLength(1)
    finish()
    vi.advanceTimersByTime(250)

    expect(session.resources.localAppsRefreshTimerRef.current).toBeNull()
    expect(session.resources.localAppsRefreshObservationRef.current).toBeNull()
    const completed = performance.getEntriesByName(`${namespace}:completed`) as PerformanceMark[]
    expect(completed).toHaveLength(1)
    expect(completed[0].detail).toBe(started[0].startTime)
    expect(Reflect.get(globalThis, activityKey).total).toEqual({
      started: 1,
      completed: 1,
      failed: 0,
      pending: 0,
    })
  } finally {
    Reflect.deleteProperty(globalThis, activityKey)
    diagnosticsPerformance.clearMarks(`${namespace}:started`)
    diagnosticsPerformance.clearMarks(`${namespace}:completed`)
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  }
})

test('counts concurrent namespaces independently of colliding timestamps and terminal phase', () => {
  const activityKey = Symbol.for('wework:e2e:plugin-activity')
  Reflect.deleteProperty(globalThis, activityKey)
  const marks: { name: string; startTime: number; detail?: unknown }[] = []
  vi.stubGlobal('performance', {
    mark(name: string, options?: { detail?: unknown }) {
      const mark = { name, startTime: 5, detail: options?.detail }
      marks.push(mark)
      return mark
    },
  })
  vi.stubEnv('VITE_WEWORK_E2E', 'true')
  try {
    const completedCatalog = beginPluginRefreshDiagnostics('catalog')!
    const failedCatalog = beginPluginRefreshDiagnostics('catalog')!
    const cancelledRefresh = beginPluginRefreshDiagnostics('refresh')!
    const failedEnrichment = beginPluginRefreshDiagnostics('enrichment')!
    const state = Reflect.get(globalThis, activityKey)
    expect(state.total).toEqual({ started: 4, completed: 0, failed: 0, pending: 4 })

    completedCatalog()
    failedCatalog('failed')
    cancelledRefresh()
    cancelledRefresh('failed')
    failedEnrichment('failed')

    expect(state.total).toEqual({ started: 4, completed: 2, failed: 2, pending: 0 })
    expect(state.byKind.catalog).toEqual({ started: 2, completed: 1, failed: 1, pending: 0 })
    expect(state.byKind.refresh).toEqual({ started: 1, completed: 1, failed: 0, pending: 0 })
    expect(state.byKind.enrichment).toEqual({ started: 1, completed: 0, failed: 1, pending: 0 })
    expect(marks.filter(mark => mark.name.endsWith(':started'))).toHaveLength(4)
    expect(
      marks.filter(mark => !mark.name.endsWith(':started')).map(mark => [mark.name, mark.detail])
    ).toEqual([
      ['wework:plugin-local-catalog:completed', 5],
      ['wework:plugin-local-catalog:failed', 5],
      ['wework:plugin-composer-refresh:completed', 5],
      ['wework:plugin-composer-enrichment:failed', 5],
    ])
  } finally {
    Reflect.deleteProperty(globalThis, activityKey)
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  }
})
