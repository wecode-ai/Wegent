import { describe, expect, it } from 'vitest'

import { adaptRuntimeWorkListResponse } from './runtimeWorkAdapter'
import { TaskReminderReceipts } from './taskReminder'
import type { RuntimeTaskAddress, RuntimeWorkListResponse } from '@/types/runtime'
import {
  isRunningRuntimeEvent,
  isTerminalRuntimeEvent,
  RuntimeTaskLifecycleProjection,
  runtimeTaskKey,
} from './runtimeTaskLifecycle'

const address: RuntimeTaskAddress = {
  deviceId: 'device-1',
  taskId: 'task-1',
  workspacePath: '/work',
}

describe('RuntimeTaskLifecycleProjection', () => {
  it('replaces remote state without replaying changes or accepting old reads on reused devices', () => {
    const lifecycle = new RuntimeTaskLifecycleProjection()
    const phone = { ...address, deviceId: 'mobile-local:phone' }
    const phoneKey = runtimeTaskKey(phone)
    const key = runtimeTaskKey(address)
    lifecycle.executorStarted(phone, { id: 'local' })
    const phoneRead = lifecycle.transcriptRequested(phone)
    const phoneVersion = lifecycle.runningVersionFor(phone.deviceId)
    const inventory = new Map([[key, address]])
    const idle = new Set<string>()
    for (const account of ['first', 'second', 'first', 'second']) {
      const accept = lifecycle.captureTurnStart({ ...address, taskId: 'pending' })
      const status = lifecycle.observeStatus({ ...address, taskId: 'unlisted' })
      const transcript = lifecycle.transcriptRequested({ ...address, taskId: 'reading' })
      const pending = lifecycle.sendRequested({ ...address, taskId: 'sending' })
      lifecycle.executorStarted(address, { id: account })
      const previous = lifecycle.snapshot()
      expect(lifecycle.runningKeys(idle, inventory, address.deviceId).has(key)).toBe(true)
      const changes: string[] = []
      const stop = lifecycle.subscribeRunning(key => changes.push(key))
      lifecycle.resetRemoteDevices(phone.deviceId)
      stop()
      expect(changes).toEqual([])
      expect(previous.get(key)).toBe(true)
      expect(lifecycle.runningKeys(idle, inventory, address.deviceId).has(key)).toBe(false)
      expect(lifecycle.runningVersionFor(phone.deviceId)).toBe(phoneVersion)
      expect(lifecycle.activeSubtaskId(phone)).toBe('local')
      expect(lifecycle.activeSubtaskId(address)).toBeUndefined()
      expect(accept()).toBe(false)
      expect(status(true)).toBe(false)
      expect(lifecycle.transcriptReceived(transcript, true)).toBe(false)
      expect(lifecycle.sendRejected(pending)).toBe(false)
      expect([...lifecycle.snapshot()]).toEqual([[phoneKey, true]])
    }
    expect(lifecycle.transcriptReceived(phoneRead, false)).toBe(true)
    lifecycle.resetRemoteDevices()
    expect(lifecycle.snapshot().size).toBe(0)
  })

  it('keeps a subscribed phone inventory current across remote resets', () => {
    const lifecycle = new RuntimeTaskLifecycleProjection()
    const local = { ...address, deviceId: 'mobile-local:phone' }
    const key = runtimeTaskKey(local)
    const listed = new Set([key])
    const inventory = new Map([[key, local]])
    const stop = lifecycle.trackRunningKeys(listed, inventory, local.deviceId)
    const active = lifecycle.runningKeys(listed, inventory, local.deviceId)
    for (const running of [false, true, false, true]) {
      lifecycle.executorStarted(address)
      lifecycle.resetRemoteDevices(local.deviceId)
      if (running) lifecycle.executorStarted(local)
      else lifecycle.executorStopped(local)
      expect(active.has(key)).toBe(running)
      expect(lifecycle.runningKeys(listed, inventory, local.deviceId)).toBe(active)
    }
    stop()
  })

  it('projects a task as running immediately after send acceptance begins', () => {
    const lifecycle = new RuntimeTaskLifecycleProjection()

    lifecycle.sendRequested(address)

    expect(lifecycle.snapshot().get(runtimeTaskKey(address))).toBe(true)
  })

  it('settles a sent task only after the transcript confirms it is idle', () => {
    const lifecycle = new RuntimeTaskLifecycleProjection()
    lifecycle.sendRequested(address)
    const observation = lifecycle.transcriptRequested(address)

    expect(lifecycle.transcriptReceived(observation, false)).toBe(true)
    expect(lifecycle.snapshot().get(runtimeTaskKey(address))).toBe(false)
  })

  it('does not let an older transcript overwrite a newer send transition', () => {
    const lifecycle = new RuntimeTaskLifecycleProjection()
    const observation = lifecycle.transcriptRequested(address)
    lifecycle.sendRequested(address)

    expect(lifecycle.transcriptReceived(observation, false)).toBe(false)
    expect(lifecycle.snapshot().get(runtimeTaskKey(address))).toBe(true)
  })

  it('reopens a settled task when a global executor start event arrives', () => {
    const lifecycle = new RuntimeTaskLifecycleProjection()
    lifecycle.transcriptReceived(lifecycle.transcriptRequested(address), false)
    const staleObservation = lifecycle.transcriptRequested(address)

    expect(lifecycle.executorStarted(address)).toBe(true)
    expect(lifecycle.transcriptReceived(staleObservation, false)).toBe(false)
    expect(lifecycle.snapshot().get(runtimeTaskKey(address))).toBe(true)
  })

  it('does not roll back a transcript-confirmed terminal state when send completion races', () => {
    const lifecycle = new RuntimeTaskLifecycleProjection()
    const send = lifecycle.sendRequested(address)
    const observation = lifecycle.transcriptRequested(address)
    lifecycle.transcriptReceived(observation, false)

    expect(lifecycle.sendRejected(send)).toBe(false)
    expect(lifecycle.snapshot().get(runtimeTaskKey(address))).toBe(false)
  })

  it('publishes a terminal background run and rejects an older running transcript', () => {
    const lifecycle = new RuntimeTaskLifecycleProjection()
    lifecycle.sendRequested(address)
    const staleObservation = lifecycle.transcriptRequested(address)

    expect(lifecycle.executorStopped(address)).toBe(true)
    expect(lifecycle.transcriptReceived(staleObservation, true)).toBe(false)
    expect(lifecycle.snapshot().get(runtimeTaskKey(address))).toBe(false)
  })

  it('keeps a terminal projection over a stale work response and releases it on agreement', () => {
    const lifecycle = new RuntimeTaskLifecycleProjection()
    lifecycle.transcriptReceived(lifecycle.transcriptRequested(address), false)

    expect(lifecycle.syncWork(workWithRunning(true))).toBe(false)
    expect(lifecycle.snapshot().get(runtimeTaskKey(address))).toBe(false)
    expect(lifecycle.syncWork(workWithRunning(false))).toBe(true)
    expect(lifecycle.snapshot().has(runtimeTaskKey(address))).toBe(false)
  })

  it.each([true, false])(
    'rejects reads older than accepted lists with projection=%s',
    projected => {
      const lifecycle = new RuntimeTaskLifecycleProjection()
      const key = runtimeTaskKey(address)
      if (projected) lifecycle.executorStarted(address)
      const history = lifecycle.transcriptRequested(address)
      const apply = lifecycle.observeStatus(address)
      lifecycle.syncWork(workWithRunning(true), lifecycle.workVersion(address.deviceId))
      expect(apply(false)).toBe(false)
      expect(lifecycle.transcriptReceived(history, false)).toBe(false)
      expect(lifecycle.snapshot().has(key)).toBe(false)
    }
  )

  it('accepts history started after the list request and keeps it isolated by device', () => {
    const lifecycle = new RuntimeTaskLifecycleProjection()
    const other = lifecycle.transcriptRequested({ ...address, deviceId: 'device-2' })
    const list = lifecycle.workVersion(address.deviceId)
    const newer = lifecycle.transcriptRequested(address)
    lifecycle.syncWork(workWithRunning(true), list)
    expect(lifecycle.transcriptReceived(newer, false)).toBe(true)
    expect(lifecycle.transcriptReceived(other, false)).toBe(true)
  })

  it('corrects a missed completion but protects a newer turn and pending send', () => {
    const lifecycle = new RuntimeTaskLifecycleProjection()
    const key = runtimeTaskKey(address)
    lifecycle.executorStarted(address, { id: 'first' })
    const version = lifecycle.workVersion(address.deviceId)
    const old = lifecycle.observeStatus(address)
    lifecycle.executorStarted(address, { id: 'second' })
    expect(old(false)).toBe(false)
    expect(lifecycle.syncWork(workWithRunning(false), version)).toBe(false)
    expect(lifecycle.activeSubtaskId(address)).toBe('second')
    expect(
      lifecycle.syncWork(workWithRunning(false), lifecycle.workVersion(address.deviceId))
    ).toBe(true)
    expect(lifecycle.activeSubtaskId(address)).toBeUndefined()
    const send = lifecycle.sendRequested(address)
    const check = lifecycle.observeStatus(address)
    expect(
      lifecycle.syncWork(workWithRunning(false), lifecycle.workVersion(address.deviceId))
    ).toBe(false)
    lifecycle.finishSend(send)
    expect(check(false)).toBe(false)
    expect(lifecycle.isRunning(key)).toBe(true)
  })

  it('keeps newer status, turn and send evidence across hidden list updates', () => {
    let work: RuntimeWorkListResponse
    const lifecycle = new RuntimeTaskLifecycleProjection(() => work)
    const key = runtimeTaskKey(address)
    const read = (running: boolean) => {
      const version = lifecycle.workVersion(address.deviceId)
      return () => {
        work = adaptRuntimeWorkListResponse(
          workWithRunning(running),
          address.deviceId,
          undefined,
          version.onListed
        )
        lifecycle.recordWork(work, version)
        lifecycle.syncHiddenWork(work, version)
      }
    }
    const idle = read(false)
    lifecycle.observeStatus(address)(true, true)
    idle()
    expect(lifecycle.isRunning(key, undefined, address)).toBe(true)
    const older = read(false)
    lifecycle.executorStarted(address, { id: 'next' })
    older()
    expect(lifecycle.activeSubtaskId(address)).toBe('next')
    read(true)()
    expect(lifecycle.activeSubtaskId(address)).toBe('next')
    expect(lifecycle.runningOverride(key)).toBeUndefined()
    read(false)()
    expect(lifecycle.activeSubtaskId(address)).toBeUndefined()
    expect(lifecycle.isRunning(key, undefined, address)).toBe(false)
    const send = lifecycle.sendRequested(address)
    read(false)()
    expect(lifecycle.isRunning(key, undefined, address)).toBe(true)
    lifecycle.finishSend(send)
    read(false)()
    expect(lifecycle.isRunning(key, undefined, address)).toBe(false)
  })

  it('retires only missing receipts from the accepted list across overlapping decodes', () => {
    const { deviceId } = address
    const lifecycle = new RuntimeTaskLifecycleProjection()
    const receipts = new TaskReminderReceipts(id => lifecycle.receiptChanged(deviceId, id))
    lifecycle.subscribeListed(() => receipts.observeList(() => expect.unreachable()))
    const pending = (key: string, subtaskId = 'first') =>
      receipts.receive(key, { kind: 'question', id: 'input', subtaskId })!.valid
    const decode = (keys: string[]) => {
      const read = lifecycle.workVersion(deviceId)
      const tasks = keys.map(taskId => ({ taskId, running: true }))
      const work = adaptRuntimeWorkListResponse(
        {
          coverage: { authorized_index_complete: true },
          workspaces: [{ workspacePath: '/work', tasks }],
        },
        deviceId,
        undefined,
        read.onListed
      )
      return () => {
        lifecycle.recordWork(work, read)
        lifecycle.syncHiddenWork(work, read)
      }
    }
    const live = ['a', 'b', 'c', 'd'].map(key => pending(key))
    const publish = decode(['d', 'b', 'b', 'c'])
    decode(['a', 'c', 'd'])
    expect(live.map(valid => valid())).toEqual([true, true, true, true])
    publish()
    expect(live.map(valid => valid())).toEqual([false, true, true, true])

    live[0] = pending('a')
    const older = decode(['b', 'a'])
    live[2] = pending('c', 'next')
    older()
    expect(live.map(valid => valid())).toEqual([true, true, true, false])
    decode(['c'])()
    expect(live.map(valid => valid())).toEqual([false, false, true, false])
  })

  it('orders a stop against an older list, a new turn and a later transcript', () => {
    let work: RuntimeWorkListResponse
    const lifecycle = new RuntimeTaskLifecycleProjection(() => work)
    const read = () => {
      const version = lifecycle.workVersion(address.deviceId)
      return () => {
        work = adaptRuntimeWorkListResponse(workWithRunning(false), address.deviceId)
        lifecycle.recordWork(work, version)
        return version
      }
    }
    lifecycle.executorStarted(address)
    const old = read()
    lifecycle.stopRequested(address)
    expect(lifecycle.confirmStop(address, old())).toBe(false)
    const disputed = read()
    lifecycle.observeStatus(address)(true, true)
    expect(lifecycle.confirmStop(address, disputed())).toBe(false)
    expect(lifecycle.isRunning(runtimeTaskKey(address))).toBe(true)
    const delayed = read()
    lifecycle.executorStarted(address, { id: 'next' })
    expect(lifecycle.confirmStop(address, delayed())).toBe(false)
    expect(lifecycle.activeSubtaskId(address)).toBe('next')
    const latest = read()
    const history = lifecycle.transcriptRequested(address)
    expect(lifecycle.confirmStop(address, latest())).toMatchObject({ running: false })
    expect(lifecycle.activeSubtaskId(address)).toBeUndefined()
    expect(lifecycle.transcriptReceived(history, true)).toBe(true)
  })

  it('recognizes executor cancellation events as terminal', () => {
    expect(isTerminalRuntimeEvent('runtime.task.cancelled')).toBe(true)
    expect(isTerminalRuntimeEvent('runtime.tasks.cancelled')).toBe(true)
    expect(isTerminalRuntimeEvent('response.in_progress')).toBe(false)
  })

  it('recognizes native task lifecycle start events as running', () => {
    expect(isRunningRuntimeEvent('runtime.task.started')).toBe(true)
    expect(isRunningRuntimeEvent('runtime.task.status')).toBe(true)
  })
})

function workWithRunning(running: boolean): RuntimeWorkListResponse {
  return {
    totalTasks: 1,
    projects: [
      {
        project: { key: 'project-1', name: 'Project' },
        deviceWorkspaces: [
          {
            deviceId: address.deviceId,
            deviceName: 'Cloud Mac',
            deviceStatus: 'online',
            available: true,
            workspacePath: '/work',
            tasks: [
              {
                taskId: address.taskId,
                title: 'Task',
                runtime: 'codex',
                workspacePath: '/work',
                running,
              },
            ],
          },
        ],
      },
    ],
    chats: [],
  }
}
