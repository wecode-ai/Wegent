import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { TaskReplyCard } from '@wegent/collaboration/execution/taskCardReply'

interface IssueCommentDraft {
  text: string
  delivery?: { id: string; body: string }
  choices?: Record<string, number[]>
  replyTarget: TaskReplyCard | null
  replyFocusRequest: { rootId: string; scope: string } | null
}

const empty: IssueCommentDraft = { text: '', replyTarget: null, replyFocusRequest: null }
const drafts = new Map<string, IssueCommentDraft>()
const listeners = new Map<string, Set<() => void>>()

export function clearIssueCommentDraftsForTests() {
  drafts.clear()
  listeners.forEach(scoped => scoped.forEach(listener => listener()))
}

export function updateIssueCommentDraft(scope: string, patch: Partial<IssueCommentDraft>) {
  const current = drafts.get(scope) ?? empty
  const next = { ...current, ...patch }
  if (
    current.delivery === next.delivery &&
    current.text === next.text &&
    current.choices === next.choices &&
    current.replyTarget === next.replyTarget &&
    current.replyFocusRequest === next.replyFocusRequest
  )
    return
  if (current.text !== next.text || current.choices !== next.choices) delete next.delivery
  if (next.text || next.replyTarget || next.choices || next.delivery) drafts.set(scope, next)
  else drafts.delete(scope)
  listeners.get(scope)?.forEach(listener => listener())
}

export const getIssueCommentDraft = (scope: string) => drafts.get(scope) ?? empty

/** Retry an unacknowledged delivery with the same client ID for this draft revision. */
export function prepareCommentDelivery(scope: string, body: string) {
  const previous = getIssueCommentDraft(scope).delivery
  const delivery = previous?.body === body ? previous : { id: crypto.randomUUID(), body }
  updateIssueCommentDraft(scope, { delivery })
  return {
    id: delivery.id,
    acknowledge() {
      if (getIssueCommentDraft(scope).delivery === delivery)
        updateIssueCommentDraft(scope, { text: '', choices: undefined, delivery: undefined })
    },
  }
}

export interface NotificationReplySelection {
  id: string
  card: TaskReplyCard
}

function createIssueCommentDraftObserver(scope: string) {
  let selectedNotification: string | null = null
  return {
    getSnapshot: () => getIssueCommentDraft(scope),
    subscribe(listener: () => void, selection?: NotificationReplySelection | null) {
      const scoped = listeners.get(scope) ?? new Set<() => void>()
      scoped.add(listener)
      listeners.set(scope, scoped)
      if (selection && selectedNotification !== selection.id) {
        selectedNotification = selection.id
        updateIssueCommentDraft(scope, { replyTarget: selection.card, replyFocusRequest: null })
      }
      return () => {
        scoped.delete(listener)
        if (!scoped.size) listeners.delete(scope)
      }
    },
  }
}

/** Retain unfinished discussions across route unmounts for this app session. */
export function useIssueCommentDraft(scope: string, selection?: NotificationReplySelection | null) {
  const source = useMemo(() => createIssueCommentDraftObserver(scope), [scope])
  const subscribe = useCallback(
    (listener: () => void) => source.subscribe(listener, selection),
    [source, selection]
  )
  const draft = useSyncExternalStore(subscribe, source.getSnapshot, source.getSnapshot)
  const setText = useCallback((text: string) => updateIssueCommentDraft(scope, { text }), [scope])
  const setReplyTarget = useCallback(
    (replyTarget: TaskReplyCard | null) =>
      updateIssueCommentDraft(scope, {
        replyTarget,
        replyFocusRequest: replyTarget ? { rootId: replyTarget.root.messageId, scope } : null,
      }),
    [scope]
  )
  const beginReply = useCallback(
    (replyTarget: TaskReplyCard) =>
      updateIssueCommentDraft(scope, {
        replyTarget,
        replyFocusRequest: { rootId: replyTarget.root.messageId, scope },
      }),
    [scope]
  )
  return { ...draft, setText, setReplyTarget, beginReply }
}
