import { useState } from 'react'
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
}

const all: Selection = { mode: 'all', author: '' }

/** A navigation target never changes the selected reply or the draft. */
export function useIssueDiscussionNavigation(
  scope: string,
  index: ReturnType<typeof indexIssueDiscussion> | null
) {
  const [location, setLocation] = useState<Location>({ scope, revision: 0, ...all })
  const { mode, author, conversation, quoteFrom, target, revision } =
    location.scope === scope ? location : { ...all, revision: 0, target: undefined }
  const thread = conversation ? index?.threadFor(conversation.from) : undefined
  const quoting = Boolean(quoteFrom && target && index?.contains(target))
  const readingContext = Boolean(thread || quoting)
  const navigate = (selection: Selection, target?: string) =>
    setLocation({ ...selection, scope, target, revision: revision + 1 })

  return {
    mode: readingContext ? ('all' as const) : mode,
    author: readingContext ? '' : author,
    selectMode: (mode: DiscussionMode) => navigate({ mode, author }),
    selectAuthor: (author: string) => navigate({ mode, author }),
    locate: (id: string) => navigate(all, id),
    jump: target ? { id: target, revision } : null,
    thread,
    canOpen: (id: string) => !thread && Boolean(index?.threadFor(id)),
    open: (id: string) => {
      const first = index?.threadFor(id)?.[0]
      if (first)
        navigate(
          { mode, author, conversation: { from: id, expanded: false } },
          first.card.root.messageId
        )
    },
    threadExpanded: conversation?.expanded ?? false,
    expandThread: () => {
      if (conversation)
        setLocation({ ...location, conversation: { ...conversation, expanded: true } })
    },
    close: () => navigate({ mode, author }, conversation?.from),
    quote: (from: string, to: string) =>
      navigate({ mode, author, conversation, quoteFrom: from }, to),
    returnAt: quoting && quoteFrom && index?.contains(quoteFrom) ? target : undefined,
    returnToSource: () => navigate({ mode, author, conversation }, quoteFrom),
  }
}
