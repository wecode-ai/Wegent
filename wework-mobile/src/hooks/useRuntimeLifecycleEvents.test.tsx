import React from 'react'
import { createPendingSignals } from '@/domain/pendingSignals'
import { useTaskNotifications } from './useTaskNotifications'
import type { MobileRuntimeState } from './mobileRuntimeTypes'
import type { RuntimeTaskAddress } from '@/types/runtime'

import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RuntimeTaskLifecycleProjection } from '@/domain/runtimeTaskLifecycle'
import {
  clearMobileTaskOutcomes,
  recordMobileTaskOutcome,
  takeMobileTaskOutcome,
} from '@/telemetry/taskOutcome'
import { useRuntimeLifecycleEvents } from './useRuntimeLifecycleEvents'
import type { RuntimeStream } from '@/services/runtimeStream'
const errorAlert = vi.hoisted(() => vi.fn())
vi.mock('@/services/errorAlerts', () => ({ showErrorAlert: errorAlert }))
vi.mock('expo-crypto', () => ({ randomUUID: () => 'test-id' }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let renderer: ReactTestRenderer | undefined
afterEach(async () => {
  await act(() => renderer?.unmount())
  vi.clearAllMocks()
  clearMobileTaskOutcomes()
})
it('reports asynchronous archived deletion failure even without an active conversation', async () => {
  let listener!: Parameters<RuntimeStream['subscribeLifecycle']>[0]
  const reloadTranscript = vi.fn()
  const commitDeviceWork = vi.fn()
  const stream = {
    subscribeLifecycle: vi.fn(callback => {
      listener = callback
      return () => {}
    }),
  } as unknown as RuntimeStream
  function Harness() {
    useRuntimeLifecycleEvents({
      stream,
      lifecycle: new RuntimeTaskLifecycleProjection(),
      currentAddressRef: { current: null },
      workByDeviceRef: { current: {} },
      setCurrentAddress: vi.fn(),
      commitDeviceWork,
      publishTaskLifecycle: vi.fn(),
      reloadTranscript,
    })
    return null
  }
  await act(() => {
    renderer = create(<Harness />)
  })
  listener(
    { deviceId: 'app-record-11', taskId: 'archived-task' },
    {
      name: 'runtime.work.changed',
      payload: {
        data: {
          archiveCleanup: { workspacePath: '/managed/task', errors: ['Snapshot unavailable'] },
        },
      },
    }
  )
  expect(errorAlert).toHaveBeenCalledExactlyOnceWith(new Error('Snapshot unavailable'), {
    title: '已归档会话的文件清理失败',
  })
  expect(reloadTranscript).not.toHaveBeenCalled()
  expect(commitDeviceWork).not.toHaveBeenCalled()
  errorAlert.mockClear()
  listener(
    { deviceId: 'app-record-11', taskId: 'archived-task' },
    {
      name: 'runtime.work.changed',
      payload: { data: { archiveCleanup: { workspacePath: '/managed/task', errors: [] } } },
    }
  )
  expect(errorAlert).not.toHaveBeenCalled()
})

it('stops a background task and clears its old outcome before the next run', async () => {
  let listener!: Parameters<RuntimeStream['subscribeLifecycle']>[0]
  const lifecycle = new RuntimeTaskLifecycleProjection()
  const onCommandExit = vi.fn()
  const publishTaskLifecycle = vi.fn()
  const stream = {
    subscribeLifecycle: vi.fn(callback => {
      listener = callback
      return () => {}
    }),
  } as unknown as RuntimeStream
  function Harness() {
    useRuntimeLifecycleEvents({
      stream,
      lifecycle,
      currentAddressRef: { current: null },
      workByDeviceRef: { current: {} },
      setCurrentAddress: vi.fn(),
      commitDeviceWork: vi.fn(),
      publishTaskLifecycle,
      onCommandExit,
      reloadTranscript: vi.fn(),
    })
    return null
  }
  await act(() => {
    renderer = create(<Harness />)
  })
  const address = {
    deviceId: 'app-record-11',
    taskId: 'background-task',
    runtime: 'codex' as const,
  }
  recordMobileTaskOutcome(address, 'runtime.task.cancelled')

  listener(address, { name: 'runtime.task.status', payload: {} })
  expect(lifecycle.snapshot().get(JSON.stringify([address.deviceId, address.taskId]))).toBe(true)
  expect(takeMobileTaskOutcome(address)).toBeNull()

  listener(address, { name: 'runtime.task.failed', payload: {} })
  expect(lifecycle.snapshot().get(JSON.stringify([address.deviceId, address.taskId]))).toBe(false)
  expect(takeMobileTaskOutcome(address)).toBe('failure')
  for (const render_payload of [{ stdin: 'hello' }, { exitCode: 0 }]) {
    listener(address, {
      name: 'response.block.updated',
      payload: { data: { updates: { render_payload } } },
    })
  }
  expect(onCommandExit).toHaveBeenCalledExactlyOnceWith(address)
  expect(publishTaskLifecycle).toHaveBeenCalledTimes(2)
})

it('keeps an outcome that arrives while a send is already projected as running', async () => {
  let listener!: Parameters<RuntimeStream['subscribeLifecycle']>[0]
  const lifecycle = new RuntimeTaskLifecycleProjection()
  const stream = {
    subscribeLifecycle: vi.fn(callback => {
      listener = callback
      return () => {}
    }),
  } as unknown as RuntimeStream
  function Harness() {
    useRuntimeLifecycleEvents({
      stream,
      lifecycle,
      currentAddressRef: { current: null },
      workByDeviceRef: { current: {} },
      setCurrentAddress: vi.fn(),
      commitDeviceWork: vi.fn(),
      publishTaskLifecycle: vi.fn(),
      reloadTranscript: vi.fn(),
    })
    return null
  }
  await act(() => {
    renderer = create(<Harness />)
  })
  const address = { deviceId: 'app-record-11', taskId: 'fast-task', runtime: 'codex' as const }
  lifecycle.sendRequested(address)
  recordMobileTaskOutcome(address, 'runtime.task.failed')

  listener(address, { name: 'runtime.task.status', payload: {} })

  expect(takeMobileTaskOutcome(address)).toBe('failure')
})

const native = vi.hoisted(() => ({
  app: { currentState: 'background', addEventListener: () => ({ remove: vi.fn() }) },
  platform: { OS: 'ios', Version: 34 },
  permission: vi.fn(),
  request: vi.fn(),
  channel: vi.fn(),
  schedule: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  last: vi.fn(),
  clear: vi.fn(),
  listen: vi.fn(),
  settings: vi.fn(),
}))

vi.mock('react-native', () => ({
  AppState: native.app,
  Platform: native.platform,
  Linking: { openSettings: native.settings },
}))
vi.mock('expo-secure-store', () => ({
  getItemAsync: native.read,
  setItemAsync: native.write,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
}))
vi.mock('expo-notifications', () => ({
  AndroidImportance: { HIGH: 4, NONE: 0 },
  IosAuthorizationStatus: { PROVISIONAL: 3 },
  DEFAULT_ACTION_IDENTIFIER: 'open',
  getPermissionsAsync: native.permission,
  requestPermissionsAsync: native.request,
  setNotificationChannelAsync: native.channel,
  scheduleNotificationAsync: native.schedule,
  getLastNotificationResponse: native.last,
  clearLastNotificationResponse: native.clear,
  addNotificationResponseReceivedListener: native.listen,
}))

const phone = { taskId: 'shared', deviceId: 'mobile-local:phone' }
const remote = { taskId: 'shared', deviceId: 'remote' }
const question = {
  block: {
    id: 'input',
    type: 'tool',
    tool_name: 'request_user_input',
    status: 'pending',
    render_payload: {
      kind: 'request_user_input',
      interactionScope: 'turn',
      requestId: 0,
      questions: [{ id: 'color', question: 'Private content' }],
    },
  },
}
const result = { taskId: remote.taskId, runtime: 'codex', title: 'task', workspacePath: '/work' }
const response = (data: object, identifier: string) => ({
  actionIdentifier: 'open',
  notification: { request: { identifier, content: { data } } },
})

async function mountNotifications() {
  let receive!: Parameters<RuntimeStream['subscribeLifecycle']>[0]
  const stream = {
    subscribeLifecycle: (callback: typeof receive) => {
      receive = callback
      return () => {}
    },
  } as unknown as RuntimeStream
  const lifecycle = new RuntimeTaskLifecycleProjection()
  const pendingSignals = createPendingSignals(lifecycle)
  const api = {
    collaborationTask: vi.fn().mockResolvedValue(result),
    collaborationTransport: () => ({
      get: vi.fn().mockResolvedValue({ tasks: { system: true } }),
      put: vi
        .fn()
        .mockImplementation((_path, input) =>
          Promise.resolve({ tasks: { system: input.enabled } })
        ),
    }),
  }
  const hasQueued = vi.fn(() => false)
  const open = vi.fn()
  const runtime = {
    devices: [phone, remote].map(({ deviceId }) => ({
      device_id: deviceId,
      status: 'online',
      name: deviceId,
    })),
    api,
    pendingSignals,
    loading: false,
    cloudConnected: true,
    subscribeRevocations: () => () => {},
  } as unknown as MobileRuntimeState
  let state!: ReturnType<typeof useTaskNotifications>
  function Harness({ account }: { account?: string }) {
    useRuntimeLifecycleEvents({
      stream,
      lifecycle,
      pendingSignals,
      hasQueued,
      currentAddressRef: { current: null },
      workByDeviceRef: { current: {} },
      setCurrentAddress: vi.fn(),
      commitDeviceWork: vi.fn(),
      publishTaskLifecycle: vi.fn(),
      reloadTranscript: vi.fn(),
    })
    state = useTaskNotifications({
      runtime,
      open,
      phoneIdentity: 'phone',
      backendIdentity: account,
      restoring: false,
    })
    return null
  }
  await act(async () => {
    renderer = create(<Harness account="first" />)
  })
  return {
    api,
    pendingSignals,
    hasQueued,
    open,
    state: () => state,
    switchTo: (account?: string) =>
      act(async () => {
        renderer!.update(<Harness account={account} />)
      }),
    emit(address: RuntimeTaskAddress, name: string, data = {}, subtaskId = 'turn') {
      receive(address, { name, payload: { ...address, subtaskId, data } })
    },
  }
}

describe('task notifications through live runtime events', () => {
  beforeEach(() => {
    native.platform.OS = 'ios'
    native.app.currentState = 'background'
    native.permission.mockResolvedValue({ granted: true })
    native.read.mockResolvedValue('true')
    native.listen.mockReturnValue({ remove: vi.fn() })
  })
  it('delivers only new background results and pending questions, scoped by device and turn', async () => {
    const { emit, hasQueued, pendingSignals } = await mountNotifications()
    expect(native.request).not.toHaveBeenCalled()
    await act(async () => {
      emit(phone, 'response.completed')
      emit(phone, 'response.created')
      emit(phone, 'response.completed', {}, 'stale')
      emit(phone, 'response.block.created', question, 'stale')
      emit(phone, 'response.block.created', question)
      emit(phone, 'response.block.created', question)
      emit(phone, 'response.completed', {
        silent_exit: true,
        silent_exit_reason: 'waiting_for_user_input',
      })
      emit(remote, 'response.created')
      emit(remote, 'response.completed', { value: 'Private answer' })
      emit(remote, 'response.completed')
    })
    expect(native.schedule).toHaveBeenCalledTimes(2)
    const notices = native.schedule.mock.calls.map(([request]) => request.content)
    expect(notices[0]).toMatchObject({ title: '任务需要你回复', data: phone })
    expect(notices[1]).toMatchObject({ title: '任务已完成', data: remote })
    expect(JSON.stringify(notices)).not.toContain('Private')
    await act(async () => {
      for (const task of [
        { interactionStatus: 'waitingForUserInput' },
        { goalStatus: 'active' },
        { supervisorCompletionPending: true },
        { status: 'queued' },
        { runtimeHandle: { origin: { type: 'stand_in_identity' } } },
      ]) {
        emit(remote, 'response.created')
        emit(remote, 'response.completed', { task: { ...task, taskId: remote.taskId } })
      }
      emit(remote, 'response.created')
      pendingSignals.answered(remote, { requestId: 0, interactionScope: 'turn', answers: {} })
      emit(remote, 'response.block.created', question)
      emit(remote, 'response.incomplete')
      hasQueued.mockReturnValueOnce(true)
      emit(remote, 'response.created')
      emit(remote, 'response.completed')
      native.app.currentState = 'active'
      emit(phone, 'response.created')
      emit(phone, 'response.failed')
    })
    expect(native.schedule).toHaveBeenCalledTimes(2)
    native.app.currentState = 'background'
    await act(async () => {
      emit(phone, 'response.created', {}, 'next')
      emit(phone, 'response.failed', {}, 'next')
    })
    expect(native.schedule).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ title: '任务执行失败' }),
        trigger: null,
      })
    )
  })

  it('requests Android permission only on opt-in, keeps denied settings off and isolates phone from logout', async () => {
    native.platform.OS = 'android'
    native.channel.mockResolvedValue({ importance: 4 })
    native.permission.mockResolvedValue({ granted: false, canAskAgain: true })
    native.request
      .mockResolvedValueOnce({ granted: false, canAskAgain: false })
      .mockResolvedValue({ granted: true })
    native.read.mockResolvedValue(null)
    const { state, switchTo, emit } = await mountNotifications()
    expect(native.request).not.toHaveBeenCalled()
    await act(async () => state().settings.phone!.save(true))
    expect(state().settings.permission).toBe('blocked')
    expect(state().settings.phone?.enabled).toBe(false)
    expect(native.write).not.toHaveBeenCalled()
    for (const enabled of [true, false, true, false, true]) {
      await act(async () => state().settings.phone!.save(enabled))
      expect(state().settings.phone?.enabled).toBe(enabled)
    }
    await switchTo()
    expect(state().settings.remote).toBeUndefined()
    await act(async () => {
      for (const address of [phone, remote]) {
        emit(address, 'response.created')
        emit(address, 'response.completed')
      }
    })
    expect(native.schedule).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        trigger: { channelId: 'task-updates' },
        content: expect.objectContaining({ data: expect.objectContaining(phone) }),
      })
    )
  })

  it('consumes a cold tap once and cancels a pending task lookup when the account changes', async () => {
    native.platform.OS = 'ios'
    native.permission.mockResolvedValue({ granted: true })
    const { notificationScope } = await import('@/services/taskNotifications')
    const target = { ...remote, scope: notificationScope('backend', 'first'), type: 'task' }
    native.last.mockReturnValueOnce(response(target, 'cold'))
    const { api, open, state, switchTo } = await mountNotifications()
    expect(api.collaborationTask).not.toHaveBeenCalled()
    const respond = native.listen.mock.calls[0]![0]
    await act(async () => {
      state().onReady()
      respond(response(target, 'cold'))
    })
    expect(open).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        address: expect.objectContaining({ ...remote, workspacePath: result.workspacePath }),
      })
    )
    const pending = Promise.withResolvers<typeof result>()
    api.collaborationTask.mockReturnValueOnce(pending.promise)
    await act(async () => respond(response(target, 'warm')))
    await switchTo('second')
    await act(async () => pending.resolve(result))
    await act(async () => respond(response(target, 'old')))
    expect(api.collaborationTask).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenCalledOnce()
  })
})
