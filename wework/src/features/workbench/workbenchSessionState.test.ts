import { expect, test, vi } from 'vitest'
import { performance as diagnosticsPerformance } from 'node:perf_hooks'
import { LOCAL_USER } from '@/api/local/localSession'
import { beginPluginRefreshDiagnostics } from '@/lib/plugin-refresh-diagnostics'
import { runtimeConversationKey } from './runtimeConversationCache'
import { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle'
import { createWorkbenchSessionState } from './workbenchSessionState'
import { createWorkbenchOwnerObservations } from './workbenchOwnerObservations'
import { getChangeRequestMonitor } from './changeRequestMonitor'
import type { WorkbenchServices } from './workbenchServices'
import type { DeviceInfo } from '@/types/api'
import { qualifyLocalRuntimeSource } from '@/lib/local-runtime-sidebar-identity'
import { createConnectionObserverFixture } from '@/test/connection-observer'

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

test('inactive or bootstrapping workbench tabs do not wipe shared change-request snapshots', async () => {
  const fixture = createConnectionObserverFixture()
  const executeCommand = vi.fn(async (_device: string, request: { command_key: string }) =>
    request.command_key === 'git_push_remote_url'
      ? { success: true, stdout: { remoteUrl: 'https://github.com/org/repo' }, stderr: '' }
      : fixture(request as Parameters<typeof fixture>[0])
  )
  const services = { deviceApi: { executeCommand } } as unknown as WorkbenchServices
  const nativeDevice = qualifyLocalRuntimeSource(
    {
      device_id: 'native-device',
      device_type: 'local',
      runtime_instance_id: 'installation',
      runtime_features: { schemaVersion: 4, connectionEvents: { protocolVersion: 1 } },
    } as DeviceInfo,
    {
      deviceId: 'native-device',
      runtimeInstanceId: 'installation',
      provenance: 'local-ipc',
    }
  )

  const primaryState = createWorkbenchSessionState(
    LOCAL_USER,
    new RuntimeTaskLifecycleStore('primary-owner-observations'),
    false
  )
  primaryState.dispatch({
    type: 'bootstrapped',
    user: LOCAL_USER,
    projects: [],
    devices: [nativeDevice],
    standaloneDeviceId: nativeDevice.device_id,
  })
  const primaryObservations = createWorkbenchOwnerObservations(primaryState, 'tab-1')

  const secondaryState = createWorkbenchSessionState(
    LOCAL_USER,
    new RuntimeTaskLifecycleStore('secondary-owner-observations'),
    false
  )
  const secondaryObservations = createWorkbenchOwnerObservations(secondaryState, 'tab-2')

  const monitor = getChangeRequestMonitor(services.deviceApi)
  const target = {
    deviceId: 'local-device',
    taskId: 'runtime-1',
    workspacePath: '/repo',
    remoteUrl: 'https://github.com/org/repo',
    branch: 'fix/pr-status',
  }
  const stop = monitor.register(target)
  try {
    primaryObservations.observe(services, false, true)
    await monitor.refresh()
    expect(monitor.getSnapshot(target)?.changeRequest?.number).toBe(1)

    // Secondary tab mounting while bootstrapping or inactive must not clobber the shared monitor.
    secondaryObservations.observe(services, false, false)
    expect(monitor.getSnapshot(target)?.changeRequest?.number).toBe(1)
    secondaryObservations.observe(services, false, true)
    expect(monitor.getSnapshot(target)?.changeRequest?.number).toBe(1)

    // Bootstrapping tab receiving devices before runtimeWork preserves shared observations.
    secondaryState.dispatch({
      type: 'devices_refreshed',
      user: LOCAL_USER,
      devices: [nativeDevice],
      standaloneDeviceId: nativeDevice.device_id,
    })
    secondaryObservations.observe(services, false, true)
    expect(monitor.getSnapshot(target)?.changeRequest?.number).toBe(1)
  } finally {
    stop()
    primaryObservations.suspend()
    secondaryObservations.suspend()
  }
})
