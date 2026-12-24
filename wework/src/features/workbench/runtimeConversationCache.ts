import {
  mergeTranscriptRanges,
  type LoadedTranscriptRange,
} from '@wegent/chat-core/runtime-transcript-page'
import { isRuntimeChatStreamDebugEnabled } from '@/stream/runtimeStreamDiagnostics'
export {
  getConversationScrollSnapshot,
  hasConversationScrollSnapshot,
  cacheConversationScrollSnapshot,
  getConversationVirtualMeasurements,
  cacheConversationVirtualMeasurements,
  type ConversationScrollSnapshot,
} from '@wegent/collaboration/conversation/conversationViewportCache'
import type { RuntimePaneMessageAction } from './runtimePaneMessages'
import type {
  HandoffSegmentRecord,
  RuntimeGoal,
  RuntimeGuidanceAppliedPayload,
  RuntimePlanEventPayload,
  RuntimeSubagentActivityPayload,
  RuntimeTaskAddress,
} from '@/types/api'
import { logRuntimeTaskCreateStage, summarizeRuntimeQueue } from '@/lib/runtime-create-diagnostics'
import type {
  ProcessingBlock,
  RuntimeConversationTurn,
  RuntimePaneQueuedMessage,
  RuntimeSubagentStatus,
  WorkbenchMessage,
} from '@/types/workbench'
import {
  appendAcceptedRuntimeConversationUser,
  appendRuntimeConversationGuidance,
  excludeSupersededTurns,
  findHistoryTurn,
  hasStartedTurnForMessage,
  mergeRuntimeConversationTurns,
  hydrateRuntimeConversationTurns,
  indexRuntimeHistorySnapshot,
  projectRuntimeConversationTurns,
  reduceRuntimeConversationTurns,
} from './runtimeConversationTurns'
import {
  isAnsweredRequestUserInputBlock,
  isRequestUserInputBlock,
  requestUserInputPayloadKey,
} from '@wegent/chat-core/runtime-user-input'
import {
  createAppliedRuntimeGuidanceMessage,
  createOptimisticRuntimeGuidanceMessage,
} from './runtimeGuidanceMessages'
import { reconcileRuntimeGoal } from '@/lib/runtime-goal'
import {
  cacheBoundedEntry,
  cacheRuntimeConversationQueuedMessagesByKey,
  cacheRuntimeConversationTurns,
  cancelPendingStreamingNotification,
  cancelTerminalConversationEviction,
  clearRuntimeConversationCacheStore,
  evictRuntimeConversationKey,
  goalSnapshotVersionsByConversation,
  hydrationByConversation,
  loadedTranscriptRangesByConversation,
  interruptedGuidanceIdsByConversation,
  markRuntimeConversationArchived,
  metadataByConversation,
  MAX_RUNTIME_SUBAGENT_STATUSES,
  notifyRuntimeConversation,
  notifyRuntimeConversationMetadata,
  scheduleStreamingConversationNotification,
  projectedMessagesByConversation,
  queuedMessagesByConversation,
  queuesWithSequenceFollowers,
  queuedMessagesPausedByConversation,
  runtimeConversationKey,
  turnsByConversation,
  threadIdsByConversation,
  supersededTurnIdsByConversation,
  turnContainsClientUserMessage,
  unmarkRuntimeConversationArchived as unmarkArchivedConversationKey,
  type RuntimeConversationMetadata,
} from './runtimeConversationCacheStore'
export {
  cacheRuntimeConversationQueuedMessagesByKey,
  getRuntimeConversationCacheStats,
  getRuntimeConversationMessageStructureRevision,
  isRuntimeConversationArchived,
  runtimeConversationKey,
  subscribeRuntimeConversation,
  subscribeRuntimeConversationMetadata,
  syncRuntimeConversationDeviceAliases,
  type RuntimeConversationMetadata,
} from './runtimeConversationCacheStore'

const EMPTY_RUNTIME_CONVERSATION_TURNS: RuntimeConversationTurn[] = []
export const EMPTY_RUNTIME_CONVERSATION_SNAPSHOT = {
  turns: EMPTY_RUNTIME_CONVERSATION_TURNS,
  messages: [] as WorkbenchMessage[],
}
const pendingConversationOperations = new Set<{
  address: RuntimeTaskAddress
  current: boolean
  requestUserInputKey?: string | null
}>()
const activeOptimisticInterruptionsByConversation = new Map<
  string,
  OptimisticRuntimeTurnInterruption
>()
let nextRuntimeGoalSnapshotVersion = 1
export const EMPTY_RUNTIME_QUEUED_MESSAGES: RuntimePaneQueuedMessage[] = []

export function beginRuntimeConversationOperation(
  address: RuntimeTaskAddress,
  options: { requestUserInputKey?: string | null } = {}
) {
  const operation = { address, current: true, ...options }
  pendingConversationOperations.add(operation)
  return {
    isCurrent: () => operation.current,
    dispose: () => {
      operation.current = false
      pendingConversationOperations.delete(operation)
    },
  }
}

export const EMPTY_HANDOFF_SEGMENTS: readonly HandoffSegmentRecord[] = []

export const EMPTY_RUNTIME_CONVERSATION_METADATA: RuntimeConversationMetadata = {
  goal: null,
  taskPlan: null,
  subagentStatuses: [],
  handoffSegments: EMPTY_HANDOFF_SEGMENTS,
}

const handoffStateOrder = {
  pending_launch: 0,
  running: 1,
  recovery_required: 2,
  failed: 3,
  completed: 4,
}

function retryAttempt(segment: HandoffSegmentRecord): number {
  const attempt = (segment.handoffMeta as { retryAttempt?: unknown } | null)?.retryAttempt
  return typeof attempt === 'number' && Number.isSafeInteger(attempt) ? attempt : 0
}

function shouldReplaceSegment(a: HandoffSegmentRecord, b: HandoffSegmentRecord): boolean {
  if (a.segmentId !== b.segmentId || a.endedAt != null) return false
  const attemptDelta = retryAttempt(b) - retryAttempt(a)
  if (attemptDelta !== 0) return attemptDelta > 0
  if (a.firstTurnId && b.firstTurnId !== a.firstTurnId) return false
  if (a.nativeSessionId && b.nativeSessionId !== a.nativeSessionId) return false
  const stateDelta = handoffStateOrder[b.executionState] - handoffStateOrder[a.executionState]
  if (stateDelta !== 0) return stateDelta > 0
  return (
    a.nativeSessionId !== b.nativeSessionId ||
    a.firstTurnId !== b.firstTurnId ||
    a.sourceClientMessageId !== b.sourceClientMessageId ||
    a.startOrdinal !== b.startOrdinal ||
    a.endedAt !== b.endedAt ||
    a.endOrdinal !== b.endOrdinal
  )
}

export function getRuntimeConversationHandoffSegments(
  address: RuntimeTaskAddress
): readonly HandoffSegmentRecord[] {
  return (
    metadataByConversation.get(runtimeConversationKey(address))?.handoffSegments ??
    EMPTY_HANDOFF_SEGMENTS
  )
}

function mergeHandoffSegments(
  current: readonly HandoffSegmentRecord[],
  incoming: readonly HandoffSegmentRecord[]
): readonly HandoffSegmentRecord[] {
  if (!incoming.length) return current
  // Complete histories are indexed by sequence. A viewer can receive a suffix
  // before its first snapshot, so use an ordered lookup for gaps.
  let updated: HandoffSegmentRecord[] | undefined
  for (const segment of incoming) {
    const records = updated ?? current
    let index = segment.segmentSeq
    if (
      index > records.length ||
      (index < records.length && records[index]?.segmentSeq !== index) ||
      (index === records.length && records.length && records[index - 1].segmentSeq !== index - 1)
    ) {
      let end = records.length
      index = 0
      while (index < end) {
        const middle = Math.floor((index + end) / 2)
        if (records[middle].segmentSeq < segment.segmentSeq) index = middle + 1
        else end = middle
      }
    }
    const previous = records[index]
    if (previous?.segmentSeq === segment.segmentSeq) {
      if (!shouldReplaceSegment(previous, segment)) continue
      updated ??= current.slice()
      updated[index] = segment
    } else {
      updated ??= current.slice()
      updated.splice(index, 0, segment)
    }
  }
  return updated ?? current
}

export function setRuntimeConversationHandoffSegments(
  address: RuntimeTaskAddress,
  segments: readonly HandoffSegmentRecord[]
): void {
  updateRuntimeConversationMetadata(address, current => {
    const next = mergeHandoffSegments(current.handoffSegments, segments)
    return next === current.handoffSegments ? current : { ...current, handoffSegments: next }
  })
}

export function getRuntimeConversationMetadata(
  address: RuntimeTaskAddress
): RuntimeConversationMetadata {
  return (
    touchEntry(metadataByConversation, runtimeConversationKey(address)) ??
    EMPTY_RUNTIME_CONVERSATION_METADATA
  )
}

export function setRuntimeConversationGoal(
  address: RuntimeTaskAddress,
  goal: RuntimeGoal | null
): RuntimeGoal | null {
  invalidateRuntimeGoalSnapshots(address)
  const metadata = getRuntimeConversationMetadata(address)
  const resolvedGoal = reconcileRuntimeGoal(metadata.goal, goal)
  if (metadata !== EMPTY_RUNTIME_CONVERSATION_METADATA && resolvedGoal === metadata.goal)
    return resolvedGoal
  updateRuntimeConversationMetadata(address, current => ({
    ...current,
    goal: resolvedGoal,
  }))
  return resolvedGoal
}

export function beginRuntimeGoalSnapshot(address: RuntimeTaskAddress): number {
  const key = runtimeConversationKey(address)
  const version = nextRuntimeGoalSnapshotVersion
  nextRuntimeGoalSnapshotVersion += 1
  goalSnapshotVersionsByConversation.set(key, version)
  return version
}

export function isRuntimeGoalSnapshotCurrent(
  address: RuntimeTaskAddress,
  version: number
): boolean {
  return goalSnapshotVersionsByConversation.get(runtimeConversationKey(address)) === version
}

function invalidateRuntimeGoalSnapshots(address: RuntimeTaskAddress): void {
  const key = runtimeConversationKey(address)
  goalSnapshotVersionsByConversation.set(key, nextRuntimeGoalSnapshotVersion)
  nextRuntimeGoalSnapshotVersion += 1
}

export function setRuntimeConversationTaskPlan(
  address: RuntimeTaskAddress,
  plan: RuntimePlanEventPayload | null
): void {
  updateRuntimeConversationMetadata(address, current => ({
    ...current,
    taskPlan: plan?.plan.length ? plan : null,
  }))
}

export function applyRuntimeConversationSubagentActivity(
  address: RuntimeTaskAddress,
  activity: RuntimeSubagentActivityPayload
): void {
  updateRuntimeConversationMetadata(address, current => ({
    ...current,
    subagentStatuses: updateRuntimeSubagentStatuses(current.subagentStatuses, activity),
  }))
}

export function settleRuntimeConversationSubagents(address: RuntimeTaskAddress): void {
  updateRuntimeConversationMetadata(address, current => {
    const subagentStatuses = markRuntimeSubagentsSettled(current.subagentStatuses)
    return subagentStatuses === current.subagentStatuses
      ? current
      : { ...current, subagentStatuses }
  })
}

export function getRuntimeConversationMessages(address: RuntimeTaskAddress): WorkbenchMessage[] {
  const key = runtimeConversationKey(address)
  return projectRuntimeConversationMessages(
    key,
    touchEntry(turnsByConversation, key) ?? EMPTY_RUNTIME_CONVERSATION_TURNS
  )
}

export function getRuntimeConversationSnapshot(address: RuntimeTaskAddress) {
  const key = runtimeConversationKey(address)
  const turns = turnsByConversation.get(key)
  if (!turns) return EMPTY_RUNTIME_CONVERSATION_SNAPSHOT
  projectRuntimeConversationMessages(key, turns)
  return projectedMessagesByConversation.get(key)!
}

export function adoptRuntimeConversationThread(
  address: RuntimeTaskAddress,
  threadId?: string | null
): boolean {
  if (!threadId) return false
  const key = runtimeConversationKey(address)
  const previous = threadIdsByConversation.get(key)
  threadIdsByConversation.set(key, threadId)
  if (!previous || previous === threadId) return false
  supersededTurnIdsByConversation.delete(key)
  loadedTranscriptRangesByConversation.delete(key)
  activeOptimisticInterruptionsByConversation.delete(key)
  cacheRuntimeConversationTurns(key, [])
  projectedMessagesByConversation.delete(key)
  return true
}

const EMPTY_LOADED_TRANSCRIPT_RANGES: LoadedTranscriptRange[] = []

export function getRuntimeConversationLoadedRanges(
  address: RuntimeTaskAddress
): LoadedTranscriptRange[] {
  return (
    loadedTranscriptRangesByConversation.get(runtimeConversationKey(address)) ??
    EMPTY_LOADED_TRANSCRIPT_RANGES
  )
}

export function getRuntimeConversationTurns(
  address: RuntimeTaskAddress
): RuntimeConversationTurn[] {
  const key = runtimeConversationKey(address)
  return turnsByConversation.get(key) ?? EMPTY_RUNTIME_CONVERSATION_TURNS
}

export function getRuntimeConversationMessagesForLogicalAddress(
  address: RuntimeTaskAddress
): WorkbenchMessage[] {
  const exactKey = runtimeConversationKey(address)
  if (turnsByConversation.has(exactKey) || address.deviceId !== 'local-device') {
    return projectRuntimeConversationMessages(
      exactKey,
      touchEntry(turnsByConversation, exactKey) ?? EMPTY_RUNTIME_CONVERSATION_TURNS
    )
  }

  const taskSuffix = `:${address.taskId}`
  const matchingKeys = [...turnsByConversation.keys()].filter(key => key.endsWith(taskSuffix))
  if (matchingKeys.length !== 1) return []
  const matchingKey = matchingKeys[0]
  return projectRuntimeConversationMessages(
    matchingKey,
    touchEntry(turnsByConversation, matchingKey) ?? []
  )
}

export function getRuntimeConversationTurnIds(address: RuntimeTaskAddress): ReadonlySet<string> {
  const key = runtimeConversationKey(address)
  return new Set(
    (touchEntry(turnsByConversation, key) ?? []).flatMap(turn => (turn.id ? [turn.id] : []))
  )
}

export function runtimeConversationMessageHasStartedTurn(
  address: RuntimeTaskAddress,
  messageId: string
): boolean {
  const key = runtimeConversationKey(address)
  return hasStartedTurnForMessage(touchEntry(turnsByConversation, key) ?? [], messageId)
}

export function beginRuntimeConversationHydration(address: RuntimeTaskAddress): symbol {
  const key = runtimeConversationKey(address)
  const existing = hydrationByConversation.get(key)
  cancelTerminalConversationEviction(key)
  // A closing reader must not cancel a newer reader's hydration.
  const token = Symbol(key)
  hydrationByConversation.set(key, { token, bufferedActions: existing?.bufferedActions ?? [] })
  return token
}

export function completeRuntimeConversationHydration(
  address: RuntimeTaskAddress,
  token: symbol,
  snapshotTurns: RuntimeConversationTurn[],
  threadId?: string | null,
  supersededTurnIds: string[] = [],
  loadedRanges: LoadedTranscriptRange[] = EMPTY_LOADED_TRANSCRIPT_RANGES,
  handoffSegments?: readonly HandoffSegmentRecord[]
): WorkbenchMessage[] {
  const key = runtimeConversationKey(address)
  const hydration = hydrationByConversation.get(key)
  if (hydration?.token !== token) return getRuntimeConversationMessages(address)
  const changedThread = adoptRuntimeConversationThread(address, threadId)
  const superseded = new Set([
    ...(supersededTurnIdsByConversation.get(key) ?? []),
    ...supersededTurnIds,
  ])
  if (superseded.size > 0) supersededTurnIdsByConversation.set(key, superseded)

  // After a switch to Codex the first native page can cover only the tail
  // of the cached history. Its earlier pages now precede that same native session.
  let local = turnsByConversation.get(key) ?? []
  const boundary = snapshotTurns[0]
  if (
    boundary?.sessionOffset === -1 &&
    boundary.runtimeMessageIndex !== undefined &&
    local[0]?.sessionOffset === undefined &&
    local[0]?.runtimeMessageIndex !== undefined &&
    local[0].runtimeMessageIndex < boundary.runtimeMessageIndex
  ) {
    const start = boundary.runtimeMessageIndex
    local = local.map(turn =>
      turn.sessionOffset === undefined &&
      turn.runtimeMessageIndex !== undefined &&
      turn.runtimeMessageIndex < start
        ? { ...turn, sessionOffset: -1 }
        : turn
    )
  } else if (
    boundary?.runtimeMessageIndex !== undefined &&
    boundary.sessionOffset === undefined &&
    local[0]?.sessionOffset === -1 &&
    local[0].runtimeMessageIndex !== undefined
  ) {
    // On return to a cached provider the page uses task-wide indexes again.
    // Discard session-local positions before merging, otherwise the smaller
    // native position wins over the correct index of the newly frozen turn.
    local = local.map(turn => ({
      ...turn,
      sessionOffset: undefined,
      position: turn.runtimeMessageIndex,
    }))
  }
  let prepended: RuntimeConversationTurn[] | undefined
  const turns = hydrateRuntimeConversationTurns(
    local,
    snapshotTurns,
    hydration.bufferedActions,
    !changedThread,
    [...superseded],
    changed => {
      prepended = changed
    }
  )
  hydrationByConversation.delete(key)
  cacheRuntimeConversationTurns(key, turns, prepended)
  if (loadedRanges.length > 0 && turnsByConversation.has(key))
    loadedTranscriptRangesByConversation.set(
      key,
      mergeTranscriptRanges(getRuntimeConversationLoadedRanges(address), loadedRanges)
    )
  let handoffMetadataChanged = false
  if (Array.isArray(handoffSegments)) {
    const current = metadataByConversation.get(key) ?? EMPTY_RUNTIME_CONVERSATION_METADATA
    const normalized = mergeHandoffSegments(current.handoffSegments, handoffSegments)
    if (normalized !== current.handoffSegments) {
      cacheBoundedEntry(metadataByConversation, key, {
        ...current,
        handoffSegments: normalized,
      })
      handoffMetadataChanged = true
    }
  }
  cancelPendingStreamingNotification(key)
  notifyRuntimeConversation(key)
  if (handoffMetadataChanged) {
    notifyRuntimeConversationMetadata(key)
  }
  return projectRuntimeConversationMessages(key, turns)
}

export function abortRuntimeConversationHydration(
  address: RuntimeTaskAddress,
  token: symbol
): WorkbenchMessage[] {
  const key = runtimeConversationKey(address)
  const hydration = hydrationByConversation.get(key)
  if (hydration?.token !== token) return getRuntimeConversationMessages(address)

  const turns = turnsByConversation.get(key) ?? []
  hydrationByConversation.delete(key)
  cacheRuntimeConversationTurns(key, turns)
  cancelPendingStreamingNotification(key)
  notifyRuntimeConversation(key)
  return projectRuntimeConversationMessages(key, turns)
}

export function reconcileRuntimeConversationSnapshot(
  address: RuntimeTaskAddress,
  snapshotTurns: RuntimeConversationTurn[]
): WorkbenchMessage[] {
  const key = runtimeConversationKey(address)
  const localTurns = turnsByConversation.get(key) ?? []
  const visible = excludeSupersededTurns(snapshotTurns, supersededTurnIdsByConversation.get(key))
  const turns = mergeRuntimeConversationTurns(localTurns, visible)
  indexRuntimeHistorySnapshot(turns, localTurns)
  cacheRuntimeConversationTurns(key, turns)
  notifyRuntimeConversation(key)
  return projectRuntimeConversationMessages(key, turns)
}

export function replaceRuntimeConversationSnapshot(
  address: RuntimeTaskAddress,
  snapshotTurns: RuntimeConversationTurn[],
  loadedRanges: LoadedTranscriptRange[] = EMPTY_LOADED_TRANSCRIPT_RANGES
): WorkbenchMessage[] {
  const key = runtimeConversationKey(address)
  // Terminal history can arrive before the runtime acknowledges a submitted form.
  const pendingInputKeys = new Set(
    [...pendingConversationOperations]
      .filter(operation => operation.current && runtimeConversationKey(operation.address) === key)
      .map(operation => operation.requestUserInputKey)
      .filter(Boolean)
  )
  const localTurns = turnsByConversation.get(key) ?? []
  const localTurnsById = new Map(
    localTurns.flatMap(turn => (turn.id === null ? [] : ([[turn.id, turn]] as const)))
  )
  const visible = excludeSupersededTurns(snapshotTurns, supersededTurnIdsByConversation.get(key))
  const turns = visible.map(snapshotTurn => {
    if (snapshotTurn.id === null) return snapshotTurn
    const localTurn = localTurnsById.get(snapshotTurn.id)
    if (!localTurn) return snapshotTurn

    const mergedTurn = mergeRuntimeConversationTurns([localTurn], [snapshotTurn])[0]
    const authoritativeItemIds = new Set(snapshotTurn.items.map(item => item.id))
    return {
      ...mergedTurn,
      items: mergedTurn.items.filter(
        item =>
          authoritativeItemIds.has(item.id) ||
          (item.type === 'block' &&
            (isAnsweredRequestUserInputBlock(item.block) ||
              (isRequestUserInputBlock(item.block) &&
                pendingInputKeys.has(requestUserInputPayloadKey(item.block.renderPayload)))))
      ),
    }
  })
  loadedTranscriptRangesByConversation.delete(key)
  indexRuntimeHistorySnapshot(turns, localTurns)
  cacheRuntimeConversationTurns(key, turns)
  if (loadedRanges.length > 0 && turnsByConversation.has(key))
    loadedTranscriptRangesByConversation.set(key, loadedRanges)
  notifyRuntimeConversation(key)
  return projectRuntimeConversationMessages(key, turns)
}

export function runtimeConversationSnapshotSettlesLatestTurn(
  address: RuntimeTaskAddress,
  snapshotTurns: RuntimeConversationTurn[]
): boolean {
  const localTurns = turnsByConversation.get(runtimeConversationKey(address)) ?? []
  const latestLocalTurn = localTurns.at(-1)
  if (!latestLocalTurn) return true

  const snapshotTurn =
    latestLocalTurn.id !== null
      ? snapshotTurns.find(turn => turn.id === latestLocalTurn.id)
      : snapshotTurns.find(turn =>
          turnContainsClientUserMessage(turn, latestLocalTurn.clientUserMessageId)
        )
  return snapshotTurn ? !isUnsettledTurn(snapshotTurn) : false
}

export function applyRuntimeConversationAction(
  address: RuntimeTaskAddress,
  action: RuntimePaneMessageAction
): void {
  const key = runtimeConversationKey(address)
  const hydration = hydrationByConversation.get(key)
  if (hydration) {
    hydration.bufferedActions.push(action)
  }
  // Reject a late event before it can claim a new optimistic input. Hydration
  // checks buffered events against the IDs of the thread it actually loads.
  if (
    action.type !== 'reset' &&
    action.subtaskId &&
    supersededTurnIdsByConversation.get(key)?.has(action.subtaskId)
  )
    return
  let currentTurns = turnsByConversation.get(key) ?? []
  const interruption = activeOptimisticInterruptionsByConversation.get(key)
  if (
    interruption &&
    (action.type === 'assistant_done' ||
      action.type === 'assistant_error' ||
      action.type === 'assistant_cancelled') &&
    runtimeTerminalActionTargetsInterruption(currentTurns, interruption, action.subtaskId)
  ) {
    // updateTurn intentionally ignores late terminal events after a real cancellation.
    // Allow them through only while an optimistic interruption is awaiting its ack so
    // a rejected cancellation cannot reopen an already completed native turn.
    interruption.terminalObserved = true
    if (action.type !== 'assistant_cancelled') {
      currentTurns = currentTurns.map(turn =>
        runtimeTurnMatchesInterruption(turn, interruption)
          ? {
              ...turn,
              status: interruption.status,
              completedAt: interruption.completedAt,
              stoppedNotice: interruption.stoppedNotice,
            }
          : turn
      )
    }
  }
  const measureStart =
    import.meta.env.VITE_WEWORK_E2E === 'true' &&
    (action.type === 'assistant_started' || action.type === 'assistant_bound')
  const reduceStartedAt = measureStart ? performance.now() : 0
  const nextTurns = reduceRuntimeConversationTurns(currentTurns, action)
  if (action.type === 'user_added' && action.subtaskId && nextTurns === currentTurns) return
  if (action.type === 'assistant_done' && action.content && isRuntimeChatStreamDebugEnabled()) {
    const turn = nextTurns[findHistoryTurn(nextTurns, action.subtaskId, 'last')]
    logRuntimeTaskCreateStage('runtime-terminal-projected', {
      taskId: address.taskId,
      deviceId: address.deviceId,
      turnId: action.subtaskId,
      applied: nextTurns !== currentTurns,
      status: turn?.status ?? null,
      hasAssistantText:
        turn?.items.some(item => item.type === 'assistant_text' && item.content.length > 0) ??
        false,
    })
  }
  const cacheStartedAt = measureStart ? performance.now() : 0
  // A pending composer input has no prior transcript entry to invalidate.
  const changed = interruption || action.type === 'reset' ? undefined : (action.subtaskId ?? [])
  const streamingContentOnly =
    nextTurns.length === currentTurns.length &&
    (action.type === 'assistant_chunk' ||
      action.type === 'block_created' ||
      action.type === 'block_updated' ||
      action.type === 'file_changes_updated')
  cacheRuntimeConversationTurns(key, nextTurns, changed, !streamingContentOnly)
  const publishStartedAt = measureStart ? performance.now() : 0
  publishRuntimeConversationAction(key, action, nextTurns)
  if (measureStart) {
    const finishedAt = performance.now()
    if (finishedAt - reduceStartedAt >= 16) {
      logRuntimeTaskCreateStage('slow-assistant-start-projection', {
        action: action.type,
        reduceStartedAt,
        reduceMs: cacheStartedAt - reduceStartedAt,
        cacheMs: publishStartedAt - cacheStartedAt,
        notifyMs: finishedAt - publishStartedAt,
        turnCount: nextTurns.length,
      })
    }
  }
}

export function appendAcceptedRuntimeConversationMessage(
  address: RuntimeTaskAddress,
  message: WorkbenchMessage,
  activeTurnId: string | null,
  turnIdsBeforeSend: ReadonlySet<string>
): WorkbenchMessage[] {
  return updateRuntimeConversationTurns(address, turns =>
    appendAcceptedRuntimeConversationUser(turns, message, activeTurnId, turnIdsBeforeSend)
  )
}

export function updateRuntimeConversationBlocks(
  address: RuntimeTaskAddress,
  update: (block: ProcessingBlock) => ProcessingBlock
): WorkbenchMessage[] {
  return updateRuntimeConversationTurns(address, turns =>
    turns.map(turn => ({
      ...turn,
      items: turn.items.map(item =>
        item.type === 'block' ? { ...item, block: update(item.block) } : item
      ),
    }))
  )
}

export function removeRuntimeConversationTurn(
  address: RuntimeTaskAddress,
  identity: { turnId?: string; clientUserMessageId?: string }
): WorkbenchMessage[] {
  const hydration = hydrationByConversation.get(runtimeConversationKey(address))
  if (hydration && identity.clientUserMessageId) {
    hydration.bufferedActions = hydration.bufferedActions.filter(
      action => action.type !== 'user_added' || action.message.id !== identity.clientUserMessageId
    )
  }
  return updateRuntimeConversationTurns(address, turns =>
    turns.filter(turn => {
      if (identity.turnId && turn.id === identity.turnId) return false
      if (
        identity.clientUserMessageId &&
        (turn.clientUserMessageId === identity.clientUserMessageId ||
          turn.items.some(
            item => item.type === 'user_message' && item.id === identity.clientUserMessageId
          ))
      ) {
        return false
      }
      return true
    })
  )
}

export function replaceRuntimeConversationFromUserMessage(
  address: RuntimeTaskAddress,
  sourceClientUserMessageId: string,
  replacement: WorkbenchMessage & { role: 'user' }
): WorkbenchMessage[] {
  return updateRuntimeConversationTurns(address, turns => {
    const sourceTurnIndex = turns.findIndex(turn =>
      turnContainsClientUserMessage(turn, sourceClientUserMessageId)
    )
    if (sourceTurnIndex < 0) return turns
    const retainedTurns = turns.slice(0, sourceTurnIndex)
    return reduceRuntimeConversationTurns(retainedTurns, {
      type: 'user_added',
      message: replacement,
    })
  })
}

function updateRuntimeConversationTurns(
  address: RuntimeTaskAddress,
  update: (turns: RuntimeConversationTurn[]) => RuntimeConversationTurn[]
): WorkbenchMessage[] {
  const key = runtimeConversationKey(address)
  const currentTurns = turnsByConversation.get(key) ?? []
  const nextTurns = update(currentTurns)
  if (nextTurns === currentTurns) return projectRuntimeConversationMessages(key, currentTurns)
  cacheRuntimeConversationTurns(key, nextTurns)
  notifyRuntimeConversation(key)
  return projectRuntimeConversationMessages(key, nextTurns)
}

export function getRuntimeConversationQueuedMessages(
  address: RuntimeTaskAddress
): RuntimePaneQueuedMessage[] {
  return getRuntimeConversationQueuedMessagesByKey(runtimeConversationKey(address))
}

export function hasWaitingSequenceFollowers(address: RuntimeTaskAddress): boolean {
  const key = runtimeConversationKey(address)
  const messages = queuedMessagesByConversation.get(key)
  return Boolean(
    messages &&
    !queuedMessagesPausedByConversation.get(key) &&
    queuesWithSequenceFollowers.has(messages)
  )
}

export function getRuntimeConversationQueuedMessagesByKey(key: string): RuntimePaneQueuedMessage[] {
  return touchEntry(queuedMessagesByConversation, key) ?? EMPTY_RUNTIME_QUEUED_MESSAGES
}

export function getRuntimeConversationQueueDiagnosticSnapshotByKey(
  key: string,
  messageId?: string
) {
  // Observing a queue must not change its cache eviction priority.
  const messages = queuedMessagesByConversation.get(key) ?? []
  return {
    paused: queuedMessagesPausedByConversation.get(key) ?? false,
    ...summarizeRuntimeQueue(messages),
    ...(messageId === undefined
      ? {}
      : { queueMessagePresent: messages.some(message => message.id === messageId) }),
  }
}

export function cacheRuntimeConversationQueuedMessages(
  address: RuntimeTaskAddress,
  messages: RuntimePaneQueuedMessage[]
) {
  cacheRuntimeConversationQueuedMessagesByKey(runtimeConversationKey(address), messages)
}

export function settleRuntimeConversationAcceptedMessage(
  address: RuntimeTaskAddress,
  messageId?: string
): void {
  const key = runtimeConversationKey(address)
  const queuedMessages = queuedMessagesByConversation.get(key)
  if (!queuedMessages) return

  const nextQueuedMessages = queuedMessages.filter(message => {
    if (message.status !== 'sending' || message.deliveryMode !== 'message') return true
    if (messageId) return message.id !== messageId
    return message.awaitingTurnStart !== true
  })
  if (nextQueuedMessages.length === queuedMessages.length) return

  cacheRuntimeConversationQueuedMessagesByKey(key, nextQueuedMessages)
}

export function reconcileRuntimeConversationQueueAfterTransportReplacement(
  address: RuntimeTaskAddress,
  snapshotTurns: RuntimeConversationTurn[],
  confirmation: {
    acceptedClientUserMessageIds: string[]
  }
): void {
  const key = runtimeConversationKey(address)
  const queuedMessages = queuedMessagesByConversation.get(key)
  if (!queuedMessages) return

  const acceptedMessageIds = new Set(confirmation.acceptedClientUserMessageIds)
  for (const turn of snapshotTurns) {
    if (turn.clientUserMessageId) acceptedMessageIds.add(turn.clientUserMessageId)
    for (const item of turn.items) {
      if (item.type === 'user_message' && item.id) acceptedMessageIds.add(item.id)
    }
  }

  // Missing turn bindings cannot prove rejection: accepted work may still be queued.
  const nextQueuedMessages = queuedMessages.filter(message => !acceptedMessageIds.has(message.id))
  if (nextQueuedMessages.length === queuedMessages.length) return

  cacheRuntimeConversationQueuedMessagesByKey(key, nextQueuedMessages)
}

export function takeAppliedRuntimeConversationGuidance(
  address: RuntimeTaskAddress,
  payload: RuntimeGuidanceAppliedPayload
): RuntimePaneQueuedMessage | null {
  const key = runtimeConversationKey(address)
  const queuedMessages = queuedMessagesByConversation.get(key)
  if (!queuedMessages) return null

  const guidanceMessage = findAppliedGuidanceMessage(queuedMessages, payload)
  if (!guidanceMessage) return null

  cacheRuntimeConversationQueuedMessagesByKey(
    key,
    queuedMessages.filter(message => message.id !== guidanceMessage.id)
  )
  return guidanceMessage
}

export function settleRuntimeConversationGuidance(
  address: RuntimeTaskAddress,
  payload: RuntimeGuidanceAppliedPayload
): RuntimePaneQueuedMessage | null {
  const key = runtimeConversationKey(address)
  const turns = turnsByConversation.get(key)
  if (!turns) return null

  const queuedGuidance = takeAppliedRuntimeConversationGuidance(address, payload)
  const guidanceMessage =
    queuedGuidance ??
    (payload.clientGuidanceId && payload.message
      ? {
          id: payload.clientGuidanceId,
          content: payload.message,
          status: 'sending',
          deliveryMode: 'guidance',
          createdAt: new Date(payload.appliedAtMs).toISOString(),
        }
      : null)
  if (!guidanceMessage) return null

  if (queuedGuidance && takeInterruptedRuntimeConversationGuidance(address, guidanceMessage.id)) {
    notifyRuntimeConversation(key)
    return guidanceMessage
  }

  const appliedGuidance = createAppliedRuntimeGuidanceMessage(guidanceMessage, payload)
  const nextTurns = appendRuntimeConversationGuidance(turns, payload.subtaskId, appliedGuidance)
  cacheRuntimeConversationTurns(key, nextTurns)
  notifyRuntimeConversation(key)
  return guidanceMessage
}

export function appendOptimisticRuntimeConversationGuidance(
  address: RuntimeTaskAddress,
  turnId: string,
  guidanceMessage: RuntimePaneQueuedMessage,
  source: 'steer' | 'reconcile' = 'reconcile'
): WorkbenchMessage[] {
  return updateRuntimeConversationTurns(address, turns =>
    appendRuntimeConversationGuidance(
      turns,
      turnId,
      createOptimisticRuntimeGuidanceMessage(guidanceMessage),
      source
    )
  )
}

export function replaceRuntimeConversationGuidance(
  address: RuntimeTaskAddress,
  guidance: WorkbenchMessage & { role: 'user'; runtimeGuidance: true }
): WorkbenchMessage[] {
  return updateRuntimeConversationTurns(address, turns =>
    turns.map(turn => {
      if (turn.id !== (guidance.turnId ?? guidance.subtaskId)) return turn
      return {
        ...turn,
        // Native item identity and position belong to the transcript. The
        // workbench edits the user message by its client identity.
        items: turn.items.map(item =>
          item.type === 'user_message' && item.message.id === guidance.id
            ? { ...item, message: guidance }
            : item
        ),
      }
    })
  )
}

export function removeOptimisticRuntimeConversationGuidance(
  address: RuntimeTaskAddress,
  clientGuidanceId: string
): WorkbenchMessage[] {
  return updateRuntimeConversationTurns(address, turns =>
    turns.map(turn => ({
      ...turn,
      items: turn.items.filter(
        item => item.type !== 'user_message' || item.id !== clientGuidanceId
      ),
    }))
  )
}

export interface OptimisticRuntimeTurnInterruption {
  turnId: string | null
  clientUserMessageId?: string
  status: RuntimeConversationTurn['status']
  completedAt?: RuntimeConversationTurn['completedAt']
  stoppedNotice?: RuntimeConversationTurn['stoppedNotice']
  optimisticCompletedAt: string
  terminalObserved: boolean
}

export function optimisticallyInterruptRuntimeConversation(
  address: RuntimeTaskAddress
): OptimisticRuntimeTurnInterruption | null {
  let interrupted: OptimisticRuntimeTurnInterruption | null = null
  updateRuntimeConversationTurns(address, turns => {
    const index = turns.findLastIndex(
      turn => turn.status === 'pending' || turn.status === 'streaming'
    )
    if (index < 0) return turns
    const turn = turns[index]
    const optimisticCompletedAt = new Date().toISOString()
    interrupted = {
      turnId: turn.id,
      clientUserMessageId: turn.clientUserMessageId,
      status: turn.status,
      completedAt: turn.completedAt,
      stoppedNotice: turn.stoppedNotice,
      optimisticCompletedAt,
      terminalObserved: false,
    }
    return turns.map((current, currentIndex) =>
      currentIndex === index
        ? {
            ...current,
            status: 'cancelled',
            completedAt: optimisticCompletedAt,
            stoppedNotice: true,
          }
        : current
    )
  })
  if (interrupted) {
    activeOptimisticInterruptionsByConversation.set(runtimeConversationKey(address), interrupted)
  }
  return interrupted
}

export function restoreOptimisticallyInterruptedRuntimeConversation(
  address: RuntimeTaskAddress,
  interruption: OptimisticRuntimeTurnInterruption
): WorkbenchMessage[] {
  const key = runtimeConversationKey(address)
  if (activeOptimisticInterruptionsByConversation.get(key) === interruption) {
    activeOptimisticInterruptionsByConversation.delete(key)
  }
  if (interruption.terminalObserved) {
    return projectRuntimeConversationMessages(
      key,
      turnsByConversation.get(key) ?? EMPTY_RUNTIME_CONVERSATION_TURNS
    )
  }
  return updateRuntimeConversationTurns(address, turns =>
    turns.map(turn =>
      runtimeTurnMatchesInterruption(turn, interruption)
        ? {
            ...turn,
            status: interruption.status,
            completedAt: interruption.completedAt,
            stoppedNotice: interruption.stoppedNotice,
          }
        : turn
    )
  )
}

export function settleOptimisticallyInterruptedRuntimeConversation(
  address: RuntimeTaskAddress,
  interruption: OptimisticRuntimeTurnInterruption
): void {
  const key = runtimeConversationKey(address)
  if (activeOptimisticInterruptionsByConversation.get(key) === interruption) {
    activeOptimisticInterruptionsByConversation.delete(key)
  }
}

function runtimeTurnMatchesInterruption(
  turn: RuntimeConversationTurn,
  interruption: OptimisticRuntimeTurnInterruption
): boolean {
  return (
    runtimeTurnMatchesInterruptionIdentity(turn, interruption) &&
    turn.status === 'cancelled' &&
    turn.completedAt === interruption.optimisticCompletedAt &&
    turn.stoppedNotice === true
  )
}

function runtimeTurnMatchesInterruptionIdentity(
  turn: RuntimeConversationTurn,
  interruption: OptimisticRuntimeTurnInterruption
): boolean {
  return interruption.turnId !== null
    ? turn.id === interruption.turnId
    : Boolean(interruption.clientUserMessageId) &&
        turn.clientUserMessageId === interruption.clientUserMessageId
}

function runtimeTerminalActionTargetsInterruption(
  turns: RuntimeConversationTurn[],
  interruption: OptimisticRuntimeTurnInterruption,
  subtaskId: string | undefined
): boolean {
  return (
    Boolean(subtaskId) &&
    turns.some(
      turn => turn.id === subtaskId && runtimeTurnMatchesInterruptionIdentity(turn, interruption)
    )
  )
}

export function markRuntimeConversationGuidanceInterrupted(
  address: RuntimeTaskAddress,
  clientGuidanceIds: Iterable<string>
): void {
  const key = runtimeConversationKey(address)
  const ids = interruptedGuidanceIdsByConversation.get(key) ?? new Set<string>()
  for (const id of clientGuidanceIds) ids.add(id)
  if (ids.size > 0) interruptedGuidanceIdsByConversation.set(key, ids)
}

export function takeInterruptedRuntimeConversationGuidance(
  address: RuntimeTaskAddress,
  clientGuidanceId: string
): boolean {
  const key = runtimeConversationKey(address)
  const ids = interruptedGuidanceIdsByConversation.get(key)
  if (!ids?.delete(clientGuidanceId)) return false
  if (ids.size === 0) interruptedGuidanceIdsByConversation.delete(key)
  return true
}

export function clearInterruptedRuntimeConversationGuidanceExcept(
  address: RuntimeTaskAddress,
  retainedClientGuidanceId: string
): void {
  const key = runtimeConversationKey(address)
  const ids = interruptedGuidanceIdsByConversation.get(key)
  if (!ids) return
  for (const id of ids) {
    if (id !== retainedClientGuidanceId) ids.delete(id)
  }
  if (ids.size === 0) interruptedGuidanceIdsByConversation.delete(key)
}

function findAppliedGuidanceMessage(
  messages: RuntimePaneQueuedMessage[],
  payload: RuntimeGuidanceAppliedPayload
): RuntimePaneQueuedMessage | undefined {
  const clientGuidanceId = payload.clientGuidanceId
  if (!clientGuidanceId) return undefined
  return messages.find(message => message.id === clientGuidanceId)
}

function isUnsettledTurn(turn: RuntimeConversationTurn): boolean {
  return turn.status === 'pending' || turn.status === 'streaming'
}

export function getRuntimeConversationQueuePaused(address: RuntimeTaskAddress): boolean {
  return getRuntimeConversationQueuePausedByKey(runtimeConversationKey(address))
}

export function getRuntimeConversationQueuePausedByKey(key: string): boolean {
  return touchEntry(queuedMessagesPausedByConversation, key) ?? false
}

export function cacheRuntimeConversationQueuePaused(address: RuntimeTaskAddress, paused: boolean) {
  cacheRuntimeConversationQueuePausedByKey(runtimeConversationKey(address), paused)
}

export function cacheRuntimeConversationQueuePausedByKey(key: string, paused: boolean) {
  const previous = queuedMessagesPausedByConversation.get(key) ?? false
  if (previous === paused) return
  if (!paused) {
    queuedMessagesPausedByConversation.delete(key)
  } else {
    cacheBoundedEntry(queuedMessagesPausedByConversation, key, true)
  }
  notifyRuntimeConversation(key)
}

function updateRuntimeConversationMetadata(
  address: RuntimeTaskAddress,
  update: (current: RuntimeConversationMetadata) => RuntimeConversationMetadata
): void {
  const key = runtimeConversationKey(address)
  const current = metadataByConversation.get(key) ?? EMPTY_RUNTIME_CONVERSATION_METADATA
  const next = update(current)
  if (next === current) return
  cacheBoundedEntry(metadataByConversation, key, next)
  notifyRuntimeConversation(key)
  notifyRuntimeConversationMetadata(key)
}

function updateRuntimeSubagentStatuses(
  current: RuntimeSubagentStatus[],
  activity: RuntimeSubagentActivityPayload
): RuntimeSubagentStatus[] {
  const agentPath = activity.agentPath.trim()
  if (!agentPath) return current

  const agentId = runtimeSubagentId(activity)
  const previousStatus = current.find(item => item.id === agentId)
  const nextStatus: RuntimeSubagentStatus = {
    id: agentId,
    agentId,
    agentPath,
    agentName:
      activity.agentName?.trim() || previousStatus?.agentName || runtimeSubagentName(agentId),
    status: normalizeRuntimeSubagentStatus(activity.status ?? activity.kind),
    kind: activity.kind,
    updatedAtMs: activity.occurredAtMs ?? Date.now(),
  }

  return [nextStatus, ...current.filter(item => item.id !== agentId)]
    .sort((left, right) => (right.updatedAtMs ?? 0) - (left.updatedAtMs ?? 0))
    .slice(0, MAX_RUNTIME_SUBAGENT_STATUSES)
}

function markRuntimeSubagentsSettled(current: RuntimeSubagentStatus[]): RuntimeSubagentStatus[] {
  let changed = false
  const settled = current.map(status => {
    if (status.status !== 'running') return status
    changed = true
    return {
      ...status,
      status: 'done' as const,
      updatedAtMs: Date.now(),
    }
  })
  return changed ? settled : current
}

function normalizeRuntimeSubagentStatus(
  value: string | undefined
): RuntimeSubagentStatus['status'] {
  const normalized = value?.replace(/_/g, '').toLowerCase()
  if (normalized === 'done' || normalized === 'completed' || normalized === 'taskcomplete') {
    return 'done'
  }
  if (normalized === 'interrupted' || normalized === 'cancelled' || normalized === 'canceled') {
    return 'interrupted'
  }
  return 'running'
}

function runtimeSubagentId(activity: RuntimeSubagentActivityPayload): string {
  const agentId = activity.agentId?.trim()
  if (agentId) return agentId

  const threadId = activity.agentThreadId?.trim()
  if (threadId) return threadId

  const agentPath = activity.agentPath.trim()
  if (agentPath.startsWith('thread:')) {
    return agentPath.slice('thread:'.length).trim() || agentPath
  }
  return agentPath
}

function runtimeSubagentName(agentId: string): string {
  const parts = agentId.split('/').filter(Boolean)
  const lastPart = parts.at(-1) ?? agentId
  if (!lastPart || lastPart.startsWith('019') || lastPart.length > 16) {
    return `Agent ${shortRuntimeAgentId(agentId)}`
  }
  return lastPart
}

function shortRuntimeAgentId(agentId: string): string {
  const normalized = agentId.replace(/^thread:/, '').trim()
  return normalized.length > 8 ? normalized.slice(-8) : normalized || 'subagent'
}

export function evictRuntimeConversation(address: RuntimeTaskAddress) {
  const key = runtimeConversationKey(address)
  // Explicit archival invalidates pending work; ordinary LRU/idle eviction does not.
  for (const operation of pendingConversationOperations) {
    if (runtimeConversationKey(operation.address) !== key) continue
    operation.current = false
    pendingConversationOperations.delete(operation)
  }
  activeOptimisticInterruptionsByConversation.delete(key)
  evictRuntimeConversationKey(key)
}

export function archiveRuntimeConversation(address: RuntimeTaskAddress) {
  markRuntimeConversationArchived(runtimeConversationKey(address))
  evictRuntimeConversation(address)
  notifyRuntimeConversation(runtimeConversationKey(address))
}

export function unmarkRuntimeConversationArchived(address: RuntimeTaskAddress) {
  const key = runtimeConversationKey(address)
  unmarkArchivedConversationKey(key)
  notifyRuntimeConversation(key)
}

export function clearRuntimeConversationCacheForTests() {
  pendingConversationOperations.forEach(operation => {
    operation.current = false
  })
  pendingConversationOperations.clear()
  activeOptimisticInterruptionsByConversation.clear()
  clearRuntimeConversationCacheStore()
  nextRuntimeGoalSnapshotVersion = 1
}

// Composer input needs immediate feedback. An incoming user message already
// has a turn ID and can share the next frame with its start notification.
export function isLocalComposerAction(action: RuntimePaneMessageAction): boolean {
  return action.type === 'user_added' && !action.subtaskId
}

function publishRuntimeConversationAction(
  key: string,
  action: RuntimePaneMessageAction,
  turns: RuntimeConversationTurn[]
): void {
  if (isStreamingConversationAction(action, turns)) {
    scheduleStreamingConversationNotification(key)
    return
  }
  cancelPendingStreamingNotification(key)
  notifyRuntimeConversation(key, action)
}

function isStreamingTextBlock(block: ProcessingBlock): boolean {
  return block.type === 'text' || block.type === 'thinking'
}

function isStreamingConversationAction(
  action: RuntimePaneMessageAction,
  turns: RuntimeConversationTurn[]
): boolean {
  if (action.type === 'assistant_chunk') return action.blocks?.every(isStreamingTextBlock) ?? true
  if (action.type === 'block_created') return isStreamingTextBlock(action.block)
  if (action.type !== 'block_updated' || action.snapshotBlock) return false

  const { toolOutputDelta, status, ...metadata } = action.updates
  if (
    toolOutputDelta !== undefined &&
    (status === undefined || status === 'streaming') &&
    !Object.keys(metadata).length
  )
    return true

  const turn = turns[findHistoryTurn(turns, action.subtaskId, 'last')]
  const item = turn?.items.find(item => item.id === action.blockId)
  return item?.type === 'block' && isStreamingTextBlock(item.block)
}

function touchEntry<T>(entries: Map<string, T>, key: string): T | undefined {
  const value = entries.get(key)
  if (value === undefined) return undefined
  entries.delete(key)
  entries.set(key, value)
  return value
}

function projectRuntimeConversationMessages(
  key: string,
  turns: RuntimeConversationTurn[]
): WorkbenchMessage[] {
  const cached = projectedMessagesByConversation.get(key)
  if (cached?.turns === turns) return cached.messages

  const messages = projectRuntimeConversationTurns(turns)
  cacheBoundedEntry(projectedMessagesByConversation, key, { turns, messages })
  return messages
}
