import { eventResult } from '../../../packages/chat-core/src/response-api-decoder'
import { isRuntimeTaskQueued } from '../../../packages/chat-core/src/runtime-sidebar'
import {
  isPendingRequestUserInputBlock,
  isRequestUserInputBlock,
  isSettledRequestUserInputBlock,
  requestUserInputPayloadKey,
} from '../../../packages/chat-core/src/runtime-user-input'
import type { RuntimeTaskAddress, RuntimeTaskSummary } from '@/types/runtime'
import type { RuntimeStreamEvent } from './chatReducer'
import { finiteNumber, idValue, record, transcriptEventIdentity } from './mobileMessageFields'
import { normalizeBlock } from './mobileProcessingBlocks'
import { interactionId, isIssueTaskOrigin } from './pendingRuntime'

type ResultKind = 'completed' | 'failed'
type DeferredResult = {
  kind: ResultKind
  goal: boolean
  observedGoal?: ReminderGoal
  supervisor: boolean
  revision?: bigint
  threadId?: string
  turnId?: string
  subtaskId?: string
}

export type TaskReminder =
  | { kind: ResultKind; deferred?: DeferredResult }
  | { kind: 'question'; id: string; expiresAtUnixMs?: number }
  | { kind: 'settled'; id: string }
  | { kind: 'cancelled' }
  | { kind: 'update'; event: RuntimeStreamEvent }

// Stand-in reports and project questions have their own notification categories.
const otherOrigins = new Set([
  'stand_in_identity',
  'stand_in_task',
  'stand_in_coordinator',
  'stand_in_schedule',
  'connection_work',
  'dingtalk_work',
])

export type ReminderCategory = 'stand_in' | 'project'
export type ReminderGoal = {
  active: boolean
  updatedAt?: number
  eventSeq?: number
  turnId?: string
  threadId?: string
}

const inactiveGoals = new Set(['complete', 'blocked', 'paused', 'usageLimited', 'budgetLimited'])

export function reminderGoal(
  event: RuntimeStreamEvent,
  previous?: ReminderGoal
): ReminderGoal | undefined {
  const data = eventResult(event.payload)
  const goal = record(data.goal)
  // Clears have no Goal clock. Keep the last timestamp and use executor order
  // for same-second changes. Nanosecond sequences can round to a tie in JS.
  const updatedAt = finiteNumber(goal.updatedAt) ?? previous?.updatedAt
  const eventSeq = finiteNumber(event.payload.eventSeq) ?? previous?.eventSeq
  if (
    (previous?.updatedAt != null && updatedAt != null && updatedAt < previous.updatedAt) ||
    (previous?.eventSeq != null && eventSeq != null && eventSeq < previous.eventSeq)
  )
    return
  const turnId = idValue(data.turn_id)
  const threadId = idValue(data.thread_id)
  if (event.name === 'runtime.goal.cleared' || data.goal === null)
    return { active: false, updatedAt, eventSeq, turnId, threadId }
  if (
    typeof goal.status !== 'string' ||
    (goal.status !== 'active' && !inactiveGoals.has(goal.status))
  )
    return
  if (threadId && goal.threadId && goal.threadId !== threadId) return
  return {
    active: goal.status === 'active',
    updatedAt,
    eventSeq,
    turnId,
    threadId: threadId ?? idValue(goal.threadId),
  }
}

export function reminderCategory(handle: unknown): ReminderCategory | undefined {
  const { origin, executionRequest } = record(handle)
  if (
    otherOrigins.has(String(record(origin).type)) ||
    record(origin).initiatedBy === 'stand_in' ||
    typeof record(record(executionRequest).standInReportTo).taskId === 'string'
  )
    return 'stand_in'
  if (isIssueTaskOrigin(record(origin).type)) return 'project'
}

function revision(value: unknown) {
  return typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value) : undefined
}

function queued(task: Record<string, unknown>) {
  return (
    record(task.executionState).phase === 'queued' ||
    (typeof task.status === 'string' && isRuntimeTaskQueued({ status: task.status }))
  )
}

function questionReminder(
  address: RuntimeTaskAddress,
  data: Record<string, unknown>,
  updated: boolean
): TaskReminder | undefined {
  // Approvals and MCP forms settle through a partial tool update without a block.
  const patch = updated ? record(data.updates) : undefined
  const renderPayload = patch?.renderPayload ?? patch?.render_payload
  const source =
    renderPayload == null
      ? data.block
      : { id: data.blockId ?? data.block_id, type: 'tool', status: patch?.status, renderPayload }
  const block = normalizeBlock('', source, Date.now())
  if (block?.type !== 'tool' || !isRequestUserInputBlock(block)) return
  const key = requestUserInputPayloadKey(block.renderPayload)
  if (!key) return
  const id = interactionId(address, key)
  if (updated) {
    if (isSettledRequestUserInputBlock(block)) return { kind: 'settled', id }
    return
  }
  if (!isPendingRequestUserInputBlock(block)) return
  return {
    kind: 'question',
    id,
    expiresAtUnixMs: finiteNumber(block.renderPayload.expiresAtUnixMs),
  }
}

export function liveTaskReminder(
  address: RuntimeTaskAddress,
  event: RuntimeStreamEvent,
  listed?: RuntimeTaskSummary,
  admitted?: { reminderCategory?: ReminderCategory; goal?: ReminderGoal }
): TaskReminder | undefined {
  const data = eventResult(event.payload)
  const task = record(data.task)
  const updated = event.name === 'response.block.updated'
  const question = event.name === 'response.block.created' || updated
  const excluded = (category?: ReminderCategory) =>
    category === 'stand_in' || (question && category === 'project')
  if (
    address.projectSession ||
    address.issueExecution ||
    excluded(admitted?.reminderCategory) ||
    excluded(reminderCategory(address.runtimeHandle)) ||
    excluded(reminderCategory(listed?.runtimeHandle)) ||
    excluded(reminderCategory(task.runtimeHandle)) ||
    listed?.status === 'archived' ||
    task.status === 'archived'
  )
    return
  if (question) return questionReminder(address, data, updated)
  const snapshot = data.task == null ? record(listed) : task
  if (data.silent_exit === true || snapshot.interactionStatus || queued(snapshot)) return
  const kind = event.name.endsWith('.completed')
    ? 'completed'
    : event.name.endsWith('.failed') || event.name === 'error'
      ? 'failed'
      : undefined
  if (!kind) return
  const latest = admitted?.goal
  const turnId = idValue(data.turnId) ?? idValue(record(task.executionState).latestTurnId)
  const threadId = idValue(snapshot.threadId) ?? idValue(data.thread_id)
  const observed =
    latest &&
    (!latest.turnId || !turnId || latest.turnId === turnId) &&
    (!latest.threadId || !threadId || latest.threadId === threadId)
      ? latest
      : undefined
  // Claude and ACP can publish the final Goal before the result without a new task snapshot.
  const goal =
    'goalStatus' in task
      ? task.goalStatus === 'active'
      : (observed?.active ?? snapshot.goalStatus === 'active')
  const supervisor = snapshot.supervisorCompletionPending === true
  if (!goal && !supervisor) return { kind }
  const identity = transcriptEventIdentity(event.payload, data)
  return {
    kind,
    deferred: {
      kind,
      goal,
      observedGoal: observed,
      supervisor,
      revision: revision(snapshot.snapshotRevision),
      threadId: identity?.threadId ?? threadId ?? observed?.threadId,
      turnId: turnId ?? observed?.turnId,
      subtaskId: identity?.subtaskId,
    },
  }
}

function updateSnapshot(pending: DeferredResult, task: Record<string, unknown>) {
  if (pending.threadId && task.threadId && task.threadId !== pending.threadId) return
  const state = record(task.executionState)
  const next = revision(task.snapshotRevision)
  if (
    (pending.revision != null && (next == null || next <= pending.revision)) ||
    (pending.turnId && state.latestTurnId && state.latestTurnId !== pending.turnId) ||
    (task.goalStatus != null &&
      task.goalStatus !== 'active' &&
      (typeof task.goalStatus !== 'string' || !inactiveGoals.has(task.goalStatus))) ||
    ((pending.supervisor || 'supervisorCompletionPending' in task) &&
      typeof task.supervisorCompletionPending !== 'boolean')
  )
    return
  if (
    task.status === 'archived' ||
    task.running === true ||
    task.interactionStatus ||
    (state.phase && state.phase !== 'idle') ||
    state.outcome === 'cancelled' ||
    queued(task) ||
    reminderCategory(task.runtimeHandle) === 'stand_in'
  )
    return 'cancelled'
  pending.revision = next
  if (typeof task.supervisorCompletionPending === 'boolean')
    pending.supervisor = task.supervisorCompletionPending
  if ('goalStatus' in task) pending.goal = task.goalStatus === 'active'
  return pending.goal || pending.supervisor ? 'waiting' : pending.kind
}

// A supervisor event uses its own synthetic subtask ID. Match the executor snapshot instead.
function updateResult(pending: DeferredResult, event: RuntimeStreamEvent) {
  const data = eventResult(event.payload)
  const identity = transcriptEventIdentity(event.payload, data)
  if (
    !identity ||
    (pending.threadId && identity.threadId && identity.threadId !== pending.threadId)
  )
    return
  if (event.name === 'runtime.supervisor.updated') return updateSnapshot(pending, record(data.task))
  if (pending.subtaskId && identity.subtaskId && identity.subtaskId !== pending.subtaskId) return
  const goal = reminderGoal(event, pending.observedGoal)
  if (
    !goal ||
    (pending.turnId && goal.turnId && goal.turnId !== pending.turnId) ||
    (pending.threadId && goal.threadId && goal.threadId !== pending.threadId)
  )
    return
  pending.goal = goal.active
  pending.observedGoal = goal
  return pending.goal || pending.supervisor ? 'waiting' : pending.kind
}

type QuestionTurn = {
  version: number
  cancelled: boolean
  entries: Map<string, { answered: boolean }>
}
type Delivery = { kind: ResultKind | 'question'; valid?: () => boolean; failed?: () => void }

// Per account and device. Only live questions and results awaiting a final event need storage.
export class TaskReminderReceipts {
  private version = 0
  private readonly questions = new Map<string, QuestionTurn>()
  private readonly deferred = new Map<string, { version: number; result: DeferredResult }>()

  // Match only receipts that predate the read, including when a task ID is reused.
  observeList(deliver: (taskId: string, kind: ResultKind) => void) {
    if (!this.questions.size && !this.deferred.size) return
    const version = this.version
    return {
      matches: (key: string) => {
        const tracked = this.questions.get(key) ?? this.deferred.get(key)
        return tracked !== undefined && tracked.version <= version
      },
      accept: (task: RuntimeTaskSummary) => {
        const key = task.taskId
        if (!task.running && this.questions.has(key))
          this.terminal(key, task.executionState?.outcome === 'cancelled')
        const pending = this.deferred.get(key)
        if (!pending) return
        const kind = updateSnapshot(pending.result, record(task))
        if (!kind || kind === 'waiting') return
        this.deferred.delete(key)
        if (kind !== 'cancelled') deliver(key, kind)
      },
    }
  }

  runningChanged(key: string, running: boolean) {
    if (running) this.deferred.delete(key)
    else this.questions.delete(key)
  }

  terminal(key: string, cancelled: boolean) {
    const turn = this.questions.get(key)
    if (turn && cancelled) turn.cancelled = true
    this.questions.delete(key)
    if (cancelled) this.deferred.delete(key)
  }

  private turn(key: string) {
    let turn = this.questions.get(key)
    if (!turn) {
      turn = { version: this.version, cancelled: false, entries: new Map() }
      this.questions.set(key, turn)
    }
    return turn
  }

  answered(key: string, id: string) {
    const turn = this.turn(key)
    turn.version = ++this.version
    const { entries } = turn
    const receipt = entries.get(id)
    if (receipt) receipt.answered = true
    else entries.set(id, { answered: true })
  }

  receive(key: string, reminder: TaskReminder): Delivery | undefined {
    if (reminder.kind === 'cancelled') return
    if (reminder.kind === 'settled') {
      this.answered(key, reminder.id)
      return
    }
    if (reminder.kind === 'update') {
      const pending = this.deferred.get(key)
      if (!pending) return
      const kind = updateResult(pending.result, reminder.event)
      if (kind === 'waiting') {
        pending.version = ++this.version
        return
      }
      if (!kind) return
      this.deferred.delete(key)
      if (kind !== 'cancelled') return { kind }
      return
    }
    if (reminder.kind === 'question') {
      const turn = this.turn(key)
      if (turn.entries.has(reminder.id)) return
      turn.version = ++this.version
      const receipt = { answered: false }
      turn.entries.set(reminder.id, receipt)
      return {
        kind: reminder.kind,
        valid: () =>
          !receipt.answered &&
          !turn.cancelled &&
          (reminder.expiresAtUnixMs == null || Date.now() < reminder.expiresAtUnixMs),
        failed: () => {
          if (!receipt.answered) turn.entries.delete(reminder.id)
        },
      }
    }
    if (reminder.deferred)
      this.deferred.set(key, { version: ++this.version, result: reminder.deferred })
    else return { kind: reminder.kind }
  }
}
