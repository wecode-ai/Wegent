import type { WorkbenchSessionState } from './workbenchSessionState'
import type { DeviceInfo, ProjectWithTasks, RuntimeTaskSummary } from '@/types/api'
import type { RuntimeTaskLifecycleSnapshot } from './runtimeTaskLifecycle/types'
import type { TelemetryFailureReason, TelemetryResult } from '@/telemetry/events'
import { track } from '@/telemetry/client'
import { telemetryExecutionTarget } from '@/telemetry/executionTarget'
import {
  activeRuntimeRunTraceId,
  mintRuntimeRunTraceId,
  settleRuntimeRunTraceId,
} from '@/telemetry/traceId'
import { peekGenerationOutcome, takeGenerationOutcome } from './runtimeGenerationOutcome'
import {
  publishPluginInvocationDevices,
  publishPluginInvocationTask,
} from '@/features/plugins/pluginInvocationTelemetry'

interface ObservedTask {
  firstResponseRecorded: boolean
  running: boolean
  startedAt: number | null
  turnActive: boolean
  stopping: boolean
  runCount: number
  lastCompletedAt: number | null
  lastResult: TelemetryResult | null
}

// Re-running the same task within this window counts as a retry rather than a
// fresh interaction, signaling impatience or a failing flow.
const TASK_RETRY_WINDOW_MS = 60_000

function taskResult(task: RuntimeTaskSummary | null): TelemetryResult {
  if (task?.turnStatus === 'interrupted' || task?.status === 'cancelled') return 'cancelled'
  if (task?.error || task?.turnStatus === 'failed' || task?.threadStatus === 'systemError') {
    return 'failure'
  }
  return 'success'
}

function failureReason(task: RuntimeTaskSummary | null): TelemetryFailureReason | undefined {
  if (taskResult(task) !== 'failure') return undefined
  const error = task?.error?.toLowerCase() ?? ''
  if (error.includes('network') || error.includes('connection')) return 'network_error'
  if (error.includes('model') || error.includes('provider')) return 'model_error'
  return error ? 'runtime_error' : 'unknown'
}

function projectSource(project: ProjectWithTasks): 'local' | 'cloud' | 'unknown' {
  const source = project.config?.workspace?.source
  if (source === 'local_path' || source === 'git') return 'local'
  return 'unknown'
}

/** Observe committed task transitions for one visible Workbench session. */
export function createWorkbenchTelemetry(state: WorkbenchSessionState) {
  let projectId: number | null = null
  const tasks = new Map<string, ObservedTask>()
  const changedTasks = new Set<string>()
  let lastDevices: DeviceInfo[] | undefined
  let active = false
  let generation = 0
  let scheduled = false
  let stopState: (() => void) | undefined
  let stopLifecycle: (() => void) | undefined
  const update = (initialize = false) => {
    if (!active) return
    const { currentProject, devices } = state.getSnapshot().state
    const lifecycle = state.lifecycleStore.getSnapshot()
    if (currentProject && projectId !== currentProject.id) {
      projectId = currentProject.id
      track('project_opened', { source: projectSource(currentProject) })
    }
    if (initialize || lastDevices !== devices) {
      lastDevices = devices
      publishPluginInvocationDevices(devices)
    }
    if (!initialize && changedTasks.size === 0) return
    const observe = (snapshot: RuntimeTaskLifecycleSnapshot, key: string) => {
      publishPluginInvocationTask(snapshot.address.deviceId, snapshot.address.taskId, snapshot.task)
      const previous = tasks.get(key)
      const nextRunning = snapshot.derived.isRunning
      const nextTurnActive = snapshot.derived.isTurnActive
      const nextStopping = snapshot.execution.phase === 'stopping'
      // Skip tasks whose lifecycle flags are unchanged: no transition can fire
      // so nothing needs tracking, and skipping avoids allocating an updated
      // ObservedTask for every idle task on every store publish.
      if (
        previous &&
        previous.running === nextRunning &&
        previous.turnActive === nextTurnActive &&
        previous.stopping === nextStopping
      ) {
        return
      }
      const target = telemetryExecutionTarget(snapshot.address.deviceId, devices)
      const current: ObservedTask = previous ?? {
        firstResponseRecorded: false,
        running: false,
        startedAt: null,
        turnActive: false,
        stopping: false,
        runCount: 0,
        lastCompletedAt: null,
        lastResult: null,
      }

      if (!current.running && snapshot.derived.isRunning) {
        const now = Date.now()
        const runCount = current.runCount + 1
        current.runCount = runCount
        current.startedAt = now
        track('task_started', { execution_target: target })
        if (runCount >= 2) {
          track('generation_regenerated', {
            execution_target: target,
            turn_count: runCount,
          })
        }
        if (
          current.lastCompletedAt != null &&
          now - current.lastCompletedAt <= TASK_RETRY_WINDOW_MS
        ) {
          track('task_retried', {
            execution_target: target,
            since_last_ms: now - current.lastCompletedAt,
            ...(current.lastResult && { previous_result: current.lastResult }),
          })
        }
        track('$ai_trace', {
          $ai_trace_id: mintRuntimeRunTraceId(snapshot.address),
          $ai_trace_phase: 'start',
          execution_target: target,
        })
      }
      if (!current.stopping && snapshot.execution.phase === 'stopping') {
        track('task_interrupted', {
          execution_target: target,
          after_first_response: current.firstResponseRecorded,
          ...(current.startedAt != null && {
            duration_ms: Math.max(0, Date.now() - current.startedAt),
          }),
        })
      }
      if (current.turnActive && !snapshot.derived.isTurnActive && !current.firstResponseRecorded) {
        current.firstResponseRecorded = true
        track('first_response_completed', {
          duration_ms: Math.max(0, Date.now() - (current.startedAt ?? Date.now())),
          execution_target: target,
          result: peekGenerationOutcome(snapshot.address) ?? taskResult(snapshot.task),
        })
      }
      if (current.running && !snapshot.derived.isRunning) {
        const now = Date.now()
        const result = takeGenerationOutcome(snapshot.address) ?? taskResult(snapshot.task)
        const durationMs = current.startedAt != null ? Math.max(0, now - current.startedAt) : 0
        current.lastCompletedAt = now
        current.lastResult = result
        track('task_completed', {
          duration_ms: durationMs,
          execution_target: target,
          result,
          ...(result === 'failure' && { failure_reason: failureReason(snapshot.task) }),
        })
        const traceId = activeRuntimeRunTraceId(snapshot.address)
        if (traceId) {
          track('$ai_trace', {
            $ai_trace_id: traceId,
            $ai_trace_phase: 'end',
            execution_target: target,
            duration_ms: durationMs,
            result,
            ...(result === 'failure' && { failure_reason: failureReason(snapshot.task) }),
          })
        }
        settleRuntimeRunTraceId(snapshot.address)
      }

      tasks.set(key, {
        ...current,
        running: nextRunning,
        turnActive: nextTurnActive,
        stopping: nextStopping,
      })
    }
    if (initialize) {
      lifecycle.tasks.forEach(observe)
    } else {
      for (const key of changedTasks) {
        const snapshot = lifecycle.tasks.get(key)
        if (snapshot) observe(snapshot, key)
      }
    }
    changedTasks.clear()
  }
  const flushOpenRuns = () => {
    for (const snapshot of state.lifecycleStore.getSnapshot().tasks.values()) {
      const traceId = activeRuntimeRunTraceId(snapshot.address)
      if (!traceId) continue
      track('$ai_trace', {
        $ai_trace_id: traceId,
        $ai_trace_phase: 'end',
        execution_target: telemetryExecutionTarget(
          snapshot.address.deviceId,
          state.getSnapshot().state.devices
        ),
        result: 'cancelled',
      })
      settleRuntimeRunTraceId(snapshot.address)
      takeGenerationOutcome(snapshot.address)
    }
  }

  const schedule = () => {
    if (!active || scheduled) return
    scheduled = true
    const owner = generation
    queueMicrotask(() => {
      if (owner !== generation) return
      scheduled = false
      if (active) update()
    })
  }
  return {
    activate() {
      if (active) return
      active = true
      generation += 1
      stopState = state.subscribe(schedule)
      stopLifecycle = state.lifecycleStore.subscribeTaskChanges(keys => {
        for (const key of keys) changedTasks.add(key)
        schedule()
      })
      window.addEventListener('beforeunload', flushOpenRuns)
      update(true)
    },
    deactivate() {
      if (!active) return
      active = false
      generation += 1
      scheduled = false
      stopState?.()
      stopState = undefined
      stopLifecycle?.()
      stopLifecycle = undefined
      window.removeEventListener('beforeunload', flushOpenRuns)
    },
  }
}
