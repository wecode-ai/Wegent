import { isOtherRuntimeTurn } from '../../../packages/chat-core/src/conversation-queue'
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
  | { kind: ResultKind; subtaskId?: string; deferred?: DeferredResult }
  | { kind: 'question'; id: string; subtaskId?: string; expiresAtUnixMs?: number }
  | { kind: 'settled'; id: string; subtaskId?: string }
  | { kind: 'cancelled'; subtaskId?: string }
  | { kind: 'admitted'; subtaskId: string }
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
  updated: boolean,
  subtaskId?: string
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
    if (isSettledRequestUserInputBlock(block)) return { kind: 'settled', id, subtaskId }
    return
  }
  if (!isPendingRequestUserInputBlock(block)) return
  return {
    kind: 'question',
    id,
    subtaskId,
    expiresAtUnixMs: finiteNumber(block.renderPayload.expiresAtUnixMs),
  }
}

// Codex sends the exit on data. Claude uses the nested response.
function waitingExit(data: Record<string, unknown>) {
  const response = record(data.response)
  return (
    data.silent_exit === true ||
    data.silent_exit_reason === 'waiting_for_user_input' ||
    response.silent_exit === true ||
    response.silent_exit_reason === 'waiting_for_user_input'
  )
}

// Result filters (for example a queued follow-up) do not imply unresolved input.
export function terminalWaitsForInput(event: RuntimeStreamEvent) {
  if (!event.name.endsWith('.completed')) return false
  const data = eventResult(event.payload)
  const task = record(data.task)
  return (
    task.status !== 'archived' &&
    (waitingExit(data) ||
      task.interactionStatus === 'waitingForUserInput' ||
      task.interactionStatus === 'awaitingUserReply')
  )
}

export function liveTaskReminder(
  address: RuntimeTaskAddress,
  event: RuntimeStreamEvent,
  listed?: RuntimeTaskSummary,
  admitted?: { reminderCategory?: ReminderCategory; goal?: ReminderGoal; subtaskId?: string }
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
  if (question) return questionReminder(address, data, updated, admitted?.subtaskId)
  const snapshot = data.task == null ? record(listed) : task
  if (waitingExit(data) || snapshot.interactionStatus || queued(snapshot)) return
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
  if (!goal && !supervisor) return { kind, subtaskId: admitted?.subtaskId }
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
  if (pending.revision != null && (next == null || next <= pending.revision)) return
  // A newer running snapshot supersedes the result even if the turn ID has changed.
  if (task.running === true) return 'cancelled'
  if (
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

type QuestionReceipt = { answered: boolean; retryVersion?: number }
type QuestionTurn = {
  version: number
  clearedThrough?: number
  subtaskId?: string
  idle: boolean
  inFlight: number
  entries: Map<string, QuestionReceipt>
}
type PendingResult = { version: number; subtaskId?: string; deferred?: DeferredResult }
type Delivery = {
  kind: ResultKind | 'question'
  valid: () => boolean
  finish: () => void
  failed?: () => void
}

type Slot<T> = { key: string; value: T; index: number }

// The decoder supplies distinct IDs. Coalesce consecutive slots in either order
// so a gap at the front of a list never shifts the remaining receipts.
class ListedSlots {
  private start = 0
  private end = -1
  private count = 0
  private readonly ranges = new Map<number, number>()

  add(index: number) {
    this.count++
    if (index === this.end + 1) this.end = index
    else if (index === this.start - 1) this.start = index
    else {
      if (this.start <= this.end) this.flush()
      this.start = this.end = index
    }
  }

  // An out-of-order run can bridge two earlier runs. Index both endpoints.
  private flush() {
    const left = this.ranges.get(this.start - 1)
    const right = this.ranges.get(this.end + 1)
    if (left !== undefined) {
      this.ranges.delete(this.start - 1)
      this.start = left
    }
    if (right !== undefined) {
      this.ranges.delete(this.end + 1)
      this.end = right
    }
    this.ranges.set(this.start, this.end)
    this.ranges.set(this.end, this.start)
  }

  missing(slots: readonly { key: string }[]) {
    if (this.count === slots.length) return []
    if (slots.length - this.count > this.count) return
    this.flush()
    const missing: string[] = []
    for (let i = 0; i < slots.length;) {
      const end = this.ranges.get(i)
      if (end === undefined) missing.push(slots[i++].key)
      else i = end + 1
    }
    return missing
  }
}

// Keep slot numbers stable during reads. Only a committed removal can move
// the last slot into a hole.
class ReceiptIndex<T extends { version: number }> {
  private byKey = new Map<string, Slot<T>>()
  private slots: Slot<T>[] = []

  get size() {
    return this.slots.length
  }

  get(key: string) {
    return this.byKey.get(key)?.value
  }

  set(key: string, value: T) {
    const existing = this.byKey.get(key)
    if (existing) {
      existing.value = value
      return
    }
    const slot = { key, value, index: this.size }
    this.slots.push(slot)
    this.byKey.set(key, slot)
  }

  delete(key: string) {
    const slot = this.byKey.get(key)
    if (!slot) return
    this.byKey.delete(key)
    const last = this.slots.pop()!
    if (last !== slot) {
      last.index = slot.index
      this.slots[last.index] = last
    }
  }

  observe(version: number) {
    const matches = new ListedSlots()
    let missing: string[] | undefined
    return {
      listed: (key: string) => {
        const slot = this.byKey.get(key)
        if (!slot) return false
        matches.add(slot.index)
        return true
      },
      complete: () => {
        // A task may be removed or reused between decoding and publication.
        missing = matches.missing(this.slots)
      },
      retain: (candidates: ReadonlySet<string>) => {
        if (missing) {
          for (const key of missing) {
            const value = this.get(key)
            if (value && value.version <= version && !candidates.has(key)) this.delete(key)
          }
          return
        }
        // For large removals prefer the survivors, including live changes
        // recorded by the work cursor while the request was pending.
        if (candidates.size < this.size) {
          const next = new ReceiptIndex<T>()
          for (const key of candidates) {
            const value = this.get(key)
            if (value) next.set(key, value)
          }
          this.byKey = next.byKey
          this.slots = next.slots
          return
        }
        for (const key of this.byKey.keys()) if (!candidates.has(key)) this.delete(key)
      },
    }
  }
}

// Per account and device. Retain live questions and results only through delivery.
export class TaskReminderReceipts {
  private version = 0
  private readonly questions = new ReceiptIndex<QuestionTurn>()
  private readonly results = new ReceiptIndex<PendingResult>()

  constructor(private readonly changed: (key: string) => void) {}

  private advance(key: string) {
    this.changed(key)
    return ++this.version
  }

  // Match only receipts that predate the read, including when a task ID is reused.
  observeList(deliver: (taskId: string, kind: ResultKind, subtaskId?: string) => void) {
    if (!this.questions.size && !this.results.size) return
    const version = this.version
    const questions = this.questions.observe(version)
    const results = this.results.observe(version)
    return {
      listed: (key: string) => {
        const question = questions.listed(key)
        return results.listed(key) || question
      },
      complete: () => {
        questions.complete()
        results.complete()
      },
      retain: (candidates: ReadonlySet<string>) => {
        questions.retain(candidates)
        results.retain(candidates)
      },
      accept: (task: RuntimeTaskSummary) => {
        const key = task.taskId
        const result = this.results.get(key)
        const tracked = result ?? this.questions.get(key)
        if (!tracked || tracked.version > version) return
        const pending = result?.deferred
        const kind = pending && updateSnapshot(pending, record(task))
        if (pending && !kind) return
        if (
          task.status === 'archived' ||
          (!task.running && task.executionState?.outcome === 'cancelled')
        )
          return this.cancel(key)
        if (task.interactionStatus === null) {
          // Replayed blocks from the same run must still match the original IDs.
          const turn = this.questions.get(key)
          if (turn && task.running) turn.clearedThrough = turn.version
          else this.questions.delete(key)
        }
        if (task.running) return this.runningChanged(key, true)
        this.endQuestions(key, true)
        if (!kind || kind === 'waiting') return
        this.results.delete(key)
        if (kind !== 'cancelled') deliver(key, kind, pending?.subtaskId)
      },
    }
  }

  runningChanged(key: string, running: boolean) {
    if (!running) return this.endQuestions(key, true)
    this.results.delete(key)
    if (this.questions.get(key)?.idle) this.questions.delete(key)
  }

  cancel(key: string, subtaskId?: string) {
    if (!isOtherRuntimeTurn(this.results.get(key)?.subtaskId, subtaskId)) this.results.delete(key)
    this.endQuestions(key, false, subtaskId)
  }

  endQuestions(key: string, waiting: boolean, subtaskId?: string) {
    const turn = this.questions.get(key)
    if (!turn || isOtherRuntimeTurn(turn.subtaskId, subtaskId)) return
    // Keep a waiting question reachable by its answer until the last check finishes.
    if (!turn.inFlight || !waiting) this.questions.delete(key)
    else if (!turn.idle) {
      turn.idle = true
      turn.version = this.advance(key)
    }
  }

  private turn(key: string, subtaskId?: string) {
    let turn = this.questions.get(key)
    if (!turn || isOtherRuntimeTurn(turn.subtaskId, subtaskId)) {
      turn = { version: this.version, idle: false, inFlight: 0, entries: new Map(), subtaskId }
      this.questions.set(key, turn)
    } else turn.subtaskId ??= subtaskId
    return turn
  }

  answered(key: string, id: string, running: boolean, subtaskId?: string) {
    // A list-only run has no active subtask to reject late answers upstream.
    const turn = this.questions.get(key) ?? (running ? this.turn(key, subtaskId) : undefined)
    if (!turn || isOtherRuntimeTurn(turn.subtaskId, subtaskId)) return
    const receipt = turn.entries.get(id)
    if (receipt) receipt.answered = true
    else if (running) turn.entries.set(id, { answered: true })
    else return
    turn.version = this.advance(key)
  }

  private result(key: string, kind: ResultKind, subtaskId?: string): Delivery {
    const token = { version: this.advance(key), subtaskId }
    this.results.set(key, token)
    const valid = () => this.results.get(key) === token
    return {
      kind,
      valid,
      finish: () => {
        if (valid()) this.results.delete(key)
      },
    }
  }

  receive(
    key: string,
    reminder: Exclude<TaskReminder, { kind: 'settled' | 'cancelled' }>
  ): Delivery | undefined {
    if (reminder.kind === 'admitted') {
      if (isOtherRuntimeTurn(this.questions.get(key)?.subtaskId, reminder.subtaskId))
        this.questions.delete(key)
      return
    }
    if (reminder.kind === 'update') {
      const pending = this.results.get(key)
      if (!pending?.deferred) return
      const kind = updateResult(pending.deferred, reminder.event)
      if (kind === 'waiting') {
        pending.version = this.advance(key)
        return
      }
      if (!kind) return
      this.results.delete(key)
      if (kind !== 'cancelled') return this.result(key, kind, pending.subtaskId)
      return
    }
    if (reminder.kind === 'question') {
      const turn = this.turn(key, reminder.subtaskId)
      // A list can clear the question after a failed attempt but before its replay.
      const previous = turn.entries.get(reminder.id)
      if (
        previous &&
        (previous.answered ||
          previous.retryVersion === undefined ||
          previous.retryVersion <= (turn.clearedThrough ?? 0))
      )
        return
      const version = this.advance(key)
      turn.version = version
      const receipt: QuestionReceipt = { answered: false }
      const pending = () => !receipt.answered && version > (turn.clearedThrough ?? 0)
      turn.entries.set(reminder.id, receipt)
      turn.inFlight++
      return {
        kind: reminder.kind,
        valid: () =>
          pending() &&
          this.questions.get(key) === turn &&
          (reminder.expiresAtUnixMs == null || Date.now() < reminder.expiresAtUnixMs),
        finish: () => {
          turn.inFlight--
          if (turn.idle && !turn.inFlight && this.questions.get(key) === turn)
            this.questions.delete(key)
        },
        failed: () => {
          if (pending()) receipt.retryVersion = version
        },
      }
    }
    if (reminder.deferred)
      this.results.set(key, {
        version: this.advance(key),
        subtaskId: reminder.deferred.subtaskId,
        deferred: reminder.deferred,
      })
    else return this.result(key, reminder.kind, reminder.subtaskId)
  }
}
