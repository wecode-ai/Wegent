import type { ProjectChatMessage } from '@wegent/chat-core'
import type { IssueActivity } from '@wegent/collaboration'

export type DiscussionFilter = 'all' | 'mentions' | 'unread'

export function issueDiscussion(
  entries: readonly IssueActivity[],
  lastReadSequence: number | null,
  viewerIds: ReadonlySet<string>,
  filter: DiscussionFilter,
  author: string
) {
  const comments: Extract<IssueActivity, { kind: 'comment' }>[] = []
  const history: Exclude<IssueActivity, { kind: 'comment' }>[] = []
  const authors = new Map<string, string>()
  const unreadMessageIds = new Set<string>()
  const mentionedMessageIds = new Set<string>()
  let threadCount = 0
  let firstUnreadRootId: string | null = null

  for (const entry of entries) {
    if (entry.kind !== 'comment') {
      history.push(entry)
      continue
    }
    threadCount++
    const { card } = entry
    let matches = false
    for (const message of [card.root, ...(card.displayReplies ?? card.replies)]) {
      const sender = `${message.sender.type}:${message.sender.id}`
      if (message.sender.type !== 'system') authors.set(sender, message.sender.name)
      const mine = message.sender.type === 'user' && viewerIds.has(String(message.sender.id))
      const unread =
        !mine &&
        lastReadSequence !== null &&
        message.sequenceNumber > 0 &&
        message.sequenceNumber > lastReadSequence
      const mentionsMe = !mine && mentionsViewer(message, viewerIds)
      if (unread) {
        unreadMessageIds.add(message.messageId)
        firstUnreadRootId ??= card.root.messageId
      }
      if (mentionsMe) mentionedMessageIds.add(message.messageId)
      const matchesFilter = filter === 'all' || (filter === 'mentions' ? mentionsMe : unread)
      matches ||= matchesFilter && (author === 'all' || author === sender)
    }
    if (matches) comments.push(entry)
  }
  return {
    comments,
    history,
    authors,
    threadCount,
    unreadMessageIds,
    mentionedMessageIds,
    firstUnreadRootId,
  }
}

function mentionsViewer(message: ProjectChatMessage, viewerIds: ReadonlySet<string>) {
  const mentions = message.metadata.mentions
  return (
    Array.isArray(mentions) &&
    mentions.some(
      mention =>
        mention?.type === 'user' &&
        (typeof mention.id === 'string' || typeof mention.id === 'number') &&
        viewerIds.has(String(mention.id))
    )
  )
}
