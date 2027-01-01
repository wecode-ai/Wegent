import { issueActivitySender } from './activityMessageUtils'
import type { IssueActivity, IssueActivityRow } from './issueActivityTimeline'

type Discussion = Extract<IssueActivity, { kind: 'comment' }>
type Message = Discussion['card']['root']
export type DiscussionMode = 'all' | 'mentions' | 'unread'

const messageMetadata = new WeakMap<Message, { mentionedUsers: string[] }>()

function discussionMetadata(message: Message) {
  const existing = messageMetadata.get(message)
  if (existing) return existing
  const mentions = message.metadata.mentions
  const value = {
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

// Resolve partial snapshots without assuming a parent was delivered first.
// Compress each path and stop even if malformed references form a cycle.
function discussionRoot(parents: Map<string, string>, id: string) {
  let root = id
  const path: string[] = []
  for (let next = parents.get(root); next && next !== root; next = parents.get(root)) {
    path.push(root)
    parents.set(root, root)
    root = next
  }
  for (const child of path) parents.set(child, root)
  return root
}

export function indexIssueDiscussion(
  activities: readonly IssueActivity[],
  ownIds: ReadonlySet<string>,
  memberNames?: ReadonlyMap<string, string>,
  delegatedLabel = ''
) {
  const groups = discussionGroups()
  const byAuthor = new Map<string, ReturnType<typeof discussionGroups>>()
  const authorNames = new Map<string, string>()
  const unreadSequences: number[] = []
  const parents = new Map<string, string>()
  const threads = new Map<string, Discussion[]>()
  const mentioned = new Set<string>()
  let latestSequence = 0

  for (const activity of activities) {
    if (activity.kind !== 'comment') continue

    const { messageId, rootMessageId, replyToMessageId } = activity.card.root
    const parent = rootMessageId && rootMessageId !== messageId ? rootMessageId : replyToMessageId
    parents.set(messageId, parent || messageId)
    const authors = new Map<string, string>()
    let mentionsMe = false
    let latestUnread = -Infinity
    const inspect = (message: Message) => {
      const metadata = discussionMetadata(message)
      const author = issueActivitySender(message, delegatedLabel, memberNames)
      authors.set(author.key, author.label)
      if (metadata.mentionedUsers.some(id => ownIds.has(id))) {
        mentioned.add(message.messageId)
        mentionsMe = true
      }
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
    for (const [author, label] of authors) {
      authorNames.set(author, label)
      const filtered = byAuthor.get(author) ?? discussionGroups()
      filtered.add(activity, mentionsMe, latestUnread, position)
      byAuthor.set(author, filtered)
    }
  }
  for (const entry of groups.all) {
    const root = discussionRoot(parents, entry.card.root.messageId)
    const thread = threads.get(root) ?? []
    thread.push(entry)
    threads.set(root, thread)
  }
  unreadSequences.sort((a, b) => a - b)
  return {
    groups,
    authors: authorNames,
    contains: (id: string) => parents.has(id),
    threadFor(id: string) {
      const thread = threads.get(parents.get(id) ?? '')
      return thread && thread.length > 1 ? thread : undefined
    },
    byAuthor,
    mentioned,
    unreadMessageCount: (cursor: number) =>
      unreadSequences.length - unreadStart(unreadSequences, cursor, sequence => sequence),
    latestSequence,
  }
}

/** Keep the cached range rows while resolving displayed content against the live cards. */
export function projectDiscussionRows(
  rows: IssueActivityRow[],
  messages: readonly Message[],
  streamPositions: ReadonlyMap<string, number>
): IssueActivityRow[] {
  return rows.map(row => {
    if (row.kind !== 'activity' || row.activity.kind !== 'comment') return row
    const { card } = row.activity
    const position = streamPositions.get(card.root.messageId)
    if (position === undefined) return row
    const live = messages[position]
    if (!live || live.messageId !== card.root.messageId || live.content === card.root.content)
      return row
    // Keep the scoped trace and runtime grants from the projected card.
    const root = {
      ...card.root,
      content: live.content,
      updatedAt: live.updatedAt,
    }
    return {
      kind: 'activity',
      activity: { ...row.activity, card: { ...card, root } },
    }
  })
}
