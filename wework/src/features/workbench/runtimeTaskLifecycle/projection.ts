import type { RuntimeTaskAddress } from '@wegent/chat-core/runtime'
import type { RuntimeTaskSummary } from '@wegent/chat-core/runtime-task-api-types'
import type { RuntimePaneTranscript } from '@wegent/chat-core/runtime-transcript-page'
import type { RuntimeTaskLifecycleSnapshot } from './types'

export function emptyRuntimeTaskSummary(
  address: RuntimeTaskAddress,
  runtime: RuntimeTaskSummary['runtime']
): RuntimeTaskSummary {
  return {
    taskId: address.taskId,
    threadId: address.threadId,
    workspacePath: address.workspacePath ?? '',
    title: address.taskId,
    runtime,
    runtimeHandle: address.runtimeHandle,
  }
}

export function runtimeStartupFailure(task?: RuntimeTaskSummary | null) {
  const failure = task?.runtimeHandle?.startupFailure
  if (!failure || typeof failure !== 'object' || !('clientUserMessageId' in failure)) return null
  if (typeof failure.clientUserMessageId !== 'string' || !failure.clientUserMessageId) return null
  return {
    clientUserMessageId: failure.clientUserMessageId,
    code: 'code' in failure ? failure.code : null,
  }
}

export function isStartupFailureFor(task: RuntimeTaskSummary | null, messageId?: string): boolean {
  return !!messageId && runtimeStartupFailure(task)?.clientUserMessageId === messageId
}

export function summarizeRuntimeTaskExecution(task: RuntimeTaskSummary | null) {
  if (!task) return null
  return {
    taskId: task.taskId,
    executionState: task.executionState ?? null,
    status: task.status ?? null,
    running: task.running ?? null,
    threadStatus: task.threadStatus ?? null,
    turnStatus: task.turnStatus ?? null,
    completedAt: task.completedAt ?? null,
    updatedAt: task.updatedAt ?? null,
    goalStatus: task.goalStatus ?? null,
    goalExecutionStatus: task.goalExecutionStatus ?? null,
  }
}

export type RuntimeTaskBoardState = 'attention' | 'queued' | 'active' | 'completed'

export { projectRuntimePaneTranscript } from '@wegent/chat-core/runtime-transcript-page'
export function isRuntimePaneTranscriptConfirmedIdle(transcript: RuntimePaneTranscript): boolean {
  if (transcript.running !== false) return false
  return !transcript.turns.some(turn => isRuntimeTurnRunningStatus(turn.status))
}

export function runtimeTaskBoardState(task: RuntimeTaskSummary): RuntimeTaskBoardState {
  const normalizedTask = normalizeRuntimeTaskSummary(task)
  const status = normalizedTask.status?.trim().toLowerCase()
  const turnStatus = normalizedTask.turnStatus?.trim().toLowerCase()
  if (
    status === 'failed' ||
    status === 'error' ||
    status === 'cancelled' ||
    status === 'canceled' ||
    turnStatus === 'failed' ||
    turnStatus === 'interrupted'
  ) {
    return 'attention'
  }
  if (
    normalizedTask.running === true ||
    isRuntimeTaskConfirmedActive(normalizedTask) ||
    isRuntimeTaskOptimisticallyActive(normalizedTask)
  ) {
    return 'active'
  }
  if (isRuntimeTaskQueued(normalizedTask)) return 'queued'
  if (isRuntimeTaskAuthoritativeCompletion(normalizedTask)) return 'completed'
  return 'attention'
}

export function normalizeRuntimeTaskSummary(task: RuntimeTaskSummary): RuntimeTaskSummary {
  if (task.executionState) return task
  if (!isRuntimeTaskAuthoritativeCompletion(task)) return task

  const status = task.status?.trim().toLowerCase()
  const turnStatus = task.turnStatus?.trim().toLowerCase()
  const settledStatus =
    status === 'failed' || status === 'error' || turnStatus === 'failed'
      ? 'failed'
      : status === 'cancelled' || status === 'canceled' || turnStatus === 'interrupted'
        ? 'cancelled'
        : status === 'archived'
          ? 'archived'
          : 'done'
  const settledTurnStatus =
    turnStatus === 'failed' || turnStatus === 'interrupted' ? task.turnStatus : 'completed'

  if (
    task.status === settledStatus &&
    task.turnStatus === settledTurnStatus &&
    task.optimistic !== true
  ) {
    return task
  }

  const canonicalTask = { ...task }
  delete canonicalTask.optimistic
  return {
    ...canonicalTask,
    status: settledStatus,
    turnStatus: settledTurnStatus,
  }
}

export function runtimeTaskReconciliationSnapshot(task: RuntimeTaskSummary): {
  runtimeStatus: string
  running: boolean
  turnStatus: string | null
} {
  const canonical = normalizeRuntimeTaskSummary(task)
  return {
    runtimeStatus: canonical.status ?? '',
    running: isRuntimeTaskConfirmedActive(canonical),
    turnStatus: canonical.turnStatus ?? null,
  }
}

export function advancesHandoffSegment(
  current: RuntimeTaskSummary | null,
  candidate: RuntimeTaskSummary
): boolean {
  return Boolean(
    candidate.activeSegmentId &&
    candidate.activeSegmentId !== current?.activeSegmentId &&
    (candidate.handoffCount ?? 0) > (current?.handoffCount ?? 0) &&
    compareRuntimeTaskSnapshotFreshness(candidate, current) > 0
  )
}

export function shouldReplaceRuntimeTaskProjection(
  currentTask: RuntimeTaskSummary,
  candidateTask: RuntimeTaskSummary,
  hasPendingSend = false
): boolean {
  const current = normalizeRuntimeTaskSummary(currentTask)
  const candidate = normalizeRuntimeTaskSummary(candidateTask)
  if (advancesHandoffSegment(current, candidate)) return true
  if (
    current.activeSegmentId &&
    current.activeSegmentId !== candidate.activeSegmentId &&
    compareRuntimeTaskSnapshotFreshness(candidate, current) < 0
  )
    return false
  if (current.executionState || candidate.executionState) {
    if (!candidate.executionState) return false
    if (!current.executionState) return true
    return BigInt(candidate.executionState.revision) > BigInt(current.executionState.revision)
  }
  if (current.cachedProjection !== candidate.cachedProjection) {
    return current.cachedProjection === true
  }
  const currentCompleted = isRuntimeTaskAuthoritativeCompletion(current)
  const candidateCompleted = isRuntimeTaskAuthoritativeCompletion(candidate)

  if (currentCompleted !== candidateCompleted) {
    const currentTurnId = current.runtimeHandle?.lastTurnId
    const candidateTurnId = candidate.runtimeHandle?.lastTurnId
    // A delayed start snapshot cannot revive the same completed provider turn.
    // Turn identity is authoritative even when native timestamps lose precision.
    if (currentCompleted && currentTurnId && currentTurnId === candidateTurnId && !hasPendingSend)
      return false
    if (candidateCompleted) {
      if (!isRuntimeTaskExecutionRunning(current)) return true
      // Completion belongs to its turn, not to a later metadata refresh.
      // Native completion timestamps may have only second precision.
      const completedAt = runtimeTaskTimestamp(candidate.completedAt)
      const currentTime = runtimeTaskProjectionTime(current)
      return completedAt === 0 || Math.floor(completedAt / 1000) >= Math.floor(currentTime / 1000)
    }
    if (!isRuntimeTaskConfirmedActive(candidate)) return false
    const candidateTime = runtimeTaskProjectionTime(candidate)
    // Native completion can be second-precision while the accepted start is milliseconds.
    return candidateTime === 0 || candidateTime > runtimeTaskProjectionTime(current)
  }

  if (current.optimistic === true && candidate.optimistic !== true) {
    return !(
      isRuntimeTaskOptimisticallyActive(current) &&
      candidate.running === false &&
      !isRuntimeTaskQueued(candidate)
    )
  }
  if (current.optimistic !== true && candidate.optimistic === true) return false

  const currentTime = runtimeTaskProjectionTime(current)
  const candidateTime = runtimeTaskProjectionTime(candidate)
  if (candidateTime !== currentTime) return candidateTime > currentTime

  return true
}

export interface RuntimeTaskSnapshotFreshness {
  snapshotRevision?: string | null
  executionState?: { revision?: string | null } | null
  threadId?: string | null
  runtimeHandle?: Record<string, unknown> | null
  updatedAt?: string | number | null
  completedAt?: string | number | null
  createdAt?: string | number | null
  optimistic?: boolean
  cachedProjection?: boolean
}

function parseNumericRevision(value: string | null | undefined): bigint | null {
  return value && /^\d+$/.test(value) ? BigInt(value) : null
}

function activeThreadIdOfSnapshot(snapshot: RuntimeTaskSnapshotFreshness): string | null {
  const direct = typeof snapshot.threadId === 'string' ? snapshot.threadId.trim() : ''
  if (direct) return direct
  const handle = snapshot.runtimeHandle
  for (const value of [handle?.threadId, handle?.thread_id]) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

// The executor omits the top-level id after an interrupted handoff but emits
// an explicit null in the handle. An ordinary initial binding has no segment.
export function hasDetachedThread(task: Partial<RuntimeTaskSummary>): boolean {
  return Boolean(
    task.activeSegmentId &&
    (task.handoffCount ?? 0) > 0 &&
    !task.threadId &&
    (task.threadId === null || task.runtimeHandle?.threadId === null)
  )
}

/** A task can keep its id while handing off to another native thread. */
export function acceptsRuntimeTaskSidebarState(
  target: RuntimeTaskSummary,
  source: RuntimeTaskSummary
): boolean {
  if (target.activeSegmentId && target.activeSegmentId !== source.activeSegmentId) return false
  const thread = activeThreadIdOfSnapshot(target)
  if (!thread && hasDetachedThread(target)) return !activeThreadIdOfSnapshot(source)
  return !thread || thread === activeThreadIdOfSnapshot(source)
}

/** Point reads can omit sidebar ranks. Only inherit them within the same native thread. */
export function mergeRuntimeTaskPointSnapshot(
  current: RuntimeTaskSummary,
  updates: Partial<RuntimeTaskSummary>
): RuntimeTaskSummary {
  const merged = { ...current, ...updates }
  // Resolving an initially unbound task is not a handoff.
  const segmentChanged =
    updates.activeSegmentId &&
    current.activeSegmentId !== updates.activeSegmentId &&
    (current.activeSegmentId || (updates.handoffCount ?? 0) > (current.handoffCount ?? 0))
  const detached = hasDetachedThread(updates)
  if (detached || segmentChanged) {
    merged.threadId = updates.threadId ?? null
    merged.runtimeHandle = updates.runtimeHandle
  }
  const nextThread = (updates.threadId || updates.runtimeHandle) && activeThreadIdOfSnapshot(merged)
  const previousThread = nextThread && activeThreadIdOfSnapshot(current)
  if (detached || segmentChanged || (previousThread && nextThread !== previousThread)) {
    merged.pinned = updates.pinned
    merged.pinnedOrder = updates.pinned ? updates.pinnedOrder : undefined
    merged.sidebarOrder = updates.sidebarOrder
  }
  return merged
}

/** A full list can bind another native thread without advancing the execution revision. */
export function mergeRuntimeTaskListMetadata(
  current: RuntimeTaskSummary,
  candidate: RuntimeTaskSummary
): RuntimeTaskSummary {
  const merged = mergeRuntimeTaskSnapshotMetadata(current, candidate)
  if (merged === current || merged.activeSegmentId !== candidate.activeSegmentId) return merged
  const switched = current.activeSegmentId !== merged.activeSegmentId
  if (
    !switched &&
    !hasDetachedThread(candidate) &&
    (!candidate.threadId || candidate.threadId === activeThreadIdOfSnapshot(current))
  )
    return merged

  const threadId = candidate.threadId ?? null
  const runtimeHandle: Record<string, unknown> = { ...merged.runtimeHandle, threadId }
  delete runtimeHandle.thread_id
  return {
    ...merged,
    threadId,
    runtimeHandle,
    pinned: candidate.pinned,
    pinnedOrder: candidate.pinned ? candidate.pinnedOrder : undefined,
    sidebarOrder: candidate.sidebarOrder,
  }
}

const closedSessionIndexCache = new WeakMap<readonly unknown[], ReadonlySet<string> | null>()

function closedConversationThreadIds(
  runtimeHandle: Record<string, unknown> | null | undefined
): ReadonlySet<string> | null {
  const sessions = runtimeHandle?.conversationSessions
  if (!Array.isArray(sessions) || sessions.length === 0) return null
  if (closedSessionIndexCache.has(sessions)) {
    return closedSessionIndexCache.get(sessions) ?? null
  }
  const ids = new Set<string>()
  for (const entry of sessions) {
    if (entry && typeof entry === 'object') {
      const rawId = (entry as { threadId?: unknown }).threadId
      if (typeof rawId === 'string') {
        const id = rawId.trim()
        if (id) ids.add(id)
      }
    }
  }
  const indexed: ReadonlySet<string> | null = ids.size > 0 ? ids : null
  closedSessionIndexCache.set(sessions, indexed)
  return indexed
}

/**
 * Compare two snapshots of the same runtime task by verifiable server ordering:
 * optimistic/cached status, snapshotRevision, executionState.revision, closed
 * conversationSessions causal history, and timestamps.
 * Returns 1 when candidate is newer, -1 when current is newer, and 0 when order
 * cannot be verified.
 */
export function compareRuntimeTaskSnapshotFreshness(
  candidate: RuntimeTaskSnapshotFreshness | null | undefined,
  current: RuntimeTaskSnapshotFreshness | null | undefined
): -1 | 0 | 1 {
  if (!candidate && !current) return 0
  if (!candidate) return -1
  if (!current) return 1
  if (Boolean(candidate.optimistic) !== Boolean(current.optimistic)) {
    return candidate.optimistic ? -1 : 1
  }
  if (Boolean(candidate.cachedProjection) !== Boolean(current.cachedProjection)) {
    return candidate.cachedProjection ? -1 : 1
  }
  const candidateSnapshotRev = parseNumericRevision(candidate.snapshotRevision)
  const currentSnapshotRev = parseNumericRevision(current.snapshotRevision)
  if (candidateSnapshotRev !== null || currentSnapshotRev !== null) {
    if (candidateSnapshotRev === null) return -1
    if (currentSnapshotRev === null) return 1
    if (candidateSnapshotRev !== currentSnapshotRev) {
      return candidateSnapshotRev > currentSnapshotRev ? 1 : -1
    }
  }
  const candidateExecRev = parseNumericRevision(candidate.executionState?.revision)
  const currentExecRev = parseNumericRevision(current.executionState?.revision)
  if (candidateExecRev !== null || currentExecRev !== null) {
    if (candidateExecRev === null) return -1
    if (currentExecRev === null) return 1
    if (candidateExecRev !== currentExecRev) {
      return candidateExecRev > currentExecRev ? 1 : -1
    }
  }
  const candidateThreadId = activeThreadIdOfSnapshot(candidate)
  const currentThreadId = activeThreadIdOfSnapshot(current)
  if (candidateThreadId && currentThreadId && candidateThreadId !== currentThreadId) {
    const candidateClosed = closedConversationThreadIds(candidate.runtimeHandle)
    const currentClosed = closedConversationThreadIds(current.runtimeHandle)
    const candidateClosedCurrent = Boolean(candidateClosed?.has(currentThreadId))
    const currentClosedCandidate = Boolean(currentClosed?.has(candidateThreadId))
    if (candidateClosedCurrent !== currentClosedCandidate) {
      return candidateClosedCurrent ? 1 : -1
    }
  }
  const candidateTime = Math.max(
    runtimeTaskTimestamp(candidate.updatedAt),
    runtimeTaskTimestamp(candidate.completedAt),
    runtimeTaskTimestamp(candidate.createdAt)
  )
  const currentTime = Math.max(
    runtimeTaskTimestamp(current.updatedAt),
    runtimeTaskTimestamp(current.completedAt),
    runtimeTaskTimestamp(current.createdAt)
  )
  if (candidateTime !== currentTime) {
    return candidateTime > currentTime ? 1 : -1
  }
  return 0
}

export function isNewerRuntimeTaskSnapshotRevision(
  candidate: string | null | undefined,
  current: string | null | undefined
): boolean {
  const revision = (value: string | null | undefined) => parseNumericRevision(value) ?? 0n
  return revision(candidate) > revision(current)
}

export function pickFresherRuntimeTaskSummary(
  listedTask: RuntimeTaskSummary | null | undefined,
  lifecycleTask: RuntimeTaskSummary | null | undefined
) {
  if (listedTask && lifecycleTask) {
    return isNewerRuntimeTaskSnapshotRevision(
      lifecycleTask.snapshotRevision,
      listedTask.snapshotRevision
    )
      ? lifecycleTask
      : listedTask
  }
  return listedTask ?? lifecycleTask ?? null
}

/** Persistent metadata has its own order across native execution epochs. */
export function mergeRuntimeTaskSnapshotMetadata(
  current: RuntimeTaskSummary,
  candidate: RuntimeTaskSummary
): RuntimeTaskSummary {
  if (current.taskId !== candidate.taskId) return current
  if (!isNewerRuntimeTaskSnapshotRevision(candidate.snapshotRevision, current.snapshotRevision))
    return current
  const sameSettledTurn =
    current.executionState?.phase === 'idle' &&
    candidate.executionState?.phase === 'idle' &&
    current.executionState.epoch === candidate.executionState.epoch &&
    current.executionState.latestTurnId != null &&
    current.executionState.latestTurnId === candidate.executionState.latestTurnId
  const handoffTransitioned =
    (candidate.runtime !== undefined && candidate.runtime !== current.runtime) ||
    (candidate.activeSegmentId !== undefined &&
      candidate.activeSegmentId !== current.activeSegmentId) ||
    (candidate.handoffCount !== undefined && candidate.handoffCount !== current.handoffCount)
  const runtimeHandle = { ...current.runtimeHandle }
  // These fields can change without starting a new native turn or replacing session bindings.
  for (const field of [
    'connectionEventSubscriptions',
    'changeRequests',
    'modelSelection',
    'model_selection',
    'quotaWait',
    'startupFailure',
    'taskPermissions',
    'runtime',
  ]) {
    if (Object.hasOwn(candidate.runtimeHandle ?? {}, field)) {
      runtimeHandle[field] = candidate.runtimeHandle![field]
    } else {
      delete runtimeHandle[field]
    }
  }
  // `runtime.tasks.get` returns a projected allowlist that intentionally omits some
  // provider/session fields; preserve existing values on non-handoff refreshes and
  // only clear absent fields when a handoff transition actually switched segments.
  for (const field of [
    'providerInstanceId',
    'providerRevision',
    'runtimePermissionProfile',
    'claudePermissionMode',
    'executorSession',
  ]) {
    if (Object.hasOwn(candidate.runtimeHandle ?? {}, field)) {
      runtimeHandle[field] = candidate.runtimeHandle![field]
    } else if (handoffTransitioned) {
      delete runtimeHandle[field]
    }
  }
  return {
    ...current,
    runtime: candidate.runtime ?? current.runtime,
    ...(handoffTransitioned ? { threadId: candidate.threadId ?? null } : {}),
    snapshotRevision: candidate.snapshotRevision,
    runtimeHandle,
    title: candidate.title,
    modelSelection: candidate.modelSelection,
    ...(candidate.activeSegmentId !== undefined
      ? { activeSegmentId: candidate.activeSegmentId }
      : {}),
    ...(candidate.activeSegmentSeq !== undefined
      ? { activeSegmentSeq: candidate.activeSegmentSeq }
      : {}),
    ...(candidate.handoffCount !== undefined ? { handoffCount: candidate.handoffCount } : {}),
    ...(candidate.supervisorConfigRevision !== undefined
      ? { supervisorConfigRevision: candidate.supervisorConfigRevision }
      : {}),
    ...(sameSettledTurn && candidate.supervisorCompletionPending !== undefined
      ? { supervisorCompletionPending: candidate.supervisorCompletionPending }
      : {}),
  }
}

export function isRuntimeTaskAuthoritativeCompletion(task: RuntimeTaskSummary): boolean {
  if (task.executionState) return task.executionState.phase === 'idle'
  return task.running === false && task.completedAt != null && !isRuntimeGoalExecutionActive(task)
}

export type RuntimeTaskTrackingExecutionStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'archived'

export function runtimeTaskTrackingExecutionStatus(
  lifecycle: RuntimeTaskLifecycleSnapshot
): RuntimeTaskTrackingExecutionStatus | null {
  if (lifecycle.task?.executionState)
    return runtimeTaskSummaryTrackingExecutionStatus(lifecycle.task)
  if (lifecycle.derived.isQueued) return 'queued'
  if (lifecycle.turn.active) return 'running'
  if (lifecycle.turn.outcome) return lifecycle.turn.outcome
  if (lifecycle.derived.isRunning) return 'running'

  const task = lifecycle.task
  if (!task) return null
  return runtimeTaskSummaryTrackingExecutionStatus(task)
}

export function runtimeTaskSummaryTrackingExecutionStatus(
  task: RuntimeTaskSummary
): RuntimeTaskTrackingExecutionStatus | null {
  const normalizedTask = normalizeRuntimeTaskSummary(task)
  const status = normalizedTask.status?.trim().toLowerCase()
  const turnStatus = normalizedTask.turnStatus?.trim().toLowerCase()
  const threadStatus = normalizedTask.threadStatus?.trim().toLowerCase()
  if (status === 'archived') return 'archived'
  if (
    status === 'failed' ||
    status === 'error' ||
    turnStatus === 'failed' ||
    threadStatus === 'systemerror' ||
    Boolean(normalizedTask.error)
  ) {
    return 'failed'
  }
  if (
    status === 'cancelled' ||
    status === 'canceled' ||
    turnStatus === 'cancelled' ||
    turnStatus === 'canceled' ||
    turnStatus === 'interrupted'
  ) {
    return 'cancelled'
  }
  if (status === 'queued') return 'queued'
  if (isRuntimeTaskExecutionRunning(normalizedTask)) return 'running'
  if (
    isRuntimeTaskAuthoritativeCompletion(normalizedTask) ||
    status === 'done' ||
    status === 'completed' ||
    status === 'succeeded'
  ) {
    return 'succeeded'
  }
  return null
}

export function isRuntimeTaskConfirmedActive(task: RuntimeTaskSummary): boolean {
  if (task.executionState) return isRuntimeTaskExecutionRunning(task)
  if (task.optimistic === true) return false
  if (isRuntimeGoalExecutionActive(task)) return true
  return (
    task.running === true &&
    task.completedAt == null &&
    (isRuntimeTaskRunningStatus(task.threadStatus) || isRuntimeTaskRunningStatus(task.turnStatus))
  )
}

export function isRuntimeTaskExecutionRunning(task: RuntimeTaskSummary): boolean {
  if (task.executionState)
    return task.executionState.phase !== 'idle' && task.executionState.phase !== 'queued'
  const normalizedTask = normalizeRuntimeTaskSummary(task)
  if (normalizedTask.optimistic === true) return false
  if (isRuntimeGoalExecutionActive(normalizedTask)) return true
  return normalizedTask.running === true && normalizedTask.completedAt == null
}

export function isRuntimeGoalExecutionActive(task: RuntimeTaskSummary): boolean {
  if (task.executionState)
    return task.goalStatus === 'active' && isRuntimeTaskExecutionRunning(task)
  if (task.goalExecutionStatus === 'running' || task.goalExecutionStatus === 'recovering') {
    return true
  }
  return task.goalStatus === 'active' && isRuntimeTaskQueued(task)
}

function isRuntimeTaskOptimisticallyActive(task: RuntimeTaskSummary): boolean {
  return (
    task.optimistic === true &&
    (task.status === 'creating' ||
      task.status === 'queued' ||
      task.status === 'active' ||
      task.status === 'running')
  )
}

function isRuntimeTaskQueued(task: RuntimeTaskSummary): boolean {
  return task.status?.trim().toLowerCase() === 'queued'
}

function isRuntimeTaskRunningStatus(status: string | null | undefined): boolean {
  const normalized = status?.replace(/[_-]/g, '').trim().toLowerCase()
  return normalized === 'active' || normalized === 'inprogress' || normalized === 'running'
}

export function isRuntimeTurnRunningStatus(status: string | null | undefined): boolean {
  const normalized = status?.replace(/[_-]/g, '').trim().toLowerCase()
  return (
    normalized === 'active' ||
    normalized === 'running' ||
    normalized === 'inprogress' ||
    normalized === 'pending' ||
    normalized === 'streaming'
  )
}

function runtimeTaskProjectionTime(task: RuntimeTaskSummary): number {
  return Math.max(
    runtimeTaskTimestamp(task.updatedAt),
    runtimeTaskTimestamp(task.completedAt),
    runtimeTaskTimestamp(task.createdAt)
  )
}

function runtimeTaskTimestamp(value: string | number | null | undefined): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (!value) return 0
  const timestamp = Date.parse(value)
  return Number.isNaN(timestamp) ? 0 : timestamp
}
