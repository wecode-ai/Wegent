import { useMemo, useSyncExternalStore } from 'react'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import type { PaneTranscript } from '@/components/layout/workbenchPaneConversationPresentation'

export type LiveTranscript = Pick<PaneTranscript, 'subscribe' | 'getSnapshot'>
type Snapshot = ReturnType<LiveTranscript['getSnapshot']>

const noTranscript = () => null

export function useConversationSnapshot(transcript?: LiveTranscript) {
  const read = transcript?.getSnapshot ?? noTranscript
  return useSyncExternalStore(transcript?.subscribe ?? subscribeIdleResource, read, read)
}

// Mark the exact revisions that waited, including an append picked up by find
// before the deadline. Keep no history alive once a revision leaves the pane.
function bufferTranscript(source: LiveTranscript, interval: number) {
  const batched = new WeakSet<Snapshot['messages']>()
  let snapshot = source.getSnapshot()
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    batched,
    getSnapshot: () => (timer === undefined ? source.getSnapshot() : snapshot),
    subscribe(listener: () => void) {
      snapshot = source.getSnapshot()
      const flush = () => {
        const current = source.getSnapshot()
        const tail = current.messages.at(-1)
        if (
          timer !== undefined &&
          tail?.status === 'streaming' &&
          tail.id === snapshot.messages.at(-1)?.id
        ) {
          batched.add(current.messages)
        }
        clearTimeout(timer)
        timer = undefined
        snapshot = current
        listener()
      }
      const unsubscribe = source.subscribe(textOnly => {
        const before = snapshot.messages.at(-1)
        const { messages } = source.getSnapshot()
        const after = messages.at(-1)
        if (
          textOnly &&
          before?.role === 'assistant' &&
          before.content &&
          after?.id === before.id &&
          after.content.length > before.content.length
        ) {
          batched.add(messages)
          timer ??= setTimeout(flush, interval)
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
  return { snapshot, batched: Boolean(snapshot && buffer?.batched.has(snapshot.messages)) }
}
