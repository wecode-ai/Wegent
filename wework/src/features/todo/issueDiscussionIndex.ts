import type { IssueActivity } from '@wegent/collaboration'

type Discussion = Extract<IssueActivity, { kind: 'comment' }>
type Message = Discussion['card']['root']
export type DiscussionMode = 'all' | 'mentions' | 'unread'

const messageMetadata = new WeakMap<Message, { sender: string; mentionedUsers: string[] }>()

function discussionMetadata(message: Message) {
  const existing = messageMetadata.get(message)
  if (existing) return existing
  const mentions = message.metadata.mentions
  const value = {
    sender: message.sender.type + ':' + message.sender.id,
    mentionedUsers: Array.isArray(mentions)
      ? mentions.filter(target => target?.type === 'user').map(target => String(target.id))
      : [],
  }
  messageMetadata.set(message, value)
  return value
}

export function indexIssueDiscussion(
  activities: readonly IssueActivity[],
  ownIds: ReadonlySet<string>,
  readSequence: number,
  selectedAuthor: string
) {
  const groups: Record<DiscussionMode, Discussion[]> = { all: [], mentions: [], unread: [] }
  const filtered: Record<DiscussionMode, Discussion[]> = { all: [], mentions: [], unread: [] }
  const history: IssueActivity[] = []
  const authors = new Map<string, string>()
  let unreadMessageCount = 0

  for (const activity of activities) {
    if (activity.kind !== 'comment') {
      history.push(activity)
      continue
    }

    let matchesAuthor = false
    let mentionsMe = false
    let hasUnread = false
    const inspect = (message: Message) => {
      const metadata = discussionMetadata(message)
      authors.set(metadata.sender, message.sender.name)
      matchesAuthor ||= metadata.sender === selectedAuthor
      mentionsMe ||= metadata.mentionedUsers.some(id => ownIds.has(id))
      if (
        message.sequenceNumber > readSequence &&
        !(message.sender.type === 'user' && ownIds.has(String(message.sender.id)))
      ) {
        unreadMessageCount++
        hasUnread = true
      }
    }
    inspect(activity.card.root)
    for (const message of activity.card.displayReplies ?? activity.card.replies) inspect(message)

    groups.all.push(activity)
    if (mentionsMe) groups.mentions.push(activity)
    if (hasUnread) groups.unread.push(activity)
    if (matchesAuthor) {
      filtered.all.push(activity)
      if (mentionsMe) filtered.mentions.push(activity)
      if (hasUnread) filtered.unread.push(activity)
    }
  }

  return {
    groups,
    authors,
    filtered: selectedAuthor ? filtered : groups,
    unreadMessageCount,
    history: history.reverse(),
  }
}
