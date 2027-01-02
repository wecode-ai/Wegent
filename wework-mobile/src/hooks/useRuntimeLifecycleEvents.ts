import { useEffect, useReducer, type RefObject } from 'react'
import { asRecord, eventResult } from '../../../packages/chat-core/src/response-api-decoder'
import {
  transcriptEventIdentity,
  transcriptEventRoute,
  type TranscriptEventScope,
} from '@/domain/mobileMessageFields'
import { modelSelectionFromRuntimeHandle } from '../../../packages/chat-core/src/runtime-model-selection'
import {
  isRunningRuntimeEvent,
  isTerminalRuntimeEvent,
  runtimeTaskKey,
  type RuntimeTaskLifecycleProjection,
} from '@/domain/runtimeTaskLifecycle'
import { withRuntimeTaskModelSelection } from '@/domain/work'
import { listedTaskStatuses } from '@/domain/runtimeWorkAdapter'
import type { RuntimeStreamEvent } from '@/domain/chatReducer'
import {
  liveTaskReminder,
  reminderCategory,
  reminderGoal,
  terminalWaitsForInput,
  type TaskReminder,
} from '@/domain/taskReminder'
import type { RuntimeStream } from '@/services/runtimeStream'
import { recordMobileDiagnostic } from '@/services/mobileDiagnostics'
import { showErrorAlert } from '@/services/errorAlerts'
import type {
  RuntimeTaskAddress,
  RuntimeTranscriptResponse,
  RuntimeWorkListResponse,
} from '@/types/runtime'
import { clearMobileTaskOutcome, recordMobileTaskOutcome } from '@/telemetry/taskOutcome'
import { sameRuntimeAddress } from './mobileRuntimeHelpers'

const noListRefresh = () => {}
// The transcript owner records read failures for its source-specific retry.
const readFailureRecorded = () => {}

interface RuntimeLifecycleEventsOptions {
  recoverTask?: (key: string) => void
  reconcile?: (local: boolean) => void
  pendingSignals?: import('@/domain/pendingSignals').PendingSignals
  hasQueued?: (address: RuntimeTaskAddress) => boolean
  onCommandExit?: (address: RuntimeTaskAddress) => void
  onIdle?: (address: RuntimeTaskAddress) => void
  readEventScope?: (address: RuntimeTaskAddress) => TranscriptEventScope | undefined
  stream: RuntimeStream
  lifecycle: RuntimeTaskLifecycleProjection
  currentAddressRef: RefObject<RuntimeTaskAddress | null>
  workByDeviceRef: RefObject<Record<string, RuntimeWorkListResponse>>
  setCurrentAddress: (address: RuntimeTaskAddress) => void
  commitDeviceWork: (deviceId: string, work: RuntimeWorkListResponse) => Promise<void>
  publishTaskLifecycle: () => void
  reloadTranscript: (address: RuntimeTaskAddress) => Promise<RuntimeTranscriptResponse | null>
}

export function useRuntimeLifecycleEvents({
  recoverTask,
  reconcile,
  pendingSignals,
  hasQueued,
  onIdle,
  onCommandExit,
  readEventScope,
  stream,
  lifecycle,
  currentAddressRef,
  workByDeviceRef,
  setCurrentAddress,
  commitDeviceWork,
  publishTaskLifecycle,
  reloadTranscript,
}: RuntimeLifecycleEventsOptions) {
  function reminder(
    address: RuntimeTaskAddress,
    event: RuntimeStreamEvent,
    terminal: boolean,
    subtaskId?: string
  ): TaskReminder | undefined {
    if (
      event.name === 'response.incomplete' ||
      event.name.endsWith('cancelled') ||
      event.name === 'canceled'
    )
      return { kind: 'cancelled', subtaskId }
    // Check the pre-stop projection without rebuilding an offscreen conversation list.
    const work = workByDeviceRef.current[address.deviceId]
    const task = work && listedTaskStatuses(work)?.get(address.taskId)
    const key = runtimeTaskKey(address)
    // A waiting exit can precede settlement of the question that caused it.
    if (event.name !== 'response.block.updated' && !lifecycle.isRunning(key, task, address)) return
    const current = currentAddressRef.current
    const target = current && sameRuntimeAddress(current, address) ? current : address
    if (terminal) {
      if (hasQueued?.(target)) return
    } else {
      if (event.name !== 'response.block.created' && event.name !== 'response.block.updated') return
      const identity = transcriptEventIdentity(event.payload)
      if (
        transcriptEventRoute(identity, target, readEventScope?.(target)) !== 'current' ||
        lifecycle.isOtherTurn(target, identity?.subtaskId)
      )
        return
      subtaskId = identity?.subtaskId ?? lifecycle.activeSubtaskId(target)
    }
    return liveTaskReminder(target, event, task, {
      subtaskId,
      reminderCategory: lifecycle.activeTurn(address)?.reminderCategory,
      goal: terminal ? lifecycle.turnGoal(address, subtaskId) : undefined,
    })
  }

  // A turn can arrive after optimistic send already marked the task running.
  // Refresh only the current composer without rebuilding the conversation list.
  const [, refreshCurrentTurn] = useReducer((version: number) => version + 1, 0)
  useEffect(
    () =>
      stream.subscribeLifecycle((address, event) => {
        const terminal = isTerminalRuntimeEvent(event.name)
        const running = isRunningRuntimeEvent(event.name)
        const continuation =
          event.name === 'runtime.supervisor.updated' ||
          event.name === 'runtime.goal.updated' ||
          event.name === 'runtime.goal.cleared'
        const current = currentAddressRef.current
        let turnId: string | undefined
        if (running || terminal || continuation) {
          // Lifecycle receives routing IDs before the visible transcript. Use
          // the same grant and thread before marking idle or draining a queue.
          const target = current && sameRuntimeAddress(current, address) ? current : address
          const identity = transcriptEventIdentity(event.payload)
          const route = transcriptEventRoute(identity, target, readEventScope?.(target))
          if (route !== 'current') {
            if (terminal)
              recordMobileDiagnostic('[MobileRuntime] Ignored terminal route', { route })
            return
          }
          turnId = identity?.subtaskId?.trim() || undefined
          if (terminal && lifecycle.isOtherTurn(address, turnId)) {
            recordMobileDiagnostic('[MobileRuntime] Ignored terminal for another turn')
            return
          }
          if (continuation && pendingSignals) {
            const key = runtimeTaskKey(address)
            const work = workByDeviceRef.current[address.deviceId]
            const listed = work && listedTaskStatuses(work)?.get(address.taskId)
            if (lifecycle.isRunning(key, listed, address)) {
              if (
                event.name !== 'runtime.supervisor.updated' &&
                !lifecycle.isOtherTurn(address, turnId)
              ) {
                const goal = reminderGoal(event, lifecycle.turnGoal(address, turnId))
                if (goal) lifecycle.observeTurnGoal(address, goal, turnId)
              }
            } else {
              const cancel = listed?.status === 'archived' || hasQueued?.(target)
              pendingSignals.changed(
                address,
                'continuation',
                cancel ? { kind: 'cancelled' } : { kind: 'update', event }
              )
            }
          }
        }
        let inputUpdated = false
        if (event.name === 'response.block.updated' && (onCommandExit || pendingSignals)) {
          const updates = asRecord(eventResult(event.payload).updates)
          const payload = asRecord(updates.renderPayload ?? updates.render_payload)
          if (typeof payload.exitCode === 'number') onCommandExit?.(address)
          inputUpdated = payload.kind === 'request_user_input'
        }
        if (pendingSignals) {
          if (terminal)
            pendingSignals.changed(address, 'terminal', reminder(address, event, true, turnId), {
              subtaskId: turnId,
              waiting: terminalWaitsForInput(event),
            })
          else if (event.name === 'runtime.work.changed') pendingSignals.changed(address)
          else if (
            event.name === 'response.block.created' ||
            event.name === 'response.block.updated' ||
            event.name === 'response.output_item.done'
          ) {
            const data = eventResult(event.payload)
            const item = asRecord(data.block ?? data.item)
            if (
              [item?.tool_name, item?.toolName, item?.type, item?.name].includes(
                'request_user_input'
              )
            ) {
              pendingSignals.changed(address, 'question', reminder(address, event, false))
            } else if (inputUpdated) {
              const settled = reminder(address, event, false)
              if (settled) pendingSignals.changed(address, 'continuation', settled)
            }
          }
        }
        if (event.name === 'runtime.work.changed') {
          recoverTask?.(runtimeTaskKey(address))
          const data = event.payload.data as Record<string, unknown> | undefined
          const cleanup = data?.archiveCleanup as
            { workspacePath?: unknown; errors?: unknown } | undefined
          // Match PC onRuntimeWorkChanged: accepted background deletion can still fail.
          if (typeof cleanup?.workspacePath === 'string' && Array.isArray(cleanup.errors)) {
            const errors = cleanup.errors.filter(
              (error): error is string => typeof error === 'string'
            )
            if (errors.length)
              showErrorAlert(new Error(errors.join('; ')), { title: '已归档会话的文件清理失败' })
          }
        }
        const selection =
          modelSelectionFromRuntimeHandle(event.payload) ??
          modelSelectionFromRuntimeHandle(event.payload.task as Record<string, unknown> | undefined)
        const deviceWork = workByDeviceRef.current[address.deviceId]
        if (selection && deviceWork) {
          void commitDeviceWork(
            address.deviceId,
            withRuntimeTaskModelSelection(deviceWork, address, selection)
          )
        }
        if (selection && current && sameRuntimeAddress(current, address)) {
          const next = {
            ...current,
            runtimeHandle: { ...current.runtimeHandle, modelSelection: selection },
          }
          currentAddressRef.current = next
          setCurrentAddress(next)
        }
        if (running) {
          const previous = lifecycle.activeTurn(address)
          let turn = null
          if (event.name === 'response.created' || event.name === 'response.in_progress') {
            // Codex embeds the admitted task in data.task, before the work list catches up.
            const data = eventResult(event.payload)
            const executing = modelSelectionFromRuntimeHandle(asRecord(data.task)) ?? selection
            turn = {
              id: turnId,
              persistent: executing ? executing.options.reasoning === 'persistent' : undefined,
              reminderCategory: reminderCategory(asRecord(data.task)?.runtimeHandle),
            }
          }
          // Only a replacement can leave a receipt behind without a running-state change.
          if (turn?.id && turn.id !== previous?.id && pendingSignals?.isRunning(address))
            pendingSignals.changed(address, 'continuation', {
              kind: 'admitted',
              subtaskId: turn.id,
            })
          const started = lifecycle.executorStarted(address, turn)
          if (started) {
            clearMobileTaskOutcome(address)
            publishTaskLifecycle()
          } else if (
            previous !== lifecycle.activeTurn(address) &&
            sameRuntimeAddress(current, address)
          ) {
            refreshCurrentTurn()
          }
        }
        if (terminal) {
          recordMobileTaskOutcome(address, event.name)
          const changed = lifecycle.executorStopped(address)
          if (changed) publishTaskLifecycle()
          // Capture the finished turn's observation before the queue starts another turn.
          // Events carry only routing IDs. The selected address owns the workspace and grant.
          if (current && sameRuntimeAddress(current, address))
            void reloadTranscript(current).catch(readFailureRecorded)
          if (changed) onIdle?.(address)
        }
      }, reconcile ?? noListRefresh),
    [
      recoverTask,
      reconcile,
      pendingSignals,
      hasQueued,
      onIdle,
      onCommandExit,
      readEventScope,
      commitDeviceWork,
      currentAddressRef,
      lifecycle,
      publishTaskLifecycle,
      reloadTranscript,
      setCurrentAddress,
      stream,
      workByDeviceRef,
    ]
  )
}
