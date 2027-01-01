import { eventResult } from '../../../packages/chat-core/src/response-api-decoder'
import { isRuntimeTaskQueued } from '../../../packages/chat-core/src/runtime-sidebar'
import {
  isPendingRequestUserInputBlock,
  requestUserInputPayloadKey,
} from '../../../packages/chat-core/src/runtime-user-input'
import type { RuntimeTaskAddress, RuntimeTaskSummary } from '@/types/runtime'
import type { RuntimeStreamEvent } from './chatReducer'
import { record } from './mobileMessageFields'
import { normalizeBlock } from './mobileProcessingBlocks'
import { interactionId } from './pendingRuntime'

export type TaskReminder = { kind: 'completed' | 'failed' } | { kind: 'question'; id: string }

// Stand-in reports and project grants have their own owners and notification categories.
const otherOrigins = new Set([
  'stand_in_identity',
  'stand_in_task',
  'stand_in_coordinator',
  'stand_in_schedule',
  'connection_work',
  'dingtalk_work',
])

function otherOwner(handle: unknown) {
  const { origin, executionRequest } = record(handle)
  return (
    otherOrigins.has(String(record(origin).type)) ||
    record(origin).initiatedBy === 'stand_in' ||
    typeof record(record(executionRequest).standInReportTo).taskId === 'string'
  )
}

export function liveTaskReminder(
  address: RuntimeTaskAddress,
  event: RuntimeStreamEvent,
  listed?: RuntimeTaskSummary
): TaskReminder | undefined {
  if (
    address.projectSession ||
    address.issueExecution ||
    otherOwner(address.runtimeHandle) ||
    otherOwner(listed?.runtimeHandle) ||
    listed?.status === 'archived'
  )
    return
  const data = eventResult(event.payload)
  const task = record(data.task)
  if (otherOwner(task.runtimeHandle) || task.status === 'archived') return
  if (event.name === 'response.block.created') {
    const block = normalizeBlock('', data.block, Date.now())
    if (block?.type !== 'tool' || !isPendingRequestUserInputBlock(block)) return
    const key = requestUserInputPayloadKey(block.renderPayload)
    if (key) return { kind: 'question', id: interactionId(address, key) }
    return
  }
  const snapshot = data.task == null ? listed : task
  if (
    data.silent_exit === true ||
    snapshot?.interactionStatus ||
    snapshot?.goalStatus === 'active' ||
    snapshot?.supervisorCompletionPending === true ||
    record(snapshot?.executionState).phase === 'queued' ||
    (typeof snapshot?.status === 'string' && isRuntimeTaskQueued({ status: snapshot.status }))
  )
    return
  if (event.name.endsWith('.completed')) return { kind: 'completed' }
  if (event.name.endsWith('.failed') || event.name === 'error') return { kind: 'failed' }
}
