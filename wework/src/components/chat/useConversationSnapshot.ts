import { useSyncExternalStore } from 'react'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import type { PaneTranscript } from '@/components/layout/workbenchPaneConversationPresentation'

export type LiveTranscript = Pick<PaneTranscript, 'subscribe' | 'getSnapshot'>

const noTranscript = () => null

export function useConversationSnapshot(transcript?: LiveTranscript) {
  const read = transcript?.getSnapshot ?? noTranscript
  return useSyncExternalStore(transcript?.subscribe ?? subscribeIdleResource, read, read)
}
