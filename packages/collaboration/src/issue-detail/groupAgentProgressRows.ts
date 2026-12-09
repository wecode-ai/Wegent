// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { ProjectChatMessage } from '@wegent/chat-core'
import { backendTaskExecution } from './activityMessageUtils'
import { isExecutionActive, isExecutionFailed } from './executionStatus'
import type { IssueActivity, IssueActivityRow } from './issueActivityTimeline'
import { parseIssueTimestampMs } from './issueTimestamp'

type CommentActivity = Extract<IssueActivity, { kind: 'comment' }>

const AGENT_PROGRESS_WINDOW_MS = 15 * 60 * 1000
const MAX_PROGRESS_CONTENT_LENGTH = 240
const STRUCTURED_MARKDOWN_RE = /^(\s*#{1,6}\s|```|\s*[-*+]\s|\s*\d+\.\s|\|)/m
const LINK_OR_ATTACHMENT_RE = /wegent:\/\/attachments\/|!\[[^\]]*\]\([^)]+\)|\[[^\]]+\]\([^)]+\)|https?:\/\//i

export type GroupedIssueActivityRow =
  | IssueActivityRow
  | {
      kind: 'agent-progress-group'
      key: string
      author: string
      lastAt: string
      items: CommentActivity[]
      firstSequence?: number
      lastSequence?: number
    }

function isSubstantiveAgentContent(message: ProjectChatMessage): boolean {
  const text = message.content.trim()
  if (!text) return false
  return (
    text.length > MAX_PROGRESS_CONTENT_LENGTH ||
    STRUCTURED_MARKDOWN_RE.test(text) ||
    LINK_OR_ATTACHMENT_RE.test(text)
  )
}

function isManagerDispatchCard(message: ProjectChatMessage): boolean {
  const activityType = message.metadata.activity_type
  if (activityType === 'manager_assignment' || activityType === 'manager_execution') return true
  return (
    message.metadata.dispatch_role === 'manager' &&
    activityType !== 'manager_status_comment'
  )
}

function hasExecutionCard(message: ProjectChatMessage): boolean {
  if (message.runtimeAddress?.deviceId && message.runtimeAddress?.taskId) return true
  if (backendTaskExecution(message)) return true
  if (message.metadata.activity_type === 'member_execution') return true
  if (message.metadata.collaboration_turn_start === true) return true
  if (
    typeof message.metadata.workflow_task_title === 'string' &&
    message.metadata.workflow_task_title.trim().length > 0
  ) {
    return true
  }
  return false
}

function isEligibleProgressItem(
  activity: CommentActivity,
  pinnedMessageIds: ReadonlySet<string>
): boolean {
  const { root } = activity.card
  if (root.sender.type !== 'agent') return false
  if (pinnedMessageIds.has(root.messageId)) return false
  const replies = activity.card.displayReplies ?? activity.card.replies
  if (replies.length > 0) return false
  if (root.status !== 'completed') return false
  const runStatus =
    typeof root.metadata.run_status === 'string' ? root.metadata.run_status : null
  if (
    runStatus &&
    (isExecutionActive(runStatus) ||
      isExecutionFailed(runStatus) ||
      runStatus.toLowerCase() === 'cancelled')
  ) {
    return false
  }
  if (hasExecutionCard(root)) return false
  if (isManagerDispatchCard(root)) return false
  if (root.metadata.member_assistant_result != null) return false
  return !isSubstantiveAgentContent(root)
}

function sameAgentSender(left: ProjectChatMessage, right: ProjectChatMessage): boolean {
  if ((left.actorUserId ?? null) !== (right.actorUserId ?? null)) return false
  if (left.sender.id && right.sender.id) return left.sender.id === right.sender.id
  return left.sender.name === right.sender.name
}

function agentDisplayAuthor(message: ProjectChatMessage): string {
  const name = message.sender.name
  const owner = message.actorDisplayName?.trim()
  if (message.sender.id.startsWith('stand-in:') && owner && !name.includes(owner)) {
    return `${owner} (${name})`
  }
  return name
}

function withinProgressWindow(previousAt: string, nextAt: string): boolean {
  const prevMs = parseIssueTimestampMs(previousAt)
  const nextMs = parseIssueTimestampMs(nextAt)
  if (!Number.isFinite(prevMs) || !Number.isFinite(nextMs)) return false
  const delta = nextMs - prevMs
  return delta >= 0 && delta <= AGENT_PROGRESS_WINDOW_MS
}

function sequenceBounds(items: readonly CommentActivity[]) {
  let firstSequence = Infinity
  let lastSequence = 0
  for (const item of items) {
    const seq = item.card.root.sequenceNumber
    if (Number.isFinite(seq) && seq > 0) {
      firstSequence = Math.min(firstSequence, seq)
      lastSequence = Math.max(lastSequence, seq)
    }
  }
  return lastSequence > 0 ? { firstSequence, lastSequence } : {}
}

/**
 * Collapse consecutive short-interval agent progress updates from the same agent
 * into one expandable summary row, while keeping final conclusions, links, execution cards,
 * and active/failed items visible.
 */
export function groupConsecutiveAgentProgressRows(
  rows: readonly IssueActivityRow[],
  options: { pinnedMessageIds?: ReadonlySet<string> } = {}
): GroupedIssueActivityRow[] {
  const pinned = options.pinnedMessageIds ?? new Set<string>()
  let lastCommentIndex = -1
  for (let i = rows.length - 1; i >= 0; i--) {
    const candidate = rows[i]
    if (candidate.kind === 'activity' && candidate.activity.kind === 'comment') {
      lastCommentIndex = i
      break
    }
  }
  const result: GroupedIssueActivityRow[] = []
  let index = 0

  while (index < rows.length) {
    const row = rows[index]
    if (
      row.kind !== 'activity' ||
      row.activity.kind !== 'comment' ||
      !isEligibleProgressItem(row.activity, pinned)
    ) {
      result.push(row)
      index += 1
      continue
    }

    const burst: CommentActivity[] = [row.activity]
    let cursor = index + 1
    while (cursor < rows.length) {
      const nextRow = rows[cursor]
      if (
        nextRow.kind !== 'activity' ||
        nextRow.activity.kind !== 'comment' ||
        !isEligibleProgressItem(nextRow.activity, pinned)
      ) {
        break
      }
      const previous = burst[burst.length - 1]
      if (
        !sameAgentSender(previous.card.root, nextRow.activity.card.root) ||
        !withinProgressWindow(previous.at, nextRow.activity.at)
      ) {
        break
      }
      burst.push(nextRow.activity)
      cursor += 1
    }

    const hasFollowingComment = cursor <= lastCommentIndex
    const allExplicitStatus = burst.every(item => item.card.root.type === 'agent_status')

    // If a non-status burst sits at the very end of the timeline, keep its latest
    // message visible so the user always sees the most recent agent reply.
    let collapsible = burst
    let trailing: CommentActivity | null = null
    if (!hasFollowingComment && !allExplicitStatus) {
      trailing = burst[burst.length - 1]
      collapsible = burst.slice(0, -1)
    }

    if (collapsible.length >= 2) {
      const last = collapsible[collapsible.length - 1]
      result.push({
        kind: 'agent-progress-group',
        key: `agent-progress-${collapsible[0].card.root.messageId}`,
        author: agentDisplayAuthor(collapsible[0].card.root),
        lastAt: last.at,
        items: collapsible,
        ...sequenceBounds(collapsible),
      })
    } else {
      for (const item of collapsible) {
        result.push({ kind: 'activity', activity: item })
      }
    }

    if (trailing) {
      result.push({ kind: 'activity', activity: trailing })
    }

    index = cursor
  }

  return result
}
