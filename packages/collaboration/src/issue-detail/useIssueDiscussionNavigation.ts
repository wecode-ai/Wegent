import type { ProjectChatMessage } from '@wegent/chat-core'
import { useRef, useState } from 'react'
import { useCommitFocusRequest } from '../dom-events'
import { issueActivitySender } from './activityMessageUtils'
import type { DiscussionMode, indexIssueDiscussion } from './issueDiscussionIndex'

type Selection = {
  mode: DiscussionMode
  author: string
  conversation?: { from: string; expanded: boolean }
  origin?: { id: string; focus: 'quote' | 'action' } | 'list'
}

type Location = Selection & {
  scope: string
  revision: number
  target?: string
  focus?: 'back' | 'action' | 'quote'
}

const all: Selection = { mode: 'all', author: '' }

/** A navigation target never changes the selected reply or the draft. */
export function useIssueDiscussionNavigation(
  scope: string,
  index: ReturnType<typeof indexIssueDiscussion> | null
) {
  const [location, setLocation] = useState<Location>({ scope, revision: 0, ...all })
  const { mode, author, conversation, origin, target, revision, focus }: Location =
    location.scope === scope ? location : { ...all, scope, revision: 0 }
  const thread = conversation ? index?.threadFor(conversation.from) : undefined
  const visiting = Boolean(origin && target && index?.contains(target))
  const readingContext = Boolean(thread || visiting)
  const source = origin && origin !== 'list' && index?.contains(origin.id) ? origin : undefined
  const navigate = (selection: Selection, target?: string, focus?: Location['focus']) =>
    setLocation({ ...selection, scope, target, focus, revision: revision + 1 })

  // Only explicit navigation moves focus. The readable scroll request owns positioning.
  const button = useRef<HTMLButtonElement>(null)
  useCommitFocusRequest(button, revision, { enabled: Boolean(focus), preventScroll: true })

  return {
    // A temporary view of the full list must not consume a filtered selection.
    canAutoRead: mode === 'all' && !author && !thread,
    mode: readingContext ? ('all' as const) : mode,
    author: readingContext ? '' : author,
    selectMode: (mode: DiscussionMode) => navigate({ mode, author }),
    selectAuthor: (author: string) => navigate({ mode, author }),
    locate: (id: string) => navigate(all, id),
    revealNewComment: (message: ProjectChatMessage) => {
      // An independent comment belongs in the list. Preserve a way back if filters hide it.
      const matches = mode === 'all' && (!author || author === issueActivitySender(message, '').key)
      const next: Location = { mode, author, scope, revision: revision + 1, target: message.messageId }
      if (!matches) {
        next.origin = conversation ? { id: conversation.from, focus: 'action' } : 'list'
      }
      // A slow upload must not undo navigation performed after Send.
      setLocation(current => (current === location ? next : current))
    },
    jump: target ? { id: target, revision } : null,
    actionRef: (id: string) => (focus === 'action' && target === id ? button : undefined),
    quoteRef: (id: string) => (focus === 'quote' && target === id ? button : undefined),
    thread,
    canOpen: (id: string) => !thread && Boolean(index?.threadFor(id)),
    open: (id: string) => {
      const first = index?.threadFor(id)?.[0]
      if (first)
        navigate(
          { mode, author, conversation: { from: id, expanded: false } },
          first.card.root.messageId,
          'back'
        )
    },
    threadExpanded: conversation?.expanded ?? false,
    expandThread: () => {
      if (conversation)
        setLocation({ ...location, conversation: { ...conversation, expanded: true } })
    },
    threadBack: thread
      ? {
          ref: focus === 'back' ? button : undefined,
          onClick: () => navigate({ mode, author }, conversation?.from, 'action'),
        }
      : undefined,
    quote: (from: string, to: string) =>
      navigate({ mode, author, conversation, origin: { id: from, focus: 'quote' } }, to, 'action'),
    returnAt: visiting ? target : undefined,
    returnToList: !source,
    returnToSource: () => navigate({ mode, author, conversation }, source?.id, source?.focus),
  }
}
