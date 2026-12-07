import type { IssueActivity } from '@wegent/collaboration'

type Discussion = Extract<IssueActivity, { kind: 'comment' }>
export type DiscussionMode = 'all' | 'mentions' | 'unread'
type DiscussionGroups = Record<DiscussionMode, Discussion[]>

function discussionGroups(): DiscussionGroups {
  return { all: [], mentions: [], unread: [] }
}

function indexThread(
  groups: DiscussionGroups,
  thread: Discussion,
  mentionsMe: boolean,
  hasUnread: boolean
) {
  groups.all.push(thread)
  if (mentionsMe) groups.mentions.push(thread)
  if (hasUnread) groups.unread.push(thread)
}

export function indexIssueDiscussion(
  activities: readonly IssueActivity[],
  ownIds: ReadonlySet<string>,
  readSequence: number
) {
  const groups = discussionGroups()
  const history: IssueActivity[] = []
  const authors = new Map<string, string>()
  const byAuthor = new Map<string, DiscussionGroups>()
  let unreadMessageCount = 0

  for (const activity of activities) {
    if (activity.kind !== 'comment') {
      history.push(activity)
      continue
    }

    const senders = new Set<string>()
    let mentionsMe = false
    let hasUnread = false
    for (const message of [
      activity.card.root,
      ...(activity.card.displayReplies ?? activity.card.replies),
    ]) {
      const sender = message.sender.type + ':' + message.sender.id
      senders.add(sender)
      authors.set(sender, message.sender.name)
      const targets = message.metadata.mentions
      mentionsMe ||=
        Array.isArray(targets) &&
        targets.some(target => target?.type === 'user' && ownIds.has(String(target.id)))
      if (
        message.sequenceNumber > readSequence &&
        !(message.sender.type === 'user' && ownIds.has(String(message.sender.id)))
      ) {
        unreadMessageCount++
        hasUnread = true
      }
    }

    indexThread(groups, activity, mentionsMe, hasUnread)
    for (const sender of senders) {
      let authorGroups = byAuthor.get(sender)
      if (!authorGroups) {
        authorGroups = discussionGroups()
        byAuthor.set(sender, authorGroups)
      }
      indexThread(authorGroups, activity, mentionsMe, hasUnread)
    }
  }

  return { groups, authors, byAuthor, unreadMessageCount, history: history.reverse() }
}
