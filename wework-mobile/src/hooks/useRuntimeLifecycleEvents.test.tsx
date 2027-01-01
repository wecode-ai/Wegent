import React from 'react'
import { createPendingSignals } from '@/domain/pendingSignals'
import { adaptRuntimeWorkListResponse } from '@/domain/runtimeWorkAdapter'
import { useTaskNotifications } from './useTaskNotifications'
import type { MobileRuntimeState } from './mobileRuntimeTypes'
import type { RuntimeTaskAddress } from '@/types/runtime'

import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runtimeTaskKey, RuntimeTaskLifecycleProjection } from '@/domain/runtimeTaskLifecycle'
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
  app: { currentState: 'background', addEventListener: vi.fn() },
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
  const work: Record<string, ReturnType<typeof adaptRuntimeWorkListResponse>> = {}
  const lifecycle = new RuntimeTaskLifecycleProjection(id => work[id])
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
  const revocations = new Set<(ids: ReadonlySet<string>) => void>()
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
    subscribeRevocations: (listener: (ids: ReadonlySet<string>) => void) => {
      revocations.add(listener)
      return () => revocations.delete(listener)
    },
  } as unknown as MobileRuntimeState
  let state!: ReturnType<typeof useTaskNotifications>
  function Harness({ account }: { account?: string }) {
    useRuntimeLifecycleEvents({
      stream,
      lifecycle,
      pendingSignals,
      hasQueued,
      currentAddressRef: { current: null },
      workByDeviceRef: { current: work },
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
    lifecycle,
    pendingSignals,
    work,
    revoke: (id: string) => revocations.forEach(listener => listener(new Set([id]))),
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
    native.app.addEventListener.mockReturnValue({ remove: vi.fn() })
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

  it('keeps project and stand-in questions out of task notifications and invalidates cancelled input', async () => {
    const { work, emit } = await mountNotifications()
    const task = {
      taskId: remote.taskId,
      running: true,
      runtimeHandle: { origin: { type: 'issue_dispatch' } },
    }
    work[remote.deviceId] = adaptRuntimeWorkListResponse(
      { workspaces: [{ workspacePath: '/work', tasks: [task] }] },
      remote.deviceId
    )
    await act(async () => {
      emit(remote, 'response.block.created', question)
      emit(phone, 'response.created', {
        task: { taskId: phone.taskId, runtimeHandle: { origin: { type: 'stand_in_identity' } } },
      })
      emit(phone, 'response.in_progress')
      emit(phone, 'response.block.created', question)
      emit(phone, 'response.completed')
      for (const name of ['response.incomplete', 'runtime.task.cancelled']) {
        emit(phone, 'response.created', {}, name)
        emit(phone, 'response.block.created', question, name)
        emit(phone, name, {}, name)
      }
    })
    expect(native.schedule).not.toHaveBeenCalled()
    await act(async () => {
      emit(phone, 'response.created', {}, 'normal')
      emit(phone, 'response.block.created', question, 'normal')
      emit(
        phone,
        'response.completed',
        {
          silent_exit: true,
          silent_exit_reason: 'waiting_for_user_input',
        },
        'normal'
      )
    })
    expect(native.schedule).toHaveBeenCalledOnce()
  })

  it('uses live goal changes before a result over stale list and goal snapshots', async () => {
    const { work, emit } = await mountNotifications()
    const task = { taskId: remote.taskId, running: true, goalStatus: 'active' }
    work[remote.deviceId] = adaptRuntimeWorkListResponse(
      { workspaces: [{ workspacePath: '/work', tasks: [task] }] },
      remote.deviceId
    )
    const goal = (status: string, updatedAt: number) =>
      emit(remote, 'runtime.goal.updated', { goal: { status, updatedAt } })
    await act(async () => {
      emit(remote, 'response.created')
      goal('complete', 2000)
      goal('active', 1000)
    })
    expect(native.schedule).not.toHaveBeenCalled()
    await act(async () => emit(remote, 'response.completed'))
    expect(native.schedule).toHaveBeenCalledOnce()
    await act(async () => {
      emit(remote, 'response.created')
      goal('active', 3000)
      emit(remote, 'response.completed')
      goal('complete', 2000)
    })
    expect(native.schedule).toHaveBeenCalledOnce()
    await act(async () => goal('complete', 4000))
    expect(native.schedule).toHaveBeenCalledTimes(2)
  })

  it('honors a goal from an already running list task without admitting a guidance turn', async () => {
    const { work, emit, lifecycle } = await mountNotifications()
    const { deviceId, taskId } = remote
    const list = (running?: boolean) => {
      const read = lifecycle.workVersion(deviceId)
      const task = { taskId, running, goalStatus: 'active' }
      const tasks = running === undefined ? [] : [task]
      const next = adaptRuntimeWorkListResponse(
        { workspaces: [{ workspacePath: '/work', tasks }] },
        deviceId,
        undefined,
        read.onListed
      )
      lifecycle.recordWork(next, read)
      work[deviceId] = next
      lifecycle.syncHiddenWork(next, read)
    }
    for (const name of ['runtime.goal.updated', 'runtime.goal.cleared']) {
      await act(async () => {
        list(true)
        emit(remote, name, { goal: { status: 'complete', updatedAt: 2000 } })
        emit(remote, 'runtime.goal.updated', { goal: { status: 'active', updatedAt: 1000 } }, 'old')
        list(true)
        expect(lifecycle.activeTurn(remote)).toBeUndefined()
        emit(remote, 'response.completed')
      })
    }
    expect(native.schedule).toHaveBeenCalledTimes(2)
    await act(async () => {
      list(true)
      emit(remote, 'runtime.goal.cleared', {}, 'settled')
      list(false)
      const sending = lifecycle.sendRequested(remote)
      emit(remote, 'response.completed', { task: { goalStatus: 'complete' } }, 'settled')
      expect(lifecycle.isRunning(runtimeTaskKey(remote))).toBe(true)
      lifecycle.finishSend(sending)
      emit(remote, 'response.incomplete', {}, 'interrupted')
      list(true)
      emit(remote, 'runtime.goal.cleared')
      list()
      list(true)
      emit(remote, 'response.completed')
      list(true)
      emit(remote, 'runtime.goal.cleared', {}, 'previous')
      emit(remote, 'response.completed', {}, 'next')
    })
    expect(native.schedule).toHaveBeenCalledTimes(2)
    await act(async () => {
      list(true)
      emit(remote, 'runtime.goal.cleared', {}, 'reused')
      list(false)
      list()
      list(true)
      emit(remote, 'runtime.goal.cleared', {}, 'reused')
      emit(remote, 'response.completed', {}, 'reused')
    })
    expect(native.schedule).toHaveBeenCalledTimes(3)
  })

  it('holds results for the matching review and goal, then releases only once', async () => {
    const { emit } = await mountNotifications()
    const snapshot = (revision: string, pending: boolean, turn = 'native') => ({
      task: {
        taskId: phone.taskId,
        threadId: 'thread',
        snapshotRevision: revision,
        supervisorCompletionPending: pending,
        goalStatus: 'active',
        executionState: { phase: 'idle', latestTurnId: turn },
      },
    })
    const complete = { thread_id: 'thread', turn_id: 'native', goal: { status: 'complete' } }
    await act(async () => {
      emit(phone, 'response.created')
      emit(phone, 'response.completed', snapshot('10', true))
      emit(phone, 'runtime.supervisor.updated', snapshot('9', false), 'supervisor-9')
      emit(phone, 'runtime.supervisor.updated', snapshot('12', false, 'prior'), 'supervisor-12')
      emit(phone, 'runtime.goal.updated', complete)
    })
    expect(native.schedule).not.toHaveBeenCalled()
    await act(async () => {
      emit(
        phone,
        'runtime.supervisor.updated',
        {
          task: { ...snapshot('11', false).task, goalStatus: 'complete' },
        },
        'supervisor-11'
      )
      emit(phone, 'runtime.goal.updated', complete)
    })
    expect(native.schedule).toHaveBeenCalledOnce()
    for (const name of ['runtime.goal.updated', 'runtime.goal.cleared']) {
      await act(async () => {
        emit(phone, 'response.created')
        emit(phone, 'response.completed', snapshot('14', false))
        emit(phone, name, { ...complete, thread_id: 'stale' })
        emit(phone, name, { ...complete, turn_id: 'prior' })
      })
      const count = native.schedule.mock.calls.length
      await act(async () => {
        emit(phone, name, name.endsWith('cleared') ? { thread_id: 'thread' } : complete)
        emit(phone, name, complete)
      })
      expect(native.schedule).toHaveBeenCalledTimes(count + 1)
    }
    expect(native.schedule).toHaveBeenCalledTimes(3)
  })

  it('drops a deferred result on a new turn, device revocation or account change', async () => {
    const { emit, revoke, switchTo } = await mountNotifications()
    const defer = () => {
      emit(remote, 'response.created')
      emit(remote, 'response.completed', { task: { taskId: remote.taskId, goalStatus: 'active' } })
    }
    await act(async () => {
      defer()
      emit(remote, 'response.created', {}, 'new')
      emit(remote, 'response.incomplete', {}, 'new')
      emit(remote, 'runtime.goal.cleared')
      defer()
      revoke(remote.deviceId)
      emit(remote, 'runtime.goal.cleared')
      defer()
    })
    await switchTo('second')
    await act(async () => emit(remote, 'runtime.goal.cleared'))
    expect(native.schedule).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'reconciles only live receipts on confirmed list settlement (hidden=%s)',
    async hidden => {
      const { work, emit, lifecycle } = await mountNotifications()
      const { deviceId, taskId } = remote
      const read = () => {
        const version = lifecycle.workVersion(deviceId)
        return (running: boolean, fields = {}) => {
          const next = adaptRuntimeWorkListResponse(
            { workspaces: [{ workspacePath: '/work', tasks: [{ taskId, running, ...fields }] }] },
            deviceId,
            undefined,
            version.onListed
          )
          lifecycle.recordWork(next, version)
          work[deviceId] = next
          if (hidden) lifecycle.syncHiddenWork(next, version)
          else lifecycle.syncWork(next, version)
        }
      }
      const reused = {
        block: {
          ...question.block,
          render_payload: { ...question.block.render_payload, interactionScope: undefined },
        },
      }
      for (const n of [1, 2, 3]) {
        await act(async () => {
          read()(true)
          emit(remote, 'response.block.created', reused)
          emit(remote, 'response.block.created', reused)
        })
        expect(native.schedule).toHaveBeenCalledTimes(n)
        read()(false)
      }
      const task = {
        taskId,
        threadId: 'thread',
        executionState: { phase: 'idle', latestTurnId: 'native' },
        snapshotRevision: '11',
        goalStatus: 'active',
        supervisorCompletionPending: true,
      }
      const final = {
        ...task,
        snapshotRevision: '13',
        goalStatus: 'complete',
        supervisorCompletionPending: false,
      }
      await act(async () => {
        const stale = read()
        emit(remote, 'response.created')
        emit(remote, 'response.completed', { task })
        stale(false, final)
        read()(false, { ...final, snapshotRevision: '9' })
        read()(false, { ...final, threadId: 'other' })
        read()(false, { ...final, snapshotRevision: '12', goalStatus: 'active' })
      })
      expect(native.schedule).toHaveBeenCalledTimes(3)
      await act(async () => {
        read()(false, final)
        read()(false, final)
        emit(remote, 'runtime.supervisor.updated', { task: final })
      })
      expect(native.schedule).toHaveBeenCalledTimes(4)
      expect(native.schedule.mock.lastCall![0].content.title).toBe('任务已完成')
    }
  )

  it('releases question receipts on recovered idle and ignores late answers', async () => {
    const { emit, lifecycle, pendingSignals } = await mountNotifications()
    const reused = {
      block: {
        ...question.block,
        render_payload: { ...question.block.render_payload, interactionScope: undefined },
      },
    }
    for (const turn of ['first', 'second', 'third']) {
      await act(async () => {
        emit(phone, 'response.created', {}, turn)
        emit(phone, 'response.block.created', reused, turn)
        emit(phone, 'response.block.created', reused, turn)
      })
      if (turn === 'first') lifecycle.observeStatus(phone)(false, true)
      else lifecycle.transcriptReceived(lifecycle.transcriptRequested(phone), false)
      pendingSignals.answered(phone, { requestId: 0, answers: {} })
    }
    expect(native.schedule).toHaveBeenCalledTimes(3)
  })

  it('retries a failed preference read or write with the original operation and value', async () => {
    const failure = new Error('storage unavailable')
    native.read.mockRejectedValueOnce(failure).mockResolvedValue(null)
    const { state } = await mountNotifications()
    const setting = () => state().settings.phone!
    expect(setting().error).toBe(failure)
    await act(async () => setting().retry())
    expect(setting().enabled).toBe(false)
    expect(native.write).not.toHaveBeenCalled()
    for (const enabled of [true, false]) {
      native.write.mockRejectedValueOnce(failure)
      await act(async () => setting().save(enabled))
      expect(setting()).toMatchObject({ enabled: !enabled, error: failure })
      await act(async () => setting().retry())
      expect(setting().enabled).toBe(enabled)
      expect(setting().error).toBeUndefined()
    }
  })

  it('keeps delivery failures separate from permission checks and dismisses without replay', async () => {
    const failure = new Error('delivery failed')
    native.schedule.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure)
    const { state, emit, switchTo } = await mountNotifications()
    await act(async () => {
      for (const address of [phone, remote]) {
        emit(address, 'response.created')
        emit(address, 'response.completed')
      }
    })
    expect(state().settings.error).toBeUndefined()
    await act(async () => state().settings.retry())
    expect(state().settings.remote?.deliveryFailure?.error).toBe(failure)
    await switchTo('second')
    expect(state().settings.remote?.deliveryFailure).toBeUndefined()
    expect(state().settings.phone?.deliveryFailure?.error).toBe(failure)
    await act(() => state().settings.phone!.deliveryFailure!.dismiss())
    expect(state().settings.phone?.deliveryFailure).toBeUndefined()
    expect(native.schedule).toHaveBeenCalledTimes(2)
  })

  it('requests Android permission only on opt-in, keeps denied settings off and isolates phone from logout', async () => {
    const listeners = new Set<(state: string) => void>()
    native.app.addEventListener.mockImplementation((_event, listener) => {
      listeners.add(listener)
      return { remove: () => listeners.delete(listener) }
    })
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
    await act(async () => state().settings.phone!.save(false))
    const reads = native.permission.mock.calls.length
    for (let n = 0; n < 8; n++) {
      await act(async () => listeners.forEach(listener => listener('active')))
    }
    expect(native.permission).toHaveBeenCalledTimes(reads)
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
