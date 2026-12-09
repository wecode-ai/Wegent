import { isRuntimeQueueBusyError } from '@wegent/collaboration/execution/runtimeConversationQueue'
import type { RuntimeTaskAddress } from '@/types/api'
import type { WorkbenchMessage } from '@/types/workbench'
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
