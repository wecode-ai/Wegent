import { useMemo, useSyncExternalStore } from 'react'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { runtimeTurnTailRevisionKey } from '@wegent/chat-core/runtime-conversation-turns'
import { hasStableAssistantPreview } from '@wegent/collaboration/conversation'
import type { PaneTranscript } from '@/components/layout/workbenchPaneConversationPresentation'

export type LiveTranscript = Pick<PaneTranscript, 'subscribe' | 'getSnapshot'>
type Snapshot = ReturnType<LiveTranscript['getSnapshot']>

const noTranscript = () => null

export function useConversationSnapshot(transcript?: LiveTranscript) {
  const read = transcript?.getSnapshot ?? noTranscript
  return useSyncExternalStore(transcript?.subscribe ?? subscribeIdleResource, read, read)
}

// Keep the first visible batch for list geometry and smooth following. Subsequent
// edits to that same item only need the live row until its navigation preview changes.
function sameListPresentation(previous: Snapshot, current: Snapshot) {
  const before = previous.messages.at(-1)
  const after = current.messages.at(-1)
  const previousTurn = previous.turns.at(-1)
  const turn = current.turns.at(-1)
  return (
    before?.status === 'streaming' &&
    after?.status === 'streaming' &&
    before.id === after.id &&
    before.blocks === after.blocks &&
    previous.messages.length === current.messages.length &&
    previousTurn &&
    turn &&
    turn.id === after.turnId &&
    runtimeTurnTailRevisionKey(previousTurn) === runtimeTurnTailRevisionKey(turn) &&
    hasStableAssistantPreview(before.content, after.content)
  )
}

// Mark the exact revisions that waited, including an append picked up by find
// before the deadline. Keep no history alive once a revision leaves the pane.
function bufferTranscript(source: LiveTranscript, interval: number) {
  const batched = new WeakMap<Snapshot['messages'], Snapshot>()
  const rowListeners = new Set<() => void>()
  let snapshot = source.getSnapshot()
  let timer: ReturnType<typeof setTimeout> | undefined
  const read = () => (timer === undefined ? source.getSnapshot() : snapshot)
  return {
    batched,
    // Only the streaming row follows every published revision. React can retain
    // the list and its context until the layout or navigation preview changes.
    row: {
      getSnapshot: read,
      subscribe(listener: () => void) {
        rowListeners.add(listener)
        return () => rowListeners.delete(listener)
      },
    },
    getSnapshot() {
      const current = read()
      return batched.get(current.messages) ?? current
    },
    subscribe(listener: () => void) {
      snapshot = source.getSnapshot()
      const flush = (atDeadline = false) => {
        const current = source.getSnapshot()
        const tail = current.messages.at(-1)
        // The source may already contain a newer append whose notification is queued.
        if (
          timer !== undefined &&
          tail?.status === 'streaming' &&
          tail.id === snapshot.messages.at(-1)?.id
        ) {
          const previous = atDeadline && batched.get(snapshot.messages)
          batched.set(
            current.messages,
            previous && sameListPresentation(previous, current) ? previous : current
          )
        }
        clearTimeout(timer)
        timer = undefined
        snapshot = current
        listener()
        rowListeners.forEach(notify => notify())
      }
      const unsubscribe = source.subscribe(textOnly => {
        const before = snapshot.messages.at(-1)
        const current = source.getSnapshot()
        const { messages } = current
        const after = messages.at(-1)
        if (
          textOnly &&
          before?.role === 'assistant' &&
          before.content &&
          after?.id === before.id &&
          after.content.length > before.content.length
        ) {
          batched.set(messages, current)
          timer ??= setTimeout(flush, interval, true)
        } else {
          flush()
        }
      })
      return () => {
        unsubscribe()
        clearTimeout(timer)
        timer = undefined
      }
    },
  }
}

export function usePresentedTranscript(
  transcript: LiveTranscript | undefined,
  selected: Snapshot | null | undefined,
  interval = 0
) {
  const buffer = useMemo(
    () => (transcript && interval > 0 ? bufferTranscript(transcript, interval) : undefined),
    [transcript, interval]
  )
  const live = useConversationSnapshot(selected ? undefined : (buffer ?? transcript))
  const snapshot = selected ?? live
  const list = snapshot && buffer?.batched.get(snapshot.messages)
  const batch = useMemo(() => {
    if (!list || !buffer) return null
    // Find owns its selected revision, even when it was waiting for a flush.
    return selected ? { getSnapshot: () => selected, subscribe: subscribeIdleResource } : buffer.row
  }, [buffer, list, selected])
  return { snapshot, batch }
}
