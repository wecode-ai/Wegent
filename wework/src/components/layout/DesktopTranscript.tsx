import { useSyncExternalStore, type ComponentProps } from 'react'
import { ScrollableMessageArea } from '@/components/chat/ScrollableMessageArea'
import type { PaneTranscript } from './workbenchPaneConversationPresentation'

export function DesktopTranscript({
  transcript,
  ...props
}: Omit<ComponentProps<typeof ScrollableMessageArea>, 'messages' | 'turns'> & {
  transcript: PaneTranscript
}) {
  const { messages, turns } = useSyncExternalStore(
    transcript.subscribe,
    transcript.getSnapshot,
    transcript.getSnapshot
  )
  return <ScrollableMessageArea {...props} messages={messages} turns={turns} />
}
