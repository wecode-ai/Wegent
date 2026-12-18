import { createContext, useContext, useRef, type ComponentProps, type ReactNode } from 'react'
import { ConversationFindBar } from '@/components/chat/ConversationFindBar'
import { ScrollableMessageArea } from '@/components/chat/ScrollableMessageArea'
import {
  useConversationFind,
  type ConversationFindController,
} from '@/components/chat/useConversationFind'
import { useWorkbenchPaneActive } from '../workbenchPanePresentation'

const FindContext = createContext<ConversationFindController | null>(null)

// Keep the input mounted across loading/empty transitions. Only the bar and
// message area subscribe to keystrokes, leaving the composer and layout alone.
export function TemporaryChatFindSurface({
  children,
  active,
  ...options
}: Parameters<typeof useConversationFind>[0] & { children: ReactNode; active: boolean }) {
  const findSurfaceRef = useRef<HTMLDivElement>(null)
  const paneActive = useWorkbenchPaneActive()
  const find = useConversationFind(
    { ...options, findSurfaceRef, shortcutsActive: paneActive },
    active
  )
  return (
    <div ref={findSurfaceRef} data-conversation-find-surface className="contents">
      <FindContext.Provider value={find}>{children}</FindContext.Provider>
      <ConversationFindBar find={find} hidden={!paneActive} />
    </div>
  )
}

export function TemporaryChatMessages(props: ComponentProps<typeof ScrollableMessageArea>) {
  const find = useContext(FindContext)
  if (!find) throw new Error('TemporaryChatMessages requires a TemporaryChatFindSurface')
  return <ScrollableMessageArea {...props} findController={find} showFindBar={false} />
}
