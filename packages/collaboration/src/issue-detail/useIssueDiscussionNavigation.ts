import { useRef, useState } from 'react'
import { useCommitFocusRequest } from '../dom-events'
import type { DiscussionMode, indexIssueDiscussion } from './issueDiscussionIndex'

type Selection = {
  mode: DiscussionMode
  author: string
  conversation?: { from: string; expanded: boolean }
  quoteFrom?: string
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
  const { mode, author, conversation, quoteFrom, target, revision, focus }: Location =
    location.scope === scope ? location : { ...all, scope, revision: 0 }
  const thread = conversation ? index?.threadFor(conversation.from) : undefined
  const quoting = Boolean(quoteFrom && target && index?.contains(target))
  const readingContext = Boolean(thread || quoting)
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
      navigate({ mode, author, conversation, quoteFrom: from }, to, 'action'),
    returnAt: quoting && quoteFrom && index?.contains(quoteFrom) ? target : undefined,
    returnToSource: () => navigate({ mode, author, conversation }, quoteFrom, 'quote'),
  }
}
