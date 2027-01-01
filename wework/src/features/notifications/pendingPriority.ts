import { hasPendingIssueInput } from '@wegent/collaboration'
import type { PendingProjectIssue } from './pendingProjectIssuesStore'
import type { RuntimeInteraction } from './runtimeInteractions'

// Compare work across sources. Ties retain the inbox's newest-first order.
const priority = {
  urgent: 0,
  high: 1,
  blocking: 2,
  decision: 3,
  medium: 4,
  low: 5,
  none: 6,
}

export function projectPriority({ item }: PendingProjectIssue) {
  const rank = priority[item.priority] ?? priority.none
  return item.status === 'in_review' || hasPendingIssueInput(item)
    ? Math.min(rank, priority.decision)
    : rank
}

export function requestPriority(request: RuntimeInteraction) {
  const kind = request.payload.interactionKind ?? request.payload.interaction_kind
  return kind === 'approval' || request.sharedRequest?.blocks_progress
    ? priority.blocking
    : priority.decision
}

// Strict comparison keeps the existing order on ties. When merging, the
// request is the incumbent so it also wins an exact tie with a project.
export function comesFirst(rank: number, time: number, otherRank: number, otherTime: number) {
  return rank < otherRank || (rank === otherRank && time > otherTime)
}

export function projectComesFirst(
  project: PendingProjectIssue & { timestamp: number },
  request: RuntimeInteraction
) {
  return comesFirst(
    projectPriority(project),
    project.timestamp,
    requestPriority(request),
    request.createdAt
  )
}
