import {
  mountNotifications as renderNotifications,
  renderLifecycle,
  native,
  resetNotifications,
  mockAppState,
  questionCases,
  phone,
  pendingReview,
  remote,
  question,
  reused,
  result,
  response,
  waitingForInput,
} from './taskNotificationTestFixtures'
import { adaptRuntimeWorkListResponse } from '@/domain/runtimeWorkAdapter'

import { act, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runtimeTaskKey } from '@/domain/runtimeTaskLifecycle'
import {
  clearMobileTaskOutcomes,
  recordMobileTaskOutcome,
  takeMobileTaskOutcome,
} from '@/telemetry/taskOutcome'
import { RuntimeApi } from '@/services/runtimeApi'
const errorAlert = vi.hoisted(() => vi.fn())
vi.mock('@/services/errorAlerts', () => ({ showErrorAlert: errorAlert }))
vi.mock('expo-crypto', () => ({ randomUUID: () => 'test-id' }))
vi.mock('expo-file-system', () => ({ File: class {} }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let renderer: ReactTestRenderer | undefined
afterEach(async () => {
  await act(() => renderer?.unmount())
  vi.clearAllMocks()
  clearMobileTaskOutcomes()
})

async function mountLifecycle(onCommandExit?: () => void) {
  const mounted = await renderLifecycle(onCommandExit)
  renderer = mounted.renderer
  return mounted
}

it('reports asynchronous archived deletion failure even without an active conversation', async () => {
  const { listener, reloadTranscript, commitDeviceWork } = await mountLifecycle()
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
  const onCommandExit = vi.fn()
  const { listener, lifecycle, publishTaskLifecycle } = await mountLifecycle(onCommandExit)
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
  const { listener, lifecycle } = await mountLifecycle()
  const address = { deviceId: 'app-record-11', taskId: 'fast-task', runtime: 'codex' as const }
  lifecycle.sendRequested(address)
  recordMobileTaskOutcome(address, 'runtime.task.failed')

  listener(address, { name: 'runtime.task.status', payload: {} })

  expect(takeMobileTaskOutcome(address)).toBe('failure')
})

async function mountNotifications(enabled = true) {
  const mounted = await renderNotifications(enabled)
  renderer = mounted.renderer
  return mounted
}

describe('task notifications through live runtime events', () => {
  beforeEach(resetNotifications)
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
      emit(phone, 'response.completed', waitingForInput)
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

  it('rechecks each question after a delayed account preference read', async () => {
    const { emit, ask, update, holdPreference } = await mountNotifications()
    const allow = holdPreference()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(1000)
      await act(async () => {
        emit(remote, 'response.created')
        update(0, 'answered')
        ask(0)
        ask(1)
        ask(2)
        ask(3)
        ask(4, 2000)
        ask(5, 2001)
      })
      expect(native.schedule).not.toHaveBeenCalled()
      await act(async () => {
        update(1, 'answered')
        update(2, 'cancelled')
        update(3, 'expired')
        update(5, 'answered', 'other')
        vi.setSystemTime(2000)
        allow()
      })
      expect(native.schedule).toHaveBeenCalledOnce()
      expect(native.schedule.mock.lastCall![0].content.title).toBe('任务需要你回复')
      await act(async () => {
        ask(1)
        ask(5, 2001)
      })
      expect(native.schedule).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(questionCases)(
    'rechecks the current question during a preference read (%s)',
    async (action, expected, exit = waitingForInput) => {
      const running = action.startsWith('running')
      const { emit, ask, update, pendingSignals, readList, holdPreference, hasQueued, get } =
        await mountNotifications()
      if (action.includes('failed')) get.mockRejectedValueOnce(new Error('read failed'))
      const allow = holdPreference()
      await act(async () => {
        emit(remote, 'response.created')
        ask(0)
      })
      await act(async () => {
        const earlier = action === 'pending' ? readList(true) : undefined
        const task = { taskId: remote.taskId, interactionStatus: null }
        if (action === 'follow-up') hasQueued.mockReturnValueOnce(true)
        if (running) {
          ask(1)
          update(1, 'answered')
          readList(!action.endsWith('visible'))(true, task)
          ask(0)
          ask(1)
        } else emit(remote, 'response.completed', exit)
        earlier?.()
        if (action === 'missing') readList(false)()
        if (action === 'idle') readList(true)(false, task)
        if (!running) ask(1)
        if (action === 'patch') update(0, 'answered')
        if (action === 'answer')
          pendingSignals.answered(remote, { requestId: 0, interactionScope: 'turn', answers: {} })
        if (action === 'cancel') emit(remote, 'runtime.task.cancelled')
        if (action === 'pending') {
          emit(remote, 'response.incomplete', {}, 'older')
          update(0, 'answered', 'other')
          update(0, 'answered', 'turn', 'older')
        }
        allow()
      })
      expect(native.schedule.mock.calls.map(([request]) => request.content.title)).toEqual(expected)
      if (running) await act(async () => ask(2))
      await act(async () => {
        emit(remote, 'response.created', {}, 'next')
        emit(remote, 'response.block.created', question, 'next')
      })
      expect(native.schedule).toHaveBeenCalledTimes(expected.length + (running ? 2 : 1))
    }
  )

  it('retires an in-flight question when another turn starts without an idle event', async () => {
    const { emit, ask, holdPreference } = await mountNotifications()
    const allow = holdPreference()
    await act(async () => {
      emit(remote, 'response.created')
      ask(0)
    })
    await act(async () => {
      emit(remote, 'response.created', {}, 'new')
      emit(remote, 'response.incomplete', {}, 'new')
      allow()
    })
    expect(native.schedule).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'drops a result superseded during a preference read (next turn finished=%s)',
    async finished => {
      const { emit, holdPreference } = await mountNotifications()
      const allow = holdPreference()
      await act(async () => {
        emit(remote, 'response.created')
        emit(remote, finished ? 'response.failed' : 'response.completed')
      })
      await act(async () => {
        emit(remote, 'response.created', {}, 'next')
        if (finished) {
          emit(remote, 'response.completed', {}, 'next')
          emit(remote, 'response.incomplete')
        }
        allow()
      })
      const titles = native.schedule.mock.calls.map(([request]) => request.content.title)
      expect(titles).toEqual(finished ? ['任务已完成'] : [])
    }
  )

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
      emit(phone, 'response.completed', waitingForInput, 'normal')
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

  it('orders clears and same-second goal changes before settlement and during review', async () => {
    const { emit } = await mountNotifications()
    const active = (updatedAt: number, seq?: number) =>
      emit(remote, 'runtime.goal.updated', { goal: { status: 'active', updatedAt } }, 'turn', seq)
    const clear = (seq?: number) => emit(remote, 'runtime.goal.cleared', {}, 'turn', seq)
    const review = (pending: boolean) => ({
      task: { taskId: remote.taskId, supervisorCompletionPending: pending },
    })
    await act(async () => {
      emit(remote, 'response.created')
      active(2000)
      clear()
      active(1000)
      emit(remote, 'response.completed')
    })
    expect(native.schedule).toHaveBeenCalledOnce()
    await act(async () => {
      emit(remote, 'response.created')
      active(3000, 10)
      emit(remote, 'response.completed', review(true))
      emit(remote, 'runtime.goal.updated', { goal: null }, 'turn', 12)
      active(3000, 11)
      active(2000, 13)
    })
    expect(native.schedule).toHaveBeenCalledOnce()
    await act(async () => emit(remote, 'runtime.supervisor.updated', review(false), 'review'))
    expect(native.schedule).toHaveBeenCalledTimes(2)
    await act(async () => {
      emit(remote, 'response.created')
      active(1000, 1)
      clear(2)
      active(1000, 3)
      clear(2)
      emit(remote, 'response.completed')
    })
    expect(native.schedule).toHaveBeenCalledTimes(2)
    await act(async () => clear())
    expect(native.schedule).toHaveBeenCalledTimes(3)
  })

  it('honors a goal from an already running list task without admitting a guidance turn', async () => {
    const { emit, lifecycle, readList } = await mountNotifications()
    const list = (running?: boolean) => readList(true)(running, { goalStatus: 'active' })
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
    const snapshot = (revision: string, pending: boolean, turn = 'turn') => ({
      task: {
        taskId: phone.taskId,
        threadId: 'thread',
        snapshotRevision: revision,
        supervisorCompletionPending: pending,
        goalStatus: 'active',
        executionState: { phase: 'idle', latestTurnId: turn, outcome: 'succeeded' },
      },
    })
    const complete = { thread_id: 'thread', turn_id: 'turn', goal: { status: 'complete' } }
    await act(async () => {
      emit(phone, 'response.created')
      emit(phone, 'response.completed', snapshot('9', true, 'prior'))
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
      const { emit, holdPreference, readList, update } = await mountNotifications()
      const read = () => readList(hidden)
      for (const n of [1, 2, 3]) {
        await act(async () => {
          read()(true)
          emit(remote, 'response.block.created', reused)
          emit(remote, 'response.block.created', reused)
          update(4, 'answered', 'old', 'previous')
        })
        expect(native.schedule).toHaveBeenCalledTimes(n)
        read()(false)
      }
      const { task, final } = pendingReview()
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
      await act(async () => {
        const waiting = { ...task, supervisorCompletionPending: false }
        const executionState = { phase: 'running', latestTurnId: 'next' }
        emit(remote, 'response.created')
        emit(remote, 'response.completed', { task: waiting })
        read()(false, { ...waiting, snapshotRevision: '12' })
        read()(true, { ...waiting, snapshotRevision: '13', executionState })
        read()(false, {
          ...final,
          snapshotRevision: '14',
          executionState: { ...executionState, phase: 'idle' },
        })
        emit(remote, 'runtime.goal.cleared')
      })
      expect(native.schedule).toHaveBeenCalledTimes(4)
      const allow = holdPreference()
      await act(async () => {
        emit(remote, 'response.created')
        emit(remote, 'response.completed', { task })
        read()(false, final)
      })
      await act(async () => {
        read()(true)
        read()(false)
        allow()
      })
      expect(native.schedule).toHaveBeenCalledTimes(4)
    }
  )

  it.each([true, false])(
    'retires missing tasks only on a complete device list (hidden=%s)',
    async hidden => {
      const { emit, readList, ask, holdPreference } = await mountNotifications()
      const read = () => readList(hidden)
      for (const count of [1, 2]) {
        read()(true)
        await act(async () => ask(1))
        readList(hidden, false)()
        read()(true, { running: undefined })
        read()(true)
        await act(async () => ask(1))
        expect(native.schedule).toHaveBeenCalledTimes(count)
        read()()
      }
      const allow = holdPreference()
      const deferred = { ...remote, taskId: 'deferred' }
      await act(async () => {
        emit(remote, 'response.created')
        ask(1)
        emit(deferred, 'response.created')
        emit(deferred, 'response.completed', { task: { goalStatus: 'active' } })
      })
      await act(async () => {
        read()(true, {}, true)
        emit(deferred, 'runtime.goal.cleared')
        const earlier = read()
        ask(2)
        earlier()
        allow()
      })
      expect(native.schedule.mock.calls.map(([r]) => r.content.title)).toEqual(
        Array(4).fill('任务需要你回复')
      )
    }
  )

  it('releases question receipts on recovered idle or a replacement turn and ignores late answers', async () => {
    const { emit, lifecycle, pendingSignals } = await mountNotifications()
    for (const turn of ['first', 'second', 'third', 'fourth']) {
      await act(async () => {
        emit(phone, 'response.created', {}, turn)
        emit(phone, 'response.block.created', reused, turn)
        emit(phone, 'response.block.created', reused, turn)
      })
      if (turn === 'third') continue // The next admission arrives without an idle event.
      if (turn === 'first') lifecycle.observeStatus(phone)(false, true)
      else lifecycle.transcriptReceived(lifecycle.transcriptRequested(phone), false)
      pendingSignals.answered(phone, { requestId: 0, answers: {} })
    }
    expect(native.schedule).toHaveBeenCalledTimes(4)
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
    const appState = mockAppState()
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
      await act(async () => appState('active'))
    }
    expect(native.permission).toHaveBeenCalledTimes(reads)
  })

  it.each(['cloud', 'app'])(
    'opens a delivered notification only for its original account on a shared %s device',
    async type => {
      const { api, emit, open, state, switchTo } = await mountNotifications()
      const app = type === 'app'
      const identity = {
        taskId: remote.taskId,
        workspacePath: result.workspacePath,
        runtime: result.runtime,
        running: false,
        messages: [],
        turns: [],
      }
      const request = vi.fn().mockResolvedValue(app ? identity : { success: true, task: result })
      const client = new RuntimeApi(null, undefined, undefined, {
        request,
        executeCommand: vi.fn(),
        isAppDevice: () => app,
      })
      api.notificationTask.mockImplementation(client.notificationTask.bind(client))
      await act(async () => state().onReady())
      const tap = native.listen.mock.calls[0]![0]
      for (const [i, owner] of ['first', 'second', 'first', 'second'].entries()) {
        if (i > 0) {
          await switchTo(owner)
          const previous = native.schedule.mock.calls[i - 1]![0].content.data
          await act(async () => tap(response(previous, 'other-' + i)))
          expect(request).toHaveBeenCalledTimes(i)
          expect(open).toHaveBeenCalledTimes(i)
        }
        await act(async () => {
          emit(remote, 'response.created', {}, String(i))
          emit(remote, 'response.completed', {}, String(i))
        })
        expect(native.schedule).toHaveBeenCalledTimes(i + 1)
        const delivered = native.schedule.mock.calls[i]![0].content.data
        await act(async () => tap(response(delivered, 'own-' + i)))
        expect(request).toHaveBeenCalledTimes(i + 1)
        expect(request.mock.lastCall?.slice(0, 3)).toEqual([
          app ? 'runtime.tasks.transcript' : 'runtime.tasks.get',
          app ? { taskId: remote.taskId, identityOnly: true } : { taskId: remote.taskId },
          remote.deviceId,
        ])
        expect(open).toHaveBeenCalledTimes(i + 1)
        expect(open).toHaveBeenLastCalledWith(
          expect.objectContaining({
            address: expect.objectContaining({ ...remote, workspacePath: result.workspacePath }),
          })
        )
      }
      if (app) {
        const target = native.schedule.mock.calls[3]![0].content.data
        for (const invalid of [
          { taskId: 'different' },
          { status: 'archived' },
          { workspacePath: '' },
        ]) {
          request.mockResolvedValueOnce({ ...identity, ...invalid })
          await act(async () => tap(response(target, 'invalid-' + Object.keys(invalid)[0])))
          expect(errorAlert).toHaveBeenCalledWith(new Error('原会话已不可用'), {
            title: '无法打开原会话',
          })
          errorAlert.mockClear()
        }
        expect(open).toHaveBeenCalledTimes(4)
        expect(request).toHaveBeenCalledTimes(7)
      }
    }
  )

  it('consumes a cold tap once and cancels a pending task lookup when the account changes', async () => {
    native.platform.OS = 'ios'
    native.permission.mockResolvedValue({ granted: true })
    const { notificationScope } = await import('@/domain/taskNotification')
    const target = { ...remote, scope: notificationScope('backend', 'first'), type: 'task' }
    native.last.mockReturnValueOnce(response(target, 'cold'))
    const { api, open, state, switchTo } = await mountNotifications()
    expect(api.notificationTask).not.toHaveBeenCalled()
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
    api.notificationTask.mockReturnValueOnce(pending.promise)
    await act(async () => respond(response(target, 'warm')))
    await switchTo('second')
    await act(async () => pending.resolve(result))
    await act(async () => respond(response(target, 'old')))
    expect(api.notificationTask).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenCalledOnce()
  })

  it('rechecks the account preference once per background burst without delaying phone tasks', async () => {
    const { emit, state, get, finish } = await mountNotifications()
    const read = Promise.withResolvers<unknown>()
    get.mockReturnValueOnce(read.promise)
    await act(async () => {
      for (let i = 0; i < 50; i++) finish(String(i))
      emit(phone, 'response.created')
      emit(phone, 'response.completed')
    })
    expect(native.schedule).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        content: expect.objectContaining({ data: expect.objectContaining(phone) }),
      })
    )
    expect(get).toHaveBeenCalledTimes(2)
    await act(async () => read.resolve({ tasks: { system: false } }))
    expect(state().settings.remote?.enabled).toBe(false)
    expect(native.schedule).toHaveBeenCalledOnce()
    for (const system of [true, false, true, false]) {
      get.mockResolvedValue({ tasks: { system } })
      await act(async () => finish('next'))
      expect(state().settings.remote?.enabled).toBe(system)
    }
    expect(native.schedule).toHaveBeenCalledTimes(3)
    expect(native.read).toHaveBeenCalledOnce()
  })

  it('refreshes disabled accounts on foreground and suppresses invalid or failed remote reads', async () => {
    native.read.mockResolvedValue('false')
    const appState = mockAppState()
    const { emit, get, state, ask, update } = await mountNotifications(false)
    expect(native.permission).not.toHaveBeenCalled()
    get.mockResolvedValue({ tasks: { system: true } })
    await act(async () => appState('active'))
    expect(state().settings.remote?.enabled).toBe(true)
    expect(state().settings.permission).toBe('granted')
    expect(native.request).not.toHaveBeenCalled()
    await act(async () => {
      appState('active')
      emit(remote, 'response.created')
      emit(remote, 'response.completed')
      appState('background')
    })
    expect(get).toHaveBeenCalledTimes(2)
    const finish = () => {
      emit(remote, 'response.created')
      emit(remote, 'response.failed')
    }
    const stale = Promise.withResolvers<unknown>()
    get.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ tasks: { system: false } })
    await act(async () => appState('active'))
    await act(async () => {
      appState('background')
      finish()
      finish()
    })
    expect(get).toHaveBeenCalledTimes(3)
    await act(async () => stale.resolve({ tasks: { system: true } }))
    expect(get).toHaveBeenCalledTimes(4)
    expect(state().settings.remote?.enabled).toBe(false)
    expect(native.schedule).not.toHaveBeenCalled()
    const failure = new Error('read failed')
    get.mockRejectedValueOnce(failure).mockResolvedValueOnce({ tasks: { system: 'true' } })
    await act(async () => finish())
    expect(state().settings.remote?.error).toBe(failure)
    await act(async () => finish())
    expect(state().settings.remote?.error).toBeInstanceOf(Error)
    expect(native.schedule).not.toHaveBeenCalled()
    await act(async () => finish())
    expect(state().settings.remote?.error).toBeUndefined()
    expect(native.schedule).toHaveBeenCalledOnce()
    const waiting = { ...remote, taskId: 'waiting' }
    await act(async () => {
      emit(waiting, 'response.created')
      emit(waiting, 'response.block.created', question)
    })
    expect(native.schedule).toHaveBeenCalledTimes(2)
    get.mockRejectedValueOnce(failure)
    await act(async () => {
      emit(remote, 'response.created')
      ask(1)
      ask(2)
      update(2, 'answered')
    })
    expect(state().settings.remote?.error).toBe(failure)
    expect(native.schedule).toHaveBeenCalledTimes(2)
    await act(async () => state().settings.remote!.retry())
    await act(async () => emit(waiting, 'response.block.created', question))
    await act(async () => ask(2))
    expect(native.schedule).toHaveBeenCalledTimes(2)
    await act(async () => ask(1))
    expect(native.schedule).toHaveBeenCalledTimes(3)
    await act(async () => ask(1))
    expect(native.schedule).toHaveBeenCalledTimes(3)
    expect(native.schedule.mock.lastCall![0].content.title).toBe('任务需要你回复')
  })

  it('uses the new background grant when an earlier foreground read returns disabled', async () => {
    const appState = mockAppState()
    const { emit, ask, get, finish } = await mountNotifications()
    const stale = Promise.withResolvers<unknown>()
    get.mockReturnValueOnce(stale.promise)
    await act(async () => appState('active'))
    await act(async () => {
      appState('background')
      emit(remote, 'response.created')
      ask(1)
      finish('other')
    })
    expect(native.schedule).not.toHaveBeenCalled()
    await act(async () => stale.resolve({ tasks: { system: false } }))
    expect(native.schedule.mock.calls.map(([notice]) => notice.content.title).sort()).toEqual([
      '任务已完成',
      '任务需要你回复',
    ])
    await act(async () => ask(1))
    expect(native.schedule).toHaveBeenCalledTimes(2)
  })

  it.each(['phone', 'remote', 'desktop'] as const)(
    'keeps delivered and answered questions silent across %s preference changes',
    async source => {
      const { emit, ask, setPreference, pendingSignals, holdPreference } =
        await mountNotifications()
      const address = source === 'phone' ? phone : remote
      const request = (id: number) => ask(id, undefined, address)
      await act(async () => {
        emit(address, 'response.created')
        pendingSignals.answered(address, { requestId: 0, interactionScope: 'turn', answers: {} })
      })
      for (const id of [1, 2]) {
        await act(async () => request(id))
        expect(native.schedule).toHaveBeenCalledTimes(id)
        const resume = source === 'remote' ? holdPreference() : undefined
        if (resume) await act(async () => request(id + 2))
        expect(await setPreference(source, false)).toBe(false)
        await act(async () => request(id + 4))
        expect(await setPreference(source, true)).toBe(true)
        await act(async () => {
          resume?.()
          request(id)
          request(0)
          request(id + 4)
        })
        expect(native.schedule).toHaveBeenCalledTimes(id)
      }
      await act(async () => {
        emit(address, 'response.created', {}, 'next')
        emit(address, 'response.block.created', question, 'next')
      })
      expect(native.schedule).toHaveBeenCalledTimes(3)
    }
  )

  it('invalidates pending preference checks on writes and account changes', async () => {
    const { emit, get, put, switchTo, state, holdPreference } = await mountNotifications()
    const hold = async () => {
      const complete = holdPreference()
      await act(async () => {
        emit(remote, 'response.created')
        emit(remote, 'response.completed')
      })
      const { signal } = get.mock.lastCall![1]
      return { signal, complete }
    }
    const beforeWrite = await hold()
    const failure = new Error('write failed')
    put.mockRejectedValueOnce(failure)
    await act(async () => state().settings.remote!.save(false))
    expect(beforeWrite.signal.aborted).toBe(true)
    await act(async () => beforeWrite.complete())
    expect(state().settings.remote?.error).toBe(failure)
    await act(async () => state().settings.remote!.retry())
    expect(state().settings.remote?.enabled).toBe(false)
    expect(put).toHaveBeenLastCalledWith(
      '/v1/wework-notifications/preferences',
      { category: 'tasks', channel: 'system', enabled: false },
      expect.any(AbortSignal)
    )
    await act(async () => state().settings.remote!.save(true))
    const beforeSwitch = await hold()
    get.mockResolvedValue({ tasks: { system: false } })
    await switchTo('second')
    expect(beforeSwitch.signal.aborted).toBe(true)
    await act(async () => beforeSwitch.complete())
    expect(state().settings.remote?.enabled).toBe(false)
    expect(native.schedule).not.toHaveBeenCalled()
  })

  it('releases a hung background read and passively checks permission on desktop opt-in', async () => {
    native.read.mockResolvedValue(null)
    const { state, get, finish } = await mountNotifications(false)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      get.mockReturnValueOnce(new Promise(() => {})).mockResolvedValue({ tasks: { system: true } })
      await act(async () => finish())
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7000)
      })
      expect(get.mock.lastCall![1].signal.aborted).toBe(true)
      expect(state().settings.remote?.error).toBeInstanceOf(Error)
      expect(native.schedule).not.toHaveBeenCalled()
      await act(async () => finish())
      expect(state().settings.remote?.enabled).toBe(true)
      expect(native.permission).toHaveBeenCalledOnce()
      expect(native.request).not.toHaveBeenCalled()
      expect(native.schedule).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })
})
