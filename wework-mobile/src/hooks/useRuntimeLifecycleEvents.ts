import { useEffect, useReducer, type RefObject } from 'react'
import {
  asRecord,
  eventBase,
  eventResult,
} from '../../../packages/chat-core/src/response-api-decoder'
import { modelSelectionFromRuntimeHandle } from '../../../packages/chat-core/src/runtime-model-selection'
import {
  isRunningRuntimeEvent,
  isTerminalRuntimeEvent,
  runtimeTaskKey,
  type RuntimeTaskLifecycleProjection,
} from '@/domain/runtimeTaskLifecycle'
import { withRuntimeTaskModelSelection } from '@/domain/work'
import type { RuntimeStream } from '@/services/runtimeStream'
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
  onIdle?: (address: RuntimeTaskAddress) => void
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
  onIdle,
  stream,
  lifecycle,
  currentAddressRef,
  workByDeviceRef,
  setCurrentAddress,
  commitDeviceWork,
  publishTaskLifecycle,
  reloadTranscript,
}: RuntimeLifecycleEventsOptions) {
  // A turn can arrive after optimistic send already marked the task running.
  // Refresh only the current composer without rebuilding the conversation list.
  const [, refreshCurrentTurn] = useReducer((version: number) => version + 1, 0)
  useEffect(
    () =>
      stream.subscribeLifecycle((address, event) => {
        const terminal = isTerminalRuntimeEvent(event.name)
        if (terminal && lifecycle.isOtherTurn(address, eventBase(event.payload).subtaskId?.trim()))
          return
        if (event.name === 'runtime.work.changed') {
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
        const current = currentAddressRef.current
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
        if (isRunningRuntimeEvent(event.name)) {
          const key = runtimeTaskKey(address)
          const previous = lifecycle.activeTurn(key)
          let turn = null
          if (event.name === 'response.created' || event.name === 'response.in_progress') {
            // Codex embeds the admitted task in data.task, before the work list catches up.
            const data = eventResult(event.payload)
            const executing = modelSelectionFromRuntimeHandle(asRecord(data.task)) ?? selection
            turn = {
              id: eventBase(event.payload, data).subtaskId?.trim() || undefined,
              persistent: executing ? executing.options.reasoning === 'persistent' : undefined,
            }
          }
          const started = lifecycle.executorStarted(address, turn)
          if (started) {
            clearMobileTaskOutcome(address)
            publishTaskLifecycle()
          } else if (
            previous !== lifecycle.activeTurn(key) &&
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
      }, noListRefresh),
    [
      onIdle,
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
