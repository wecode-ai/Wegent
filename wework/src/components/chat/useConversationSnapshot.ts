import { useMemo, useSyncExternalStore } from 'react'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { runtimeTurnTailRevisionKey } from '@wegent/chat-core/runtime-conversation-turns'
import { hasStableAssistantPreview } from '@wegent/collaboration/conversation'
import type { PaneTranscript } from '@/components/layout/workbenchPaneConversationPresentation'

export type LiveTranscript = Pick<PaneTranscript, 'subscribe' | 'getSnapshot' | 'flushPending'>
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

// The list and the active row share one subscription and one publication deadline.
// Keep the list snapshot stable while only the row's visible content changes.
function bufferTranscript(source: LiveTranscript, interval: number) {
  let batched = false
  let list = source.getSnapshot()
  let current = list
  let pending: Snapshot | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const listeners = new Set<() => void>()
  const row = {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  const read = () => {
    const latest = source.getSnapshot()
    return timer !== undefined || latest === current ? list : latest
  }
  return {
    row,
    getSnapshot: read,
    isBatched: (value: Snapshot) => value === pending || (value === list && batched),
    isPublished: (value: Snapshot) => value === list,
    subscribe(listener: () => void) {
      const flush = (atDeadline = false) => {
        if (atDeadline) {
          source.flushPending?.()
          // A structural update can flush synchronously during publication.
          if (timer === undefined) return
        }
        const latest = source.getSnapshot()
        const tail = latest.messages.at(-1)
        const wasBatched = batched
        batched =
          timer !== undefined &&
          tail?.status === 'streaming' &&
          tail.id === current.messages.at(-1)?.id
        clearTimeout(timer)
        timer = undefined
        pending = undefined
        current = latest
        if (atDeadline && wasBatched && batched && sameListPresentation(list, latest)) {
          listeners.forEach(notify => notify())
        } else {
          list = latest
          listener()
        }
      }
      if (source.getSnapshot() !== current) flush()
      const unsubscribe = source.subscribe(textOnly => {
        const before = current.messages.at(-1)
        const next = source.getSnapshot()
        // The deadline can consume an append before its queued notification arrives.
        if (next === current) return
        const after = next.messages.at(-1)
        if (
          textOnly &&
          before?.role === 'assistant' &&
          before.content &&
          after?.id === before.id &&
          after.content.length > before.content.length
        ) {
          pending = next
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
  // Search can expose an append before the publication deadline. Until the
  // buffer catches up, keep the same revision visible across search transitions.
  const batch = useMemo(() => {
    if (!snapshot || !buffer?.isBatched(snapshot)) return null
    return !selected && buffer.isPublished(snapshot)
      ? buffer.row
      : { getSnapshot: () => snapshot, subscribe: subscribeIdleResource }
  }, [buffer, selected, snapshot])
  return { snapshot, batch }
}
