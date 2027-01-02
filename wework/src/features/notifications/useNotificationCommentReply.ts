import { useContext, useMemo } from 'react'
import { useIssueCommentDraft } from '@/features/todo/useIssueCommentDraft'
import type { TaskReplyCard } from '@wegent/collaboration/execution/taskCardReply'
import { useNotificationEntity } from './NotificationEntityContext'
import { PendingQueueContext, useRuntimeInteractions } from './RuntimeInteractionsContext'
import { canReplyWithText, canReplyToInteraction } from './runtimeInteractions'
import type { RuntimePaneQueuedMessage } from '@wegent/chat-core/conversation-queue'
import type { TaskCardDispatchResult } from '@wegent/collaboration/execution/taskCardReply'

/** Bind an original Issue reply composer to its notification's existing coordination. */
export function useNotificationCommentReply<T extends TaskReplyCard>({
  projectId,
  issueId,
  store,
  cards,
  draftScope,
}: {
  projectId: string
  issueId: string
  store?: 'local' | 'backend'
  cards: T[]
  draftScope: string
}) {
  const entity = useNotificationEntity()
  const interactions = useRuntimeInteractions()
  const queue = useContext(PendingQueueContext)
  // A private question can link to the Issue without addressing a public thread.
  const scope =
    entity?.rootCommentId &&
    entity.projectId === projectId &&
    entity.issueId === issueId &&
    entity.store === store
      ? entity
      : null
  const item = scope && queue?.pendingById.get(scope.id)
  const rootId =
    item && (item.cached || canReplyWithText(item.payload)) ? scope?.rootCommentId : undefined
  const card = useMemo(
    () => (rootId ? cards.find(card => card.root.messageId === rootId) : undefined),
    [cards, rootId]
  )
  const { replyTarget } = useIssueCommentDraft(
    draftScope,
    scope && card ? { id: scope.id, card } : null
  )
  if (!scope || !rootId || !interactions || !item) return null
  const ownsRequest = Boolean(
    item.project &&
    item.project.projectId === scope.projectId &&
    item.project.issueId === scope.issueId &&
    item.project.store === scope.store &&
    item.project.rootCommentId === scope.rootCommentId
  )
  return {
    id: scope.id,
    rootId,
    composing: replyTarget?.root.messageId === rootId,
    draft: ownsRequest ? (interactions.drafts[scope.id] ?? '') : '',
    error: interactions.errors[scope.id],
    disabled: !ownsRequest || !canReplyToInteraction(item),
    busy: interactions.busy.has(scope.id),
    setDraft: (text: string) => {
      if (ownsRequest) interactions.setDraft(scope.id, text)
    },
  }
}

/** A queued answer keeps its exact request identity even when the visible entity changes. */
export function useNotificationCommentDispatch({
  projectId,
  issueId,
  store,
}: {
  projectId: string
  issueId: string
  store: 'local' | 'backend'
}) {
  const interactions = useRuntimeInteractions()
  const queue = useContext(PendingQueueContext)
  return async (
    rootId: string,
    reply: RuntimePaneQueuedMessage,
    send: (humanRequestId?: string) => Promise<TaskCardDispatchResult>
  ): Promise<TaskCardDispatchResult> => {
    if (!reply.interactionId) return send()
    const item = queue?.pendingById.get(reply.interactionId)
    const binding = item?.project
    if (
      !item ||
      !interactions ||
      !binding ||
      !canReplyToInteraction(item) ||
      binding.projectId !== projectId ||
      binding.issueId !== issueId ||
      binding.store !== store ||
      binding.rootCommentId !== rootId
    )
      return { ok: false, persisted: false }
    let result: TaskCardDispatchResult | undefined
    await interactions.respond(item, reply.content, {
      send: async () => {
        result = await send(item.sharedRequest?.id)
        return result.ok
      },
    })
    return result ?? { ok: false, persisted: false }
  }
}
