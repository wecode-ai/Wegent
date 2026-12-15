import { isRuntimeQueueBusyError } from '@wegent/collaboration/execution/runtimeConversationQueue'
import type { RuntimeTaskAddress } from '@/types/api'
import type {
  QueuedWorkbenchMessage,
  RuntimeConversationTurn,
  WorkbenchMessage,
} from '@/types/workbench'
import i18n from '@/i18n'
import type { RuntimeTaskLifecycleSnapshot } from './runtimeTaskLifecycle'

export type RuntimePaneSendPhase = 'idle' | 'submitting' | 'awaiting_assistant'

export interface RuntimePaneStatus {
  sendPhase: RuntimePaneSendPhase
  workspaceCreationKind?: string
  activeAssistantMessage: WorkbenchMessage | null
  taskExecution: {
    known: boolean
    running: boolean
    continuable: boolean
    status: string | null
  }
  isSubmitting: boolean
  isCreatingTask: boolean
  isAwaitingAssistant: boolean
  isAssistantStreaming: boolean
  isPersistentTurnActive: boolean
  isResponseActive: boolean
  isBusy: boolean
  isWaitingForAssistantIndicator: boolean
  canSendQueuedMessage: boolean
}

export function isRuntimeTaskBusyError(error: string | null): boolean {
  return isRuntimeQueueBusyError(error, i18n.t('workbench.runtime_task_running_message'))
}

export function resolveRuntimePaneLifecycleAddress(
  currentRuntimeTask: RuntimeTaskAddress | null,
  retainedTranscriptTask: RuntimeTaskAddress | null | undefined
): RuntimeTaskAddress | null {
  return currentRuntimeTask ?? retainedTranscriptTask ?? null
}

export function isCreatingRuntimeTask(lifecycle: RuntimeTaskLifecycleSnapshot | null): boolean {
  return (
    lifecycle?.turn.phase === 'submitting' &&
    (!lifecycle.task || lifecycle.task.status === 'creating')
  )
}

// Use the executing task's selection. The composer can already be set for the next turn.
function isPersistentTurnActive(lifecycle: RuntimeTaskLifecycleSnapshot | null): boolean {
  // The executor can already accept guidance while an admitted turn starts.
  return (
    (lifecycle?.turn.phase === 'streaming' || lifecycle?.turn.phase === 'awaiting') &&
    (lifecycle.execution.phase === 'running' || lifecycle.execution.phase === 'starting') &&
    lifecycle.task?.runtime === 'codex' &&
    lifecycle.task.modelSelection?.options?.reasoning === 'persistent'
  )
}

export type PersistentTurnTiming =
  | { state: 'working'; startedAt?: number }
  | { state: 'sleeping'; wakeAt?: number }

export function persistentTurnTiming(
  lifecycle: RuntimeTaskLifecycleSnapshot | null,
  turn: RuntimeConversationTurn | undefined,
  previous?: PersistentTurnTiming | null
): PersistentTurnTiming | null {
  if (
    lifecycle?.turn.phase !== 'streaming' ||
    !isPersistentTurnActive(lifecycle) ||
    turn?.status !== 'streaming' ||
    (lifecycle.turn.id && lifecycle.turn.id !== turn.id)
  ) {
    return null
  }
  const last = turn.items.at(-1)
  const block = last?.type === 'block' ? last.block : undefined
  if (
    block?.type === 'tool' &&
    !block.parentToolUseId &&
    block.toolName === 'sleep' &&
    block.status !== 'done' &&
    block.status !== 'error'
  ) {
    // A sleep's duration is the requested delay. Only the native item status signals wakeup.
    const duration = block.toolInput?.duration_ms ?? block.durationMs
    const wakeAt =
      typeof duration === 'number' && duration >= 0 && Number.isFinite(block.createdAt + duration)
        ? block.createdAt + duration
        : undefined
    return previous?.state === 'sleeping' && previous.wakeAt === wakeAt
      ? previous
      : { state: 'sleeping', wakeAt }
  }
  // Pane subscribers compare snapshots by reference on every transcript update.
  return previous?.state === 'working' && previous.startedAt === turn.startedAt
    ? previous
    : { state: 'working', startedAt: turn.startedAt }
}

const EMPTY_INLINE_GUIDANCE_IDS: ReadonlySet<string> = new Set()

export function inlineGuidanceMessageIds(
  queuedMessages: readonly QueuedWorkbenchMessage[],
  activeTurn: RuntimeConversationTurn | undefined
): ReadonlySet<string> {
  if (!activeTurn?.items.length) return EMPTY_INLINE_GUIDANCE_IDS
  let sendingGuidanceIds: Set<string> | null = null
  for (const message of queuedMessages) {
    if (message.deliveryMode === 'guidance' && message.status === 'sending') {
      sendingGuidanceIds ??= new Set()
      sendingGuidanceIds.add(message.id)
    }
  }
  if (!sendingGuidanceIds) return EMPTY_INLINE_GUIDANCE_IDS
  let matched: Set<string> | null = null
  for (const item of activeTurn.items) {
    if (item.type !== 'user_message' || item.message.runtimeGuidance !== true) continue
    const id = item.message.id || item.id
    if (sendingGuidanceIds.has(id)) {
      matched ??= new Set()
      matched.add(id)
    }
  }
  return matched ?? EMPTY_INLINE_GUIDANCE_IDS
}

export function deriveRuntimePaneStatus({
  messages,
  currentRuntimeTask,
  lifecycle,
}: {
  messages: WorkbenchMessage[]
  currentRuntimeTask: RuntimeTaskAddress | null
  lifecycle: RuntimeTaskLifecycleSnapshot | null
}): RuntimePaneStatus {
  const tailMessage = !currentRuntimeTask && !lifecycle ? messages.at(-1) : undefined
  const hasPendingDraftMessage = tailMessage?.role === 'user' && tailMessage.status === 'pending'
  const turnPhase = lifecycle?.turn.phase ?? 'idle'
  const sendPhase: RuntimePaneSendPhase =
    turnPhase === 'submitting' || hasPendingDraftMessage
      ? 'submitting'
      : turnPhase === 'awaiting'
        ? 'awaiting_assistant'
        : 'idle'
  const activeAssistantMessage =
    turnPhase === 'streaming' ? (findActiveAssistantMessage(messages) ?? null) : null
  const isSubmitting = turnPhase === 'submitting' || hasPendingDraftMessage
  const isAwaitingAssistant = turnPhase === 'awaiting'
  const isAssistantStreaming = turnPhase === 'streaming'
  const isResponseActive = lifecycle?.derived.isTurnActive ?? false
  const isBusy = lifecycle?.derived.isBusy ?? false
  const running = lifecycle?.derived.isRunning ?? false
  const continuable = lifecycle?.continuable ?? false
  const settledResponseAwaitingExecution =
    turnPhase === 'idle' && lifecycle?.turn.outcome != null && lifecycle.goalStatus !== 'active'
  const taskStatus = lifecycle?.task?.status?.trim().toLowerCase() || null
  // A pre-dispatch cancellation has no native task status for the attempted turn.
  const cancelledIdleAdmission =
    !running &&
    !isBusy &&
    (lifecycle?.sendCancelled || lifecycle?.turn.outcome === 'cancelled') &&
    taskStatus !== 'archived'

  return {
    sendPhase,
    ...(lifecycle?.workspaceCreationKind
      ? { workspaceCreationKind: lifecycle.workspaceCreationKind }
      : {}),
    activeAssistantMessage,
    taskExecution: {
      known: lifecycle?.execution.known ?? false,
      running,
      continuable,
      status: cancelledIdleAdmission ? 'cancelled' : taskStatus,
    },
    isSubmitting,
    isCreatingTask: isCreatingRuntimeTask(lifecycle),
    isAwaitingAssistant,
    isAssistantStreaming,
    isPersistentTurnActive: isPersistentTurnActive(lifecycle),
    isResponseActive,
    isBusy,
    isWaitingForAssistantIndicator:
      isSubmitting ||
      isAwaitingAssistant ||
      (running &&
        !activeAssistantMessage &&
        !settledResponseAwaitingExecution &&
        lifecycle?.execution.phase !== 'continuing' &&
        lifecycle?.execution.phase !== 'recovering'),
    canSendQueuedMessage: Boolean(currentRuntimeTask) && continuable && !isBusy,
  }
}

export function findActiveAssistantMessage(
  messages: WorkbenchMessage[]
): WorkbenchMessage | undefined {
  return messages.findLast(
    message => message.role === 'assistant' && message.status === 'streaming'
  )
}

export function hasSettledAssistantMessage(messages: WorkbenchMessage[]): boolean {
  return (
    messages.some(message => message.role === 'assistant') && !findActiveAssistantMessage(messages)
  )
}
