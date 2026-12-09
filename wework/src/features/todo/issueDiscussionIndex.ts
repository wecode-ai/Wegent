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

function discussionGroups(): Record<DiscussionMode, Discussion[]> {
  return { all: [], mentions: [], unread: [] }
}

function discussionAuthorLabel(message: Message, memberNames?: ReadonlyMap<string, string>) {
  const ownerId =
    message.sender.type === 'agent' && message.sender.id.startsWith('stand-in:')
      ? message.actorUserId
      : undefined
  const ownerName = ownerId
    ? message.actorDisplayName?.trim() || memberNames?.get(ownerId)?.trim() || `#${ownerId}`
    : undefined
  return ownerName ? `${ownerName} (${message.sender.name})` : message.sender.name
}

export function indexIssueDiscussion(
  activities: readonly IssueActivity[],
  ownIds: ReadonlySet<string>,
  readSequence: number,
  memberNames?: ReadonlyMap<string, string>
) {
  const groups = discussionGroups()
  const byAuthor = new Map<string, ReturnType<typeof discussionGroups>>()
  const history: IssueActivity[] = []
  const authors = new Map<string, string>()
  let unreadMessageCount = 0
  let latestSequence = 0

  for (const activity of activities) {
    if (activity.kind !== 'comment') {
      history.push(activity)
      continue
    }

    const participants = new Set<string>()
    let mentionsMe = false
    let hasUnread = false
    const inspect = (message: Message) => {
      const metadata = discussionMetadata(message)
      authors.set(metadata.sender, discussionAuthorLabel(message, memberNames))
      participants.add(metadata.sender)
      mentionsMe ||= metadata.mentionedUsers.some(id => ownIds.has(id))
      if (Number.isFinite(message.sequenceNumber) && message.sequenceNumber > latestSequence) {
        latestSequence = message.sequenceNumber
      }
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
    for (const author of participants) {
      const filtered = byAuthor.get(author) ?? discussionGroups()
      filtered.all.push(activity)
      if (mentionsMe) filtered.mentions.push(activity)
      if (hasUnread) filtered.unread.push(activity)
      byAuthor.set(author, filtered)
    }
  }

  return {
    groups,
    authors,
    byAuthor,
    unreadMessageCount,
    latestSequence,
    history: history.reverse(),
  }
}
