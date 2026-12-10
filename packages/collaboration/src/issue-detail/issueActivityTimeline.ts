import type { ProjectChatMessage } from '@wegent/chat-core'
import type { SharedIssueAssignmentHistoryEntry, SharedIssueStatusHistoryEntry } from '../types'
import type { IssueActivityThreadModel } from './IssueActivityThread'
import { compareIssueTimestamps, issueThreadActivityTimestamp } from './issueTimestamp'

export function issueActivityTimeline({
  cards,
  enabled,
  createdAt,
  statusHistory,
  assignmentHistory,
}: {
  cards: IssueActivityThreadModel<ProjectChatMessage>[]
  enabled: boolean
  createdAt?: string
  statusHistory: SharedIssueStatusHistoryEntry[]
  assignmentHistory: SharedIssueAssignmentHistoryEntry[]
}) {
  const comments = cards.map((card, index) => ({
    kind: 'comment' as const,
    at: issueThreadActivityTimestamp(card),
    index,
    card,
  }))
  if (!enabled) return comments
  const creation =
    createdAt && !statusHistory.some(entry => entry.trigger === 'create')
      ? [{ kind: 'created' as const, at: createdAt, index: -1 }]
      : []
  return [
    ...creation,
    ...statusHistory.map((entry, index) => ({
      kind: 'status' as const,
      at: entry.at,
      index,
      entry,
    })),
    ...assignmentHistory.map((entry, index) => ({
      kind: 'assignment' as const,
      at: entry.at,
      index,
      entry,
    })),
    ...comments,
  ].sort((left, right) => {
    const delta = compareIssueTimestamps(left.at, right.at)
    const order = { created: 0, status: 1, assignment: 2, comment: 3 }
    return delta || order[left.kind] - order[right.kind] || left.index - right.index
  })
}

export type IssueActivity = ReturnType<typeof issueActivityTimeline>[number]

export type IssueActivityRow =
  | { kind: 'activity'; activity: IssueActivity }
  | { kind: 'collapsed'; count: number; firstSequence?: number; lastSequence?: number }

function collapsedRangeRow(
  activities: readonly IssueActivity[],
  start: number,
  end: number
): Extract<IssueActivityRow, { kind: 'collapsed' }> {
  let firstSequence = Infinity
  let lastSequence = 0
  for (let index = start; index < end; index++) {
    const activity = activities[index]
    if (activity.kind !== 'comment') continue
    for (const { sequenceNumber } of [activity.card.root, ...activity.card.replies]) {
      if (Number.isFinite(sequenceNumber) && sequenceNumber > 0) {
        firstSequence = Math.min(firstSequence, sequenceNumber)
        lastSequence = Math.max(lastSequence, sequenceNumber)
      }
    }
  }
  return {
    kind: 'collapsed',
    count: end - start,
    ...(lastSequence > 0 ? { firstSequence, lastSequence } : {}),
  }
}

const MAX_SINGLE_ANCHOR_WINDOW = 20
const MAX_MULTI_ANCHOR_WINDOW = 10

/** Keep both ends of a long discussion without mounting its hidden middle. */
export function collapsedIssueActivity(
  activities: readonly IssueActivity[],
  expanded: boolean,
  anchorMessageIds?: string | readonly string[] | null
): IssueActivityRow[] {
  const row = (activity: IssueActivity): IssueActivityRow => ({ kind: 'activity', activity })
  if (expanded || activities.length <= 20) return activities.map(row)
  const middleStart = 2
  const middleEnd = activities.length - 10
  const requestedAnchors =
    typeof anchorMessageIds === 'string'
      ? anchorMessageIds
        ? [anchorMessageIds]
        : []
      : (anchorMessageIds ?? []).filter(Boolean)
  if (requestedAnchors.length > 0) {
    const anchorSet = new Set(requestedAnchors)
    const foundIndices: number[] = []
    for (let index = middleStart; index < middleEnd; index++) {
      const activity = activities[index]
      if (activity.kind !== 'comment') continue
      if (
        anchorSet.has(activity.card.root.messageId) ||
        activity.card.replies.some(reply => anchorSet.has(reply.messageId))
      ) {
        foundIndices.push(index)
      }
    }
    if (foundIndices.length > 0) {
      const windowSize =
        foundIndices.length === 1 ? MAX_SINGLE_ANCHOR_WINDOW : MAX_MULTI_ANCHOR_WINDOW
      const intervals: Array<[number, number]> = []
      for (const anchorIndex of foundIndices) {
        const start = anchorIndex
        const end = Math.min(middleEnd, anchorIndex + windowSize)
        const previous = intervals[intervals.length - 1]
        if (previous && start <= previous[1]) {
          previous[1] = Math.max(previous[1], end)
        } else {
          intervals.push([start, end])
        }
      }
      const rows: IssueActivityRow[] = [...activities.slice(0, middleStart).map(row)]
      let cursor = middleStart
      for (const [start, end] of intervals) {
        if (start > cursor) {
          rows.push(collapsedRangeRow(activities, cursor, start))
        }
        rows.push(...activities.slice(start, end).map(row))
        cursor = end
      }
      if (cursor < middleEnd) {
        rows.push(collapsedRangeRow(activities, cursor, middleEnd))
      }
      rows.push(...activities.slice(middleEnd).map(row))
      return rows
    }
  }
  return [
    ...activities.slice(0, middleStart).map(row),
    collapsedRangeRow(activities, middleStart, middleEnd),
    ...activities.slice(middleEnd).map(row),
  ]
}
