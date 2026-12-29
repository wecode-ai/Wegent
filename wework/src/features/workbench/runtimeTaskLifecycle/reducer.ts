import { dequal } from 'dequal'
import { isOtherRuntimeTurn, runtimeSnapshotTurnPhase } from '@wegent/chat-core/conversation-queue'
import {
  advancesHandoffSegment,
  isNewerRuntimeTaskSnapshotRevision,
  isRuntimeGoalExecutionActive,
  isRuntimeTaskAuthoritativeCompletion,
  isRuntimeTaskConfirmedActive,
  isStartupFailureFor,
  normalizeRuntimeTaskSummary,
  mergeRuntimeTaskSnapshotMetadata,
  isRuntimeTurnRunningStatus,
} from './projection'
import type { RuntimeTaskLifecycleEvent, RuntimeTaskLifecycleState } from './types'

function reduceNativeSnapshot(
  state: RuntimeTaskLifecycleState,
  event: Extract<RuntimeTaskLifecycleEvent, { type: 'executor_snapshot_received' }>,
  handoffAddress: RuntimeTaskLifecycleState['address'] | null
): RuntimeTaskLifecycleState {
  const incoming = event.task.executionState
  const previous = handoffAddress ? undefined : state.task?.executionState
  const advances = incoming && (!previous || BigInt(incoming.revision) > BigInt(previous.revision))
  const task = !state.task
    ? event.task
    : advances
      ? mergeRuntimeTaskSnapshotMetadata(event.task, state.task)
      : mergeRuntimeTaskSnapshotMetadata(state.task, event.task)
  const execution = task.executionState
  // A rejection can advance persisted metadata without starting a native turn.
  const startupRejected =
    execution?.phase === 'idle' &&
    state.activeTurnId === null &&
    (state.expectedExecutorRunning === true || state.executionPhase === 'queued') &&
    isStartupFailureFor(task, state.requestedMessageId)
  if (!execution || (!advances && !startupRejected)) {
    return task === state.task ? state : { ...state, task }
  }
  // An idle revision for the previous turn cannot settle a new admission.
  const sameIdleTurn =
    execution.phase === 'idle' &&
    (previous
      ? previous.phase === 'idle' &&
        previous.epoch === execution.epoch &&
        previous.latestTurnId === execution.latestTurnId &&
        previous.executionOutcome === execution.executionOutcome
      : state.latestTurnId === execution.latestTurnId)
  const pendingAdmission =
    sameIdleTurn &&
    (state.turnPhase === 'submitting' || state.turnPhase === 'awaiting') &&
    !startupRejected
  return {
    ...state,
    // Keep the first snapshot detached from its caller. Subsequent turn events
    // reuse the indexed address without rewriting the active-turn and task ID indexes.
    address:
      handoffAddress ??
      (previous && state.address === event.address
        ? state.address
        : mergeAddress(state.address, event.address)),
    task,
    executionPhase: pendingAdmission ? state.executionPhase : execution.phase,
    turnPhase: pendingAdmission ? state.turnPhase : runtimeSnapshotTurnPhase(execution),
    activeTurnId: execution.turnId,
    latestTurnId: execution.latestTurnId,
    turnOutcome: pendingAdmission ? state.turnOutcome : execution.outcome,
    sendCancelled: sameIdleTurn && state.sendCancelled,
    goalStatus: task.goalStatus ?? null,
    interactionStatus: task.interactionStatus ?? null,
    hasAuthoritativeGoalStatus: true,
    continuable: task.continuable !== false,
    expectedExecutorRunning: pendingAdmission ? state.expectedExecutorRunning : null,
  }
}

export function reduceRuntimeTaskLifecycle(
  state: RuntimeTaskLifecycleState,
  event: RuntimeTaskLifecycleEvent
): RuntimeTaskLifecycleState {
  // A failure snapshot can arrive before the RPC or a silent retry's local admission.
  if (
    (event.type === 'send_requested' ||
      event.type === 'send_accepted' ||
      event.type === 'send_queued') &&
    isStartupFailureFor(state.task, event.clientUserMessageId)
  )
    return state
  // RPC completion cannot settle native execution or the task's aggregate pending inputs.
  if (
    state.task?.executionState &&
    [
      'executor_started',
      'executor_settled',
      'turn_started',
      'turn_settled',
      'turn_recovered',
      'user_input_responded',
    ].includes(event.type)
  ) {
    return state
  }
  switch (event.type) {
    case 'executor_replaced':
      return {
        ...state,
        task: state.task
          ? { ...state.task, executionState: undefined, cachedProjection: true }
          : null,
        executionPhase: 'unknown',
        sendCancelled: false,
        turnPhase: 'idle',
        activeTurnId: null,
        expectedExecutorRunning: null,
      }
    case 'executor_snapshot_received': {
      // Task lists can omit the origin even when their execution state is newer.
      const previousOrigin = state.task?.runtimeHandle?.origin
      const task =
        state.task?.taskId === event.task.taskId &&
        previousOrigin != null &&
        !Object.hasOwn(event.task.runtimeHandle ?? {}, 'origin')
          ? {
              ...event.task,
              runtimeHandle: { ...event.task.runtimeHandle, origin: previousOrigin },
            }
          : event.task
      const handoffAddress = advancesHandoffSegment(state.task, task)
        ? {
            ...state.address,
            ...event.address,
            runtime: task.runtime,
            threadId: task.threadId ?? null,
            runtimeHandle: task.runtimeHandle,
          }
        : null
      if (task.executionState || (state.task?.executionState && !handoffAddress)) {
        return reduceNativeSnapshot(state, { ...event, task }, handoffAddress)
      }
      const goalExecutionActive = isRuntimeGoalExecutionActive(event.task)
      const snapshotRunning =
        event.task.running === true || goalExecutionActive
          ? true
          : typeof event.task.running === 'boolean'
            ? false
            : null
      const expectedRunning = state.expectedExecutorRunning
      const hasIdentifiedActiveTurn = state.turnPhase === 'streaming' && state.activeTurnId !== null
      const terminalStatus = isTerminalTaskStatus(event.task.status)
      const queuedStatus = isQueuedTaskStatus(event.task.status)
      // The commit precedes scheduling. Its idle fields belong to the outgoing
      // turn, so adopt the new binding without settling the local admission.
      if (
        task.activeSegmentId &&
        !snapshotRunning &&
        !queuedStatus &&
        (state.turnPhase === 'submitting' ||
          state.turnPhase === 'awaiting' ||
          state.executionPhase === 'queued') &&
        !isStartupFailureFor(task, state.requestedMessageId)
      ) {
        if (handoffAddress) return { ...state, address: handoffAddress, task }
        // An admission receipt can precede a replay of the same commit.
        if (
          state.task?.activeSegmentId === task.activeSegmentId &&
          state.task.snapshotRevision &&
          task.snapshotRevision &&
          !isNewerRuntimeTaskSnapshotRevision(task.snapshotRevision, state.task.snapshotRevision)
        )
          return state
      }
      const completionAdvanced =
        isRuntimeTaskAuthoritativeCompletion(event.task) &&
        event.task.completedAt !== state.task?.completedAt
      const terminalSnapshotAdvanced =
        terminalStatus &&
        (!isTerminalTaskStatus(state.task?.status) ||
          event.task.status !== state.task?.status ||
          completionAdvanced)
      const awaitingContinuationAdmission =
        state.executionPhase === 'starting' &&
        state.task !== null &&
        isRuntimeTaskAuthoritativeCompletion(state.task)
      const snapshotConfirmsSettlement =
        terminalStatus &&
        ((expectedRunning === true &&
          state.activeTurnId === null &&
          isStartupFailureFor(task, state.requestedMessageId)) ||
          (!awaitingContinuationAdmission &&
            (!hasIdentifiedActiveTurn || completionAdvanced) &&
            (expectedRunning !== true || terminalSnapshotAdvanced)))
      const transitionMismatch =
        snapshotRunning !== null && expectedRunning !== null && snapshotRunning !== expectedRunning
      const snapshotConfirmsAutonomousTurn = isRuntimeTaskConfirmedActive(event.task)
      const snapshotTurnId =
        typeof event.task.runtimeHandle?.lastTurnId === 'string'
          ? event.task.runtimeHandle.lastTurnId
          : null
      const snapshotTurnAlreadySettled =
        snapshotTurnId !== null &&
        snapshotTurnId === state.latestTurnId &&
        state.turnOutcome !== null
      const snapshotRevivesSettledTaskWithoutIntent =
        (Boolean(state.task && isRuntimeTaskAuthoritativeCompletion(state.task)) ||
          (state.executionPhase === 'idle' && state.expectedExecutorRunning === false)) &&
        isRuntimeTaskConfirmedActive(event.task) &&
        state.goalStatus !== null &&
        state.goalStatus !== 'active' &&
        state.expectedExecutorRunning !== true
      if (snapshotRevivesSettledTaskWithoutIntent) {
        return state
      }
      if (
        snapshotTurnAlreadySettled &&
        snapshotConfirmsAutonomousTurn &&
        state.executionPhase === 'idle' &&
        expectedRunning !== true &&
        !goalExecutionActive
      ) {
        return state
      }
      if (
        transitionMismatch &&
        !queuedStatus &&
        !snapshotConfirmsAutonomousTurn &&
        !snapshotConfirmsSettlement
      ) {
        return state
      }

      const executionPhase = goalExecutionActive
        ? 'running'
        : queuedStatus
          ? 'queued'
          : terminalStatus || snapshotRunning === false
            ? 'idle'
            : snapshotRunning === true
              ? 'running'
              : state.executionPhase
      const restoredTurnId =
        !hasIdentifiedActiveTurn &&
        !snapshotTurnAlreadySettled &&
        snapshotConfirmsAutonomousTurn &&
        isRuntimeTurnRunningStatus(event.task.turnStatus)
          ? snapshotTurnId
          : null
      const turnPhase =
        queuedStatus || terminalStatus || snapshotRunning === false
          ? 'idle'
          : restoredTurnId
            ? 'streaming'
            : state.turnPhase
      const activeTurnId =
        queuedStatus || terminalStatus || snapshotRunning === false
          ? null
          : (state.activeTurnId ?? restoredTurnId)
      const hasInteractionStatus = Object.hasOwn(event.task, 'interactionStatus')
      const snapshotInteractionStatus = hasInteractionStatus
        ? (event.task.interactionStatus ?? null)
        : state.interactionStatus
      const interactionStatus =
        terminalStatus && snapshotInteractionStatus !== 'awaitingUserReply'
          ? null
          : snapshotInteractionStatus

      const nextState: RuntimeTaskLifecycleState = {
        ...state,
        address: handoffAddress ?? mergeAddress(state.address, event.address),
        task,
        executionPhase,
        turnPhase,
        turnOutcome: restoredTurnId ? null : state.turnOutcome,
        sendCancelled:
          state.sendCancelled &&
          executionPhase === 'idle' &&
          (snapshotTurnId === null || snapshotTurnId === state.latestTurnId),
        activeTurnId,
        latestTurnId:
          typeof event.task.runtimeHandle?.lastTurnId === 'string'
            ? event.task.runtimeHandle.lastTurnId
            : state.latestTurnId,
        interactionStatus,
        goalStatus:
          event.task.goalStatus === undefined || state.hasAuthoritativeGoalStatus
            ? state.goalStatus
            : event.task.goalStatus,
        hasAuthoritativeGoalStatus:
          state.hasAuthoritativeGoalStatus || event.task.goalStatus === null,
        continuable: event.task.continuable !== false,
        expectedExecutorRunning:
          snapshotRunning !== null && event.task.optimistic !== true ? null : expectedRunning,
      }
      return dequal(state, nextState) ? state : nextState
    }

    case 'send_requested':
      return {
        ...state,
        requestedMessageId: event.clientUserMessageId,
        ...(event.workspaceCreationKind
          ? { workspaceCreationKind: event.workspaceCreationKind }
          : {}),
        executionPhase: 'starting',
        turnPhase: 'submitting',
        turnOutcome: null,
        sendCancelled: false,
        expectedExecutorRunning: true,
        interactionStatus:
          state.interactionStatus === 'awaitingUserReply' ? state.interactionStatus : null,
        unread: false,
      }

    case 'send_accepted':
      return state.expectedExecutorRunning === true
        ? {
            ...state,
            executionPhase: 'running',
            turnPhase: state.turnPhase === 'streaming' ? 'streaming' : 'awaiting',
            turnOutcome: null,
            expectedExecutorRunning: true,
          }
        : state

    case 'send_queued': {
      const executorAlreadyActive = state.task?.running === true || state.activeTurnId !== null
      if (executorAlreadyActive) {
        return {
          ...state,
          executionPhase: 'running',
          turnPhase: state.activeTurnId ? 'streaming' : state.turnPhase,
          expectedExecutorRunning: true,
        }
      }
      return {
        ...state,
        task: state.task
          ? {
              ...state.task,
              running: false,
              status: 'queued',
              ...(event.queuePosition === undefined
                ? {}
                : { queuePosition: event.queuePosition ?? undefined }),
            }
          : state.task,
        executionPhase: 'queued',
        turnPhase: 'idle',
        activeTurnId: null,
        expectedExecutorRunning: false,
      }
    }

    case 'pending_send_cancelled': {
      // The receipt settles the current admission before it has a native turn.
      if (
        state.activeTurnId !== null ||
        state.task?.running === true ||
        (state.task?.executionState && state.task.executionState.phase !== 'idle') ||
        (state.turnPhase !== 'submitting' && state.turnPhase !== 'awaiting')
      ) {
        return state
      }
      return {
        ...state,
        executionPhase: 'idle',
        turnPhase: 'idle',
        turnOutcome: state.task?.executionState?.outcome ?? state.turnOutcome,
        sendCancelled: true,
        expectedExecutorRunning: false,
      }
    }

    case 'send_rejected': {
      const executorAlreadyConfirmed =
        state.executionPhase === 'running' || state.turnPhase === 'streaming'
      return executorAlreadyConfirmed
        ? state
        : {
            ...state,
            executionPhase: 'idle',
            turnPhase: 'idle',
            expectedExecutorRunning: false,
          }
    }

    case 'send_blocked_by_active_turn':
      return {
        ...state,
        executionPhase: 'running',
        turnPhase: 'idle',
        activeTurnId: null,
        expectedExecutorRunning: null,
      }

    case 'stop_requested':
      return {
        ...state,
        executionPhase: state.executionPhase === 'idle' ? 'idle' : 'stopping',
      }

    case 'stop_rejected':
      return {
        ...state,
        executionPhase: state.executionPhase === 'stopping' ? 'running' : state.executionPhase,
      }

    case 'executor_started':
      return {
        ...state,
        sendCancelled: false,
        executionPhase: 'running',
        turnOutcome: null,
        expectedExecutorRunning: true,
        unread: false,
      }

    case 'executor_settled':
      return {
        ...state,
        executionPhase: 'idle',
        turnPhase: 'idle',
        activeTurnId: null,
        expectedExecutorRunning: false,
      }

    case 'turn_started':
      return {
        ...state,
        sendCancelled: false,
        executionPhase: 'running',
        turnPhase: 'streaming',
        turnOutcome: null,
        activeTurnId: event.turnId ?? null,
        latestTurnId: event.turnId ?? state.latestTurnId,
        expectedExecutorRunning: true,
        unread: false,
      }

    case 'turn_settled': {
      if (isOtherRuntimeTurn(state.activeTurnId, event.turnId)) {
        return state
      }
      return {
        ...state,
        executionPhase: state.goalStatus === 'complete' ? 'idle' : state.executionPhase,
        turnPhase: 'idle',
        turnOutcome: event.outcome ?? state.turnOutcome,
        activeTurnId: null,
        latestTurnId: event.turnId ?? state.activeTurnId ?? state.latestTurnId,
        expectedExecutorRunning: state.goalStatus === 'complete' ? false : null,
      }
    }

    case 'turn_recovered':
      return event.streaming
        ? {
            ...state,
            sendCancelled: false,
            executionPhase: 'running',
            turnPhase: 'streaming',
            turnOutcome: null,
            activeTurnId: event.turnId ?? null,
            latestTurnId: event.turnId ?? state.latestTurnId,
            expectedExecutorRunning: true,
          }
        : state

    case 'user_input_requested':
      return {
        ...state,
        ...(event.delivery === 'async'
          ? { interactionStatus: 'awaitingUserReply' as const }
          : {
              executionPhase: 'running' as const,
              interactionStatus: 'waitingForUserInput' as const,
              expectedExecutorRunning: true,
            }),
      }

    case 'user_input_responded':
      return state.interactionStatus === null
        ? state
        : state.interactionStatus === 'awaitingUserReply'
          ? { ...state, interactionStatus: null }
          : {
              ...state,
              interactionStatus: null,
              executionPhase: 'running',
              turnPhase: state.turnPhase === 'idle' ? 'awaiting' : state.turnPhase,
              expectedExecutorRunning: true,
            }

    case 'goal_status_received': {
      if (state.task?.executionState) {
        if (state.hasAuthoritativeGoalStatus && state.goalStatus === event.goalStatus) return state
        return { ...state, goalStatus: event.goalStatus, hasAuthoritativeGoalStatus: true }
      }
      // Goal events also supersede the cached task's autonomous execution hint.
      // Otherwise an idle transcript inherits that hint and cannot confirm completion.
      const task = state.task
        ? normalizeRuntimeTaskSummary({
            ...state.task,
            goalStatus: event.goalStatus,
            ...(event.goalStatus !== 'active' ? { goalExecutionStatus: null } : {}),
          })
        : null
      const goalJustSettled =
        state.goalStatus === 'active' &&
        event.goalStatus !== null &&
        event.goalStatus !== 'active' &&
        (event.goalStatus !== 'complete' || state.turnPhase === 'idle')
      return goalJustSettled
        ? {
            ...state,
            task,
            executionPhase: 'idle',
            turnPhase: 'idle',
            activeTurnId: null,
            interactionStatus:
              state.interactionStatus === 'awaitingUserReply' ? state.interactionStatus : null,
            goalStatus: event.goalStatus,
            hasAuthoritativeGoalStatus: true,
            expectedExecutorRunning: false,
          }
        : {
            ...state,
            task,
            goalStatus: event.goalStatus,
            hasAuthoritativeGoalStatus: true,
          }
    }

    case 'marked_read':
      return state.unread ? { ...state, unread: false } : state

    case 'marked_unread':
      return state.unread ? state : { ...state, unread: true }
  }
}

function isQueuedTaskStatus(status: string | null | undefined): boolean {
  return status?.trim().toLowerCase() === 'queued'
}

function isTerminalTaskStatus(status: string | null | undefined): boolean {
  const normalized = status?.replace(/[_-]/g, '').trim().toLowerCase()
  return Boolean(
    normalized &&
    ['done', 'complete', 'completed', 'failed', 'error', 'cancelled', 'canceled'].includes(
      normalized
    )
  )
}

function mergeAddress(
  current: RuntimeTaskLifecycleState['address'],
  incoming: RuntimeTaskLifecycleState['address']
): RuntimeTaskLifecycleState['address'] {
  return {
    ...current,
    ...incoming,
    threadId: incoming.threadId ?? current.threadId,
    workspacePath: incoming.workspacePath ?? current.workspacePath,
    runtimeHandle: incoming.runtimeHandle ?? current.runtimeHandle,
  }
}
