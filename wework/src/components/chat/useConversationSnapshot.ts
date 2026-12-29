import { useMemo, useSyncExternalStore } from 'react'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { runtimeTurnTailRevisionKey } from '@wegent/chat-core/runtime-conversation-turns'
import { hasStableAssistantPreview } from '@wegent/collaboration/conversation'
import type { PaneTranscript } from '@/components/layout/workbenchPaneConversationPresentation'

export type LiveTranscript = Pick<PaneTranscript, 'subscribe' | 'readDisplaySnapshot'>
type Snapshot = ReturnType<LiveTranscript['readDisplaySnapshot']>

const noTranscript = () => null

export function useConversationSnapshot(transcript?: LiveTranscript) {
  const read = transcript?.readDisplaySnapshot ?? noTranscript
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
  let snapshot = source.readDisplaySnapshot()
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    batched,
    readDisplaySnapshot: () => (timer === undefined ? source.readDisplaySnapshot() : snapshot),
    subscribe(listener: () => void) {
      snapshot = source.readDisplaySnapshot()
      const flush = (atDeadline = false) => {
        const current = source.readDisplaySnapshot(atDeadline)
        const tail = current.messages.at(-1)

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
      }
      const unsubscribe = source.subscribe(textOnly => {
        const before = snapshot.messages.at(-1)
        const current = source.readDisplaySnapshot()
        const { messages } = current
        // A regular notification may catch up with an append already painted.
        if (messages === snapshot.messages && current.turns === snapshot.turns) return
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
  const message = list && snapshot?.messages.at(-1)
  const batch = useMemo(
    () => (message ? { message, turn: snapshot?.turns.at(-1) } : null),
    [message, snapshot]
  )
  return { snapshot: selected ?? list ?? snapshot, batch }
}
