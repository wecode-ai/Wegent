import type { ProjectChatMessage } from '@wegent/chat-core'
import { publicExecutionReplyText } from './activityDisplayBody'
import { managerAssignments } from './managerActivity'
import { issueActivitySender } from './activityMessageUtils'
import { groupIssueTimelineThreads, turnStatus, type IssueActivityThreadModel } from './issueThreads'

type Card = IssueActivityThreadModel<ProjectChatMessage>

function discussionBody(message: ProjectChatMessage) {
  if (message.metadata.activity_type === 'manager_assignment') {
    return managerAssignments(message.metadata)
      .map(item => item.taskTitle)
      .join(', ')
  }
  return publicExecutionReplyText(message) ?? message.content
}

/** Public comments and native runs have different clocks and controls. */
export function isIssueExecutionRecord(message: ProjectChatMessage) {
  const { metadata, sender, type } = message
  if (metadata.collaboration_turn_start === true) return Boolean(message.runtimeAddress || turnStatus(message))
  if (metadata.activity_type === 'manager_assignment') {
    return (
      !Array.isArray(metadata.dispatch_assignments) ||
      !metadata.dispatch_assignments.some(item => item?.assignee_type === 'human')
    )
  }
  if (
    sender.type !== 'agent' ||
    metadata.execution_dispatch === 'comment_only' ||
    metadata.collaboration_turn_output ||
    metadata.collaboration_public_reply ||
    metadata.activity_type === 'manager_status_comment'
  )
    return false
  return Boolean(
    message.runtimeAddress ||
    message.triggerMessageId ||
    // Live room events keep the dispatch role but omit private execution IDs.
    metadata.dispatch_role === 'manager' ||
    metadata.dispatch_role === 'member' ||
    (type === 'agent_status' && metadata.run_status) ||
    metadata.backend_task_id ||
    type === 'agent_chunk' ||
    metadata.execution_id ||
    metadata.run_id ||
    metadata.activity_type === 'member_execution' ||
    metadata.activity_type === 'manager_execution' ||
    metadata.externalInvocation ||
    (type === 'agent_status' && (message.status === 'pending' || message.status === 'streaming'))
  )
}

/** Keep execution routing separate from visible rows and their read sequences. */
export function issueDiscussionCards(messages: ProjectChatMessage[], delegatedLabel: string) {
  const executions: Card[] = []
  const cards: Card[] = []
  const byId = new Map<string, ProjectChatMessage>()
  for (const thread of groupIssueTimelineThreads(messages)) {
    const add = (root: ProjectChatMessage) => {
      const execution = isIssueExecutionRecord(root)
      if (!execution && root.metadata.collaboration_turn_start === true) return
      if (
        !execution &&
        root.sender.type === 'agent' &&
        root.metadata.activity_type !== 'manager_assignment' &&
        root.type !== 'agent_status' &&
        !discussionBody(root).trim()
      )
        return
      const card: Card = { root, replies: [] }
      if (!execution) {
        card.discussionAt = root.createdAt
        byId.set(root.messageId, root)
      }
      if (root === thread.root && thread.replies.length) card.replyContext = thread
      else if (
        root !== thread.root &&
        thread.root.sender.type === 'agent' &&
        !root.runtimeAddress &&
        root.traceState !== 'restricted'
      ) {
        card.replyContext = { root, replies: [thread.root] }
      }
      if (execution) executions.push(card)
      else cards.push(card)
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
  return { cards, executions }
}
