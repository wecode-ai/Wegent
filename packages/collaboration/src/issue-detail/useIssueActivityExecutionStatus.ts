import { useMemo, useState, useSyncExternalStore } from 'react'
import type { ProjectChatMessage } from '@wegent/chat-core'
import { activityExecutionDisplayStatus } from '@wegent/chat-core/activity-execution-turn'
import { useRuntimeConversationScope } from '../conversation/runtimeConversationScopeContext'
import type { RuntimeConversationSnapshot } from '@wegent/chat-core/runtime-conversation-session'
import { resolveObservedActivityTurn } from '../conversation/activityExecutionObservation'
import { turnStatus } from './issueThreads'
import { reconcileExecutionStatus } from './executionStatus'

const subscribeEmpty = () => () => {}
const getEmpty = () => undefined

/** Observe the same conversation as the viewer without loading every historical run. */
export function useIssueActivityExecutionStatus(
  message: ProjectChatMessage | undefined,
  singleExecution = false,
  viewerSnapshot?: RuntimeConversationSnapshot,
  persistedStatus?: string | null
) {
  const scope = useRuntimeConversationScope()
  // An authenticated start already has its own lifecycle. Do not subscribe
  // every historical wake-up to the same conversation.
  const receipt = message && turnStatus(message)
  const key = JSON.stringify([
    message?.runtimeAddress?.deviceId,
    message?.runtimeAddress?.taskId,
    message?.runtimeAddress?.projectSession?.projectId,
    message?.runtimeAddress?.projectSession?.issueId,
    message?.messageId,
  ])
  const observation = useMemo(
    () =>
      !receipt && scope && message?.runtimeAddress
        ? scope.observeActivity(key, message, singleExecution)
        : undefined,
    [scope, key, message, singleExecution, receipt]
  )
  const cached = useSyncExternalStore(
    observation?.subscribe ?? subscribeEmpty,
    observation?.getSnapshot ?? getEmpty,
    observation?.getSnapshot ?? getEmpty
  )
  // Only reconcile a captured running receipt once the open viewer settles.
  // Streaming deltas must not repeatedly scan the shared conversation.
  const latestStatus = viewerSnapshot?.turns.at(-1)?.status
  const settledViewer =
    receipt === 'streaming' &&
    (viewerSnapshot?.running === false ||
      (latestStatus && ['done', 'completed', 'failed', 'cancelled', 'interrupted'].includes(latestStatus)))
  const snapshot = !receipt ? viewerSnapshot ?? cached : settledViewer ? viewerSnapshot : undefined
  const [binding, setBinding] = useState<{
    key: string
    turnId: string
  } | null>(null)
  const turns = snapshot?.turns ?? []
  const turn = resolveObservedActivityTurn(
    message,
    snapshot,
    scope ? scope.getActivityTurnId(key) : binding?.key === key ? binding.turnId : undefined,
    !receipt && singleExecution
  )
  if (!scope && turn?.id && (binding?.key !== key || binding.turnId !== turn.id)) {
    setBinding({ key, turnId: turn.id })
  }
  const observedStatus = activityExecutionDisplayStatus(
    message,
    turns,
    turn,
    snapshot?.running === false
  )
  return {
    turn,
    status:
      receipt === 'streaming' && turn
        ? turn.status
        : receipt ?? reconcileExecutionStatus(persistedStatus, observedStatus),
  }
}
