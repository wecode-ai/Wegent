import {
  activityExecutionDisplayStatus,
  isSingleActivityExecution,
  resolveActivityExecutionTurn,
} from '@wegent/chat-core/activity-execution-turn'
export { resolveActivityExecutionTurn } from '@wegent/chat-core/activity-execution-turn'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { getDesktopE2ERuntimeConfig } from '@/e2e/runtime-config'
import { logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'
import type { ProjectChatMessage } from '@/api/backend/projectChatSocket'
import { useRuntimeTaskLifecycle } from '@/features/workbench/runtimeTaskLifecycle'
import type { RuntimeConversationTurn } from '@/types/workbench'
import {
  getRuntimeConversationTurns,
  subscribeRuntimeConversation,
} from '@/features/workbench/runtimeConversationCache'

const EMPTY_TURNS: RuntimeConversationTurn[] = []

function createActivityExecutionReader(
  message: ProjectChatMessage | undefined,
  turnId: string | undefined,
  allowSingleTurn: boolean
) {
  const address = message?.runtimeAddress
  let cached:
    | { turns: RuntimeConversationTurn[]; turn: RuntimeConversationTurn | undefined }
    | undefined
  return () => {
    const turns = address ? getRuntimeConversationTurns(address) : EMPTY_TURNS
    if (cached?.turns === turns) return cached
    cached = {
      turns,
      turn: resolveActivityExecutionTurn(message, turns, turnId, allowSingleTurn),
    }
    return cached
  }
}

function executionKey(message: ProjectChatMessage) {
  return JSON.stringify([
    message.runtimeAddress?.deviceId,
    message.runtimeAddress?.taskId,
    message.messageId,
  ])
}

/** Remember only verified turn identity; statuses stay in the conversation cache. */
export function useActivityExecutionBinding(messages: ProjectChatMessage[], messageId?: string) {
  const [turnIds, setTurnIds] = useState<Record<string, string>>({})
  const activityMessage = messages.find(message => message.messageId === messageId)
  const getTurnId = (message: ProjectChatMessage) => turnIds[executionKey(message)]
  const onExecutionTurnIdentified = useCallback(
    (turnId: string) => {
      if (!activityMessage) return
      const key = executionKey(activityMessage)
      setTurnIds(current => (current[key] === turnId ? current : { ...current, [key]: turnId }))
    },
    [activityMessage]
  )
  return {
    getTurnId,
    overlay: {
      activityMessage,
      executionTurnId: activityMessage ? getTurnId(activityMessage) : undefined,
      singleExecution: isSingleActivityExecution(messages, activityMessage),
      onExecutionTurnIdentified,
    },
  }
}

/** Liveness may rule out running; it cannot prove an unmatched run succeeded. */
export function useActivityExecutionDisplayStatus(
  message: ProjectChatMessage | undefined,
  turnId?: string,
  allowSingleTurn = false,
  onTurnIdentified?: (turnId: string) => void
) {
  const address = message?.runtimeAddress
  const lifecycle = useRuntimeTaskLifecycle(address)
  const idle = Boolean(lifecycle?.execution.known && !lifecycle.derived.isBusy)
  const reportExecutionRead = useCallback(
    (turns: RuntimeConversationTurn[], turn: RuntimeConversationTurn | null) => {
      const config = getDesktopE2ERuntimeConfig()
      if (!config.controlUrl || config.disabled || !message?.runtimeAddress) return
      logRuntimeTaskCreateStage('runtime-activity-execution', {
        messageId: message.messageId,
        recordedStatus: message.status,
        triggerMessageId: message.triggerMessageId,
        deviceId: message.runtimeAddress.deviceId,
        taskId: message.runtimeAddress.taskId,
        boundTurnId: turnId,
        recordedTurnId: message.metadata?.runtime_turn_id,
        resolvedTurn: turn ? { id: turn.id, status: turn.status } : null,
        cachedTurns: turns.slice(-4).map(item => ({
          id: item.id,
          status: item.status,
          clientUserMessageId: item.clientUserMessageId,
        })),
        execution: lifecycle?.execution,
        nativeTurn: lifecycle?.turn,
        busy: lifecycle?.derived.isBusy,
      })
    },
    [message, turnId, lifecycle]
  )
  const readExecution = useMemo(
    () => createActivityExecutionReader(message, turnId, allowSingleTurn),
    [message, turnId, allowSingleTurn]
  )
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!address) return () => {}
      const observe = () => {
        const { turns, turn } = readExecution()
        reportExecutionRead(turns, turn ?? null)
        if (turn?.id) onTurnIdentified?.(turn.id)
      }
      const release = subscribeRuntimeConversation(address, () => {
        observe()
        listener()
      })
      observe()
      return release
    },
    [address, onTurnIdentified, readExecution, reportExecutionRead]
  )
  const getSnapshot = useCallback(() => {
    const { turns, turn } = readExecution()
    return activityExecutionDisplayStatus(message, turns, turn, idle)
  }, [readExecution, message, idle])
  // The activity controls observe execution status. The expanded transcript has
  // its own subscription for streaming content.
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
