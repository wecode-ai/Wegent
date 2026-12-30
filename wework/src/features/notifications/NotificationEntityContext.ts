import { createContext, useContext } from 'react'
import type { RuntimeTaskAddress } from '@/types/api'

// Embedded editors own Escape while editing and delegate it to their host otherwise.
export const InteractionCloseContext = createContext<(() => void) | undefined>(undefined)

export const NotificationEntityContext = createContext<{
  id: string
  projectId: string
  issueId: string
  store: 'local' | 'backend'
  rootCommentId?: string
  address?: RuntimeTaskAddress
  sourceMessageIds?: string[]
  onFocusedMessage?: (messageId: string) => void
} | null>(null)

// Switching composers must not invalidate the Issue activity subscription.
export const ReplyDestinationContext = createContext<{
  showPrivateReply: boolean
  toggle: () => void
} | null>(null)

export function useNotificationEntity() {
  return useContext(NotificationEntityContext)
}
