import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeTaskSummary } from '@/types/runtime'
import {
  MobileTaskTelemetryObserver,
  type MobileTaskTelemetryTracker,
} from './mobileTaskTelemetryObserver'
import { clearMobileTaskAddressRenames, recordMobileTaskAddressRename } from './taskIdentity'
import { clearMobileTaskOutcomes, recordMobileTaskOutcome } from './taskOutcome'

vi.mock('./mobileTelemetry', () => ({ mobileTelemetry: { track: vi.fn() } }))

const device = {
  id: 1,
  device_id: 'device',
  name: 'Device',
  status: 'online' as const,
  device_type: 'local' as const,
  bind_shell: 'claudecode' as const,
}

function task(taskId: string, running: boolean, status = running ? 'running' : 'completed') {
  return {
    taskId,
    title: taskId,
    runtime: 'codex',
    workspacePath: '/workspace',
    running,
    status,
  } satisfies RuntimeTaskSummary
}

function work(taskSummary: RuntimeTaskSummary) {
  return {
    projects: [],
    chats: [
      {
        deviceId: 'device',
        deviceName: 'Device',
        deviceStatus: 'online',
        available: true,
        workspacePath: '/workspace',
        tasks: [taskSummary],
      },
    ],
    totalTasks: 1,
  }
}

describe('mobile task telemetry observation', () => {
  afterEach(() => {
    clearMobileTaskAddressRenames()
    clearMobileTaskOutcomes()
  })

  it('records a hidden stop once and recognizes the next running turn as a retry', () => {
    const track = vi.fn()
    const observer = new MobileTaskTelemetryObserver(track)
    const address = { deviceId: 'device', taskId: 'task-1' }
    const snapshot = {
      work: work(task('task-1', true)),
      taskRunningByKey: new Map(),
      devices: [device],
    }
    observer.observe({ ...snapshot, now: 1000 })
    observer.observeHiddenStop(address, snapshot.devices, 'cancelled', 2000)
    observer.observeHiddenStop(address, snapshot.devices, 'cancelled', 2100)
    observer.observe({ ...snapshot, now: 3000 })
    expect(track.mock.calls.map(([name]) => name)).toEqual([
      'mobile_task_started',
      'mobile_task_completed',
      'mobile_task_started',
      'mobile_task_retried',
    ])
    expect(track.mock.calls[1]![1]).toMatchObject({ result: 'cancelled' })
    expect(track.mock.calls[3]![1]).toMatchObject({ previous_result: 'cancelled' })
  })

  it('uses the task snapshot when the lifecycle override is absent', () => {
    const trackMock = vi.fn()
    const track = trackMock as unknown as MobileTaskTelemetryTracker
    const observer = new MobileTaskTelemetryObserver(track)
    observer.observe({
      work: work(task('task-1', true)),
      taskRunningByKey: new Map(),
      devices: [device],
      now: 1_000,
    })
    observer.observe({
      work: work(task('task-1', true)),
      taskRunningByKey: new Map(),
      devices: [device],
      now: 2_000,
    })
    expect(trackMock.mock.calls.map(([name]) => name)).toEqual(['mobile_task_started'])

    observer.observe({
      work: work(task('task-1', true)),
      taskRunningByKey: new Map(),
      devices: [device],
      now: 2_500,
    })
    expect(trackMock.mock.calls.map(([name]) => name)).toEqual(['mobile_task_started'])

    observer.observe({
      work: work(task('task-1', false, 'failed')),
      taskRunningByKey: new Map(),
      devices: [device],
      now: 3_000,
    })
    expect(trackMock.mock.calls.map(([name]) => name)).toEqual([
      'mobile_task_started',
      'mobile_task_completed',
    ])
    expect(trackMock.mock.calls[1]?.[1]).toMatchObject({ result: 'failure', duration_ms: 2_000 })
  })

  it('preserves an outcome recorded before the first running observation', () => {
    const trackMock = vi.fn()
    const track = trackMock as unknown as MobileTaskTelemetryTracker
    const observer = new MobileTaskTelemetryObserver(track)
    recordMobileTaskOutcome(
      { deviceId: 'device', taskId: 'task-1', runtime: 'codex' },
      'runtime.task.cancelled'
    )
    observer.observe({
      work: work(task('task-1', true)),
      taskRunningByKey: new Map([[JSON.stringify(['device', 'task-1']), true]]),
      devices: [device],
      now: 1_000,
    })
    observer.observe({
      work: work(task('task-1', false)),
      taskRunningByKey: new Map(),
      devices: [device],
      now: 2_000,
    })
    expect(trackMock.mock.calls[1]?.[1]).toMatchObject({ result: 'cancelled' })
  })

  it('does not apply a stale outcome when a snapshot starts the next execution', () => {
    const trackMock = vi.fn()
    const track = trackMock as unknown as MobileTaskTelemetryTracker
    const observer = new MobileTaskTelemetryObserver(track)
    recordMobileTaskOutcome(
      { deviceId: 'device', taskId: 'task-1', runtime: 'codex' },
      'runtime.task.cancelled'
    )
    observer.observe({
      work: work(task('task-1', true)),
      taskRunningByKey: new Map(),
      devices: [device],
      now: 1_000,
    })
    observer.observe({
      work: work(task('task-1', false)),
      taskRunningByKey: new Map(),
      devices: [device],
      now: 2_000,
    })
    expect(trackMock.mock.calls[1]?.[1]).toMatchObject({ result: 'success' })
  })

  it('does not complete a task that disappears with the selected device scope', () => {
    const trackMock = vi.fn()
    const track = trackMock as unknown as MobileTaskTelemetryTracker
    const observer = new MobileTaskTelemetryObserver(track)
    observer.observe({
      work: work(task('task-1', true)),
      taskRunningByKey: new Map(),
      devices: [device],
      now: 1_000,
    })
    observer.observe({
      work: {
        projects: [],
        chats: [
          {
            ...work(task('other-task', true)).chats[0],
            tasks: [task('other-task', false)],
          },
        ],
        totalTasks: 1,
      },
      taskRunningByKey: new Map(),
      devices: [device],
      now: 2_000,
    })
    expect(trackMock.mock.calls.map(([name]) => name)).toEqual(['mobile_task_started'])

    observer.observe({
      work: work(task('task-1', false, 'failed')),
      taskRunningByKey: new Map(),
      devices: [device],
      now: 3_000,
    })
    expect(trackMock.mock.calls.map(([name]) => name)).toEqual([
      'mobile_task_started',
      'mobile_task_completed',
    ])
    expect(trackMock.mock.calls[1]?.[1]).toMatchObject({ result: 'failure' })
  })

  it('completes a rejected provisional send when its lifecycle projection stops', () => {
    const trackMock = vi.fn()
    const track = trackMock as unknown as MobileTaskTelemetryTracker
    const observer = new MobileTaskTelemetryObserver(track)
    const address = { deviceId: 'device', taskId: 'rejected-task', runtime: 'codex' as const }
    const key = JSON.stringify([address.deviceId, address.taskId])
    const empty = { projects: [], chats: [], totalTasks: 0 }
    observer.observe({
      work: empty,
      taskRunningByKey: new Map([[key, true]]),
      devices: [device],
      now: 1_000,
    })
    recordMobileTaskOutcome(address, 'runtime.task.failed')
    observer.observe({
      work: empty,
      taskRunningByKey: new Map([[key, false]]),
      devices: [device],
      now: 2_000,
    })

    expect(trackMock.mock.calls.map(([name]) => name)).toEqual([
      'mobile_task_started',
      'mobile_task_completed',
    ])
    expect(trackMock.mock.calls[1]?.[1]).toMatchObject({ result: 'failure' })
  })

  it('classifies another App device as a remote execution target', () => {
    const trackMock = vi.fn()
    const track = trackMock as unknown as MobileTaskTelemetryTracker
    const observer = new MobileTaskTelemetryObserver(track)
    const appDevice = {
      ...device,
      device_id: 'remote-app',
      device_type: 'app' as const,
      execution_target_id: 'remote-app',
    }
    const remoteWork = {
      ...work(task('task-1', true)),
      chats: [{ ...work(task('task-1', true)).chats[0], deviceId: 'remote-app' }],
    }
    observer.observe({
      work: remoteWork,
      taskRunningByKey: new Map(),
      devices: [appDevice],
      now: 1_000,
    })
    expect(trackMock.mock.calls[0]?.[1]).toMatchObject({ execution_target: 'remote' })
  })

  it('moves observation state when a provisional task ID becomes final', () => {
    const trackMock = vi.fn()
    const track = trackMock as unknown as MobileTaskTelemetryTracker
    const observer = new MobileTaskTelemetryObserver(track)
    const provisional = {
      deviceId: 'device',
      taskId: 'runtime-temp',
      runtime: 'codex' as const,
      workspacePath: '/workspace',
    }
    const final = { ...provisional, taskId: 'runtime-final' }
    observer.observe({
      work: work(task('runtime-temp', true)),
      taskRunningByKey: new Map(),
      devices: [device],
      now: 1_000,
    })
    recordMobileTaskAddressRename(provisional, final)
    observer.observe({
      work: work(task('runtime-final', true)),
      taskRunningByKey: new Map(),
      devices: [device],
      now: 2_000,
    })
    expect(trackMock.mock.calls.map(([name]) => name)).toEqual(['mobile_task_started'])

    observer.observe({
      work: work(task('runtime-final', false, 'failed')),
      taskRunningByKey: new Map(),
      devices: [device],
      now: 3_000,
    })
    expect(trackMock.mock.calls.map(([name]) => name)).toEqual([
      'mobile_task_started',
      'mobile_task_completed',
    ])
    expect(trackMock.mock.calls[1]?.[1]).toMatchObject({ result: 'failure', duration_ms: 2_000 })
  })
})
