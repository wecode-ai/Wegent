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

interface UnreadDiscussion {
  activity: Discussion
  position: number
  sequence: number
}

/** First position whose sequence is strictly above the read cursor. */
function unreadStart<T>(values: readonly T[], cursor: number, sequence: (value: T) => number) {
  let start = 0
  let end = values.length
  while (start < end) {
    const middle = start + Math.floor((end - start) / 2)
    if (sequence(values[middle]) <= cursor) start = middle + 1
    else end = middle
  }
  return start
}

function discussionGroups() {
  const all: Discussion[] = []
  const mentions: Discussion[] = []
  const unread: UnreadDiscussion[] = []
  let index: { sorted: UnreadDiscussion[]; first: UnreadDiscussion[] } | undefined
  let cachedStart = -1
  let cachedUnread: Discussion[] = []
  function unreadIndex() {
    if (index) return index
    const sorted = [...unread].sort((a, b) => a.sequence - b.sequence)
    const first = new Array<UnreadDiscussion>(sorted.length)
    for (let i = sorted.length - 1; i >= 0; i--) {
      const next = first[i + 1]
      first[i] = !next || sorted[i].position < next.position ? sorted[i] : next
    }
    index = { sorted, first }
    return index
  }

  return {
    all,
    mentions,
    add(activity: Discussion, mentionsMe: boolean, latestUnread: number, position: number) {
      all.push(activity)
      if (mentionsMe) mentions.push(activity)
      if (latestUnread > -Infinity) unread.push({ activity, position, sequence: latestUnread })
    },
    firstUnread(cursor: number) {
      const { sorted, first } = unreadIndex()
      return first[unreadStart(sorted, cursor, value => value.sequence)]?.activity
    },
    unreadAt(cursor: number) {
      const { sorted } = unreadIndex()
      const start = unreadStart(sorted, cursor, value => value.sequence)
      if (start !== cachedStart) {
        cachedStart = start
        // Only the selected unread filter needs materialized rows. Preserve the
        // timeline order even if reply timestamps and sequences differ.
        cachedUnread = sorted
          .slice(start)
          .sort((a, b) => a.position - b.position)
          .map(value => value.activity)
      }
      return cachedUnread
    },
  }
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
  memberNames?: ReadonlyMap<string, string>
) {
  const groups = discussionGroups()
  const byAuthor = new Map<string, ReturnType<typeof discussionGroups>>()
  const authors = new Map<string, string>()
  const unreadSequences: number[] = []
  let latestSequence = 0

  for (const activity of activities) {
    if (activity.kind !== 'comment') continue

    const participants = new Set<string>()
    let mentionsMe = false
    let latestUnread = -Infinity
    const inspect = (message: Message) => {
      const metadata = discussionMetadata(message)
      authors.set(metadata.sender, discussionAuthorLabel(message, memberNames))
      participants.add(metadata.sender)
      mentionsMe ||= metadata.mentionedUsers.some(id => ownIds.has(id))
      if (Number.isFinite(message.sequenceNumber) && message.sequenceNumber > latestSequence) {
        latestSequence = message.sequenceNumber
      }
      if (
        message.sequenceNumber > -Infinity &&
        !(message.sender.type === 'user' && ownIds.has(String(message.sender.id)))
      ) {
        unreadSequences.push(message.sequenceNumber)
        latestUnread = Math.max(latestUnread, message.sequenceNumber)
      }
    }
    inspect(activity.card.root)
    for (const message of activity.card.displayReplies ?? activity.card.replies) inspect(message)

    const position = groups.all.length
    groups.add(activity, mentionsMe, latestUnread, position)
    for (const author of participants) {
      const filtered = byAuthor.get(author) ?? discussionGroups()
      filtered.add(activity, mentionsMe, latestUnread, position)
      byAuthor.set(author, filtered)
    }
  }

  unreadSequences.sort((a, b) => a - b)
  return {
    groups,
    authors,
    byAuthor,
    unreadMessageCount: (cursor: number) =>
      unreadSequences.length - unreadStart(unreadSequences, cursor, sequence => sequence),
    latestSequence,
  }
}
