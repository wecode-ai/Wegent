import type { ProjectChatMessage } from '@wegent/chat-core'
import { publicExecutionReplyText } from './activityDisplayBody'
import { issueActivitySender } from './activityMessageUtils'
import { groupIssueTimelineThreads, type IssueActivityThreadModel } from './issueThreads'

type Card = IssueActivityThreadModel<ProjectChatMessage>

function discussionBody(message: ProjectChatMessage) {
  return publicExecutionReplyText(message) ?? message.content
}

function isDiscussionMessage(message: ProjectChatMessage) {
  const { metadata } = message
  if (metadata.activity_type === 'manager_assignment') {
    // A human assignment has a reply action that starts the assigned work.
    return (
      Array.isArray(metadata.dispatch_assignments) &&
      metadata.dispatch_assignments.some(item => item?.assignee_type === 'human')
    )
  }
  if (message.sender.type !== 'agent') return true
  if (metadata.collaboration_turn_start === true) return false
  if (metadata.externalInvocation === true && metadata.a2a != null) return true
  if (
    metadata.activity_type === 'manager_execution' &&
    publicExecutionReplyText(message) === undefined
  )
    return false
  return discussionBody(message).trim().length > 0
}

/** Keep execution routing separate from visible rows and their read sequences. */
export function issueDiscussionCards(
  messages: ProjectChatMessage[],
  delegatedLabel: string
): Card[] {
  const cards: Card[] = []
  const byId = new Map<string, ProjectChatMessage>()
  for (const thread of groupIssueTimelineThreads(messages)) {
    const add = (root: ProjectChatMessage) => {
      if (!isDiscussionMessage(root)) return
      byId.set(root.messageId, root)
      const card: Card = { root, replies: [], discussionAt: root.createdAt }
      if (root === thread.root && thread.replies.length) card.replyContext = thread
      else if (
        root !== thread.root &&
        thread.root.sender.type === 'agent' &&
        !root.runtimeAddress &&
        root.traceState !== 'restricted'
      ) {
        card.replyContext = { root, replies: [thread.root] }
      }
      cards.push(card)
    }
    add(thread.root)
    for (const reply of thread.displayReplies ?? thread.replies) add(reply)
  }
  for (const card of cards) {
    const { root } = card
    const target = byId.get(root.replyToMessageId ?? root.rootMessageId ?? '')
    if (!target || target === root) continue
    const text = discussionBody(target).slice(0, 160).replace(/\s+/g, ' ').trim()
    if (text)
      card.quote = {
        targetId: target.messageId,
        author: issueActivitySender(target, delegatedLabel).label,
        text,
      }
  }
  return cards
}
