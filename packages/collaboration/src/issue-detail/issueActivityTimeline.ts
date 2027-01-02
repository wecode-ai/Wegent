import type { ProjectChatMessage } from '@wegent/chat-core'
import { isGeneratedAgentResourceName } from '../agent-form/resourceName'
import type {
  CollaborationAgent,
  SharedIssueAssignmentHistoryEntry,
  SharedIssueStatusHistoryEntry,
} from '../types'
import type { IssueActivityThreadModel, IssueCommentActivity } from './issueThreads'
import { publicExecutionReplyText } from './activityDisplayBody'
import { compareIssueTimestamps, issueThreadActivityTimestamp } from './issueTimestamp'

export function issueActivityTimeline({
  cards,
  enabled,
  createdAt,
  statusHistory,
  assignmentHistory,
  assignmentAgents,
}: {
  cards: IssueActivityThreadModel<ProjectChatMessage>[]
  enabled: boolean
  createdAt?: string
  statusHistory: SharedIssueStatusHistoryEntry[]
  assignmentHistory: SharedIssueAssignmentHistoryEntry[]
  assignmentAgents?: ReadonlyMap<string, CollaborationAgent>
}) {
  const comments: IssueCommentActivity<ProjectChatMessage>[] = cards.map((card, index) => ({
    kind: 'comment',
    at: card.discussionAt ?? issueThreadActivityTimestamp(card),
    index,
    card,
  }))
  if (!enabled) return comments
  const creation =
    createdAt && !statusHistory.some((entry) => entry.trigger === 'create')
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
      entry: assignmentAgents ? withAssignmentAgentName(entry, assignmentAgents) : entry,
    })),
    ...comments,
  ].sort((left, right) => {
    const delta = compareIssueTimestamps(left.at, right.at)
    const order = { created: 0, status: 1, assignment: 2, comment: 3 }
    if (!delta && left.kind === 'comment' && right.kind === 'comment') {
      return (
        left.card.root.sequenceNumber - right.card.root.sequenceNumber || left.index - right.index
      )
    }
    return delta || order[left.kind] - order[right.kind] || left.index - right.index
  })
}

function withAssignmentAgentName(
  entry: SharedIssueAssignmentHistoryEntry,
  agents: ReadonlyMap<string, CollaborationAgent>
): SharedIssueAssignmentHistoryEntry {
  if (entry.to_type !== 'agent' || !entry.to_id) return entry
  const agent = agents.get(entry.to_id)
  const name = entry.to_name?.trim()
  const displayName = agent?.name.trim()
  // Older assignments could store the resource name in the display-name field.
  const isDisplayName = (value: string | undefined) =>
    value &&
    value !== entry.to_id &&
    value !== agent?.agent_id &&
    ((agent?.agent_id && value === displayName) || !isGeneratedAgentResourceName(value))
  if (isDisplayName(name)) return entry
  return { ...entry, to_name: isDisplayName(displayName) ? displayName : null }
}

export type IssueActivity = ReturnType<typeof issueActivityTimeline>[number]

export type IssueActivityRow =
  | { kind: 'activity'; activity: IssueActivity }
  | {
      kind: 'collapsed'
      count: number
      firstSequence?: number
      lastSequence?: number
    }

/** Range summaries retain min/max sequence even when timestamp and sequence order differ. */
class ActivityRangeIndex {
  readonly messageIndices = new Map<string, number[]>()
  private readonly size: number
  private readonly first: Float64Array
  private readonly last: Float64Array

  constructor(activities: readonly IssueActivity[]) {
    this.size = activities.length
    this.first = new Float64Array(this.size * 2).fill(Infinity)
    this.last = new Float64Array(this.size * 2)
    activities.forEach((activity, index) => {
      if (activity.kind !== 'comment') return
      const { root, replies, executions } = activity.card
      const indexMessage = (message: ProjectChatMessage) => {
        const indices = this.messageIndices.get(message.messageId)
        if (indices) {
          if (indices.at(-1) !== index) indices.push(index)
        } else {
          this.messageIndices.set(message.messageId, [index])
        }
        const sequence = message.sequenceNumber
        if (Number.isFinite(sequence) && sequence > 0) {
          this.first[this.size + index] = Math.min(this.first[this.size + index], sequence)
          this.last[this.size + index] = Math.max(this.last[this.size + index], sequence)
        }
      }
      indexMessage(root)
      replies.forEach(indexMessage)
      executions?.forEach((run) => indexMessage(run.card.root))
    })
    for (let index = this.size - 1; index > 0; index--) {
      this.first[index] = Math.min(this.first[index * 2], this.first[index * 2 + 1])
      this.last[index] = Math.max(this.last[index * 2], this.last[index * 2 + 1])
    }
  }

  collapsedRow(start: number, end: number): Extract<IssueActivityRow, { kind: 'collapsed' }> {
    let firstSequence = Infinity
    let lastSequence = 0
    let left = start + this.size
    let right = end + this.size
    while (left < right) {
      if (left % 2) {
        firstSequence = Math.min(firstSequence, this.first[left])
        lastSequence = Math.max(lastSequence, this.last[left])
        left++
      }
      if (right % 2) {
        right--
        firstSequence = Math.min(firstSequence, this.first[right])
        lastSequence = Math.max(lastSequence, this.last[right])
      }
      left = Math.floor(left / 2)
      right = Math.floor(right / 2)
    }
    return {
      kind: 'collapsed',
      count: end - start,
      ...(lastSequence > 0 ? { firstSequence, lastSequence } : {}),
    }
  }
}

const activityRangeIndices = new WeakMap<readonly IssueActivity[], ActivityRangeIndex>()

function getActivityRangeIndex(activities: readonly IssueActivity[]): ActivityRangeIndex {
  const cached = activityRangeIndices.get(activities)
  if (cached) return cached
  const index = new ActivityRangeIndex(activities)
  activityRangeIndices.set(activities, index)
  return index
}

const MAX_SINGLE_ANCHOR_WINDOW = 20
const MAX_MULTI_ANCHOR_WINDOW = 10

/** Keep both ends of a long discussion without mounting its hidden middle. */
export function collapsedIssueActivity(
  activities: readonly IssueActivity[],
  expanded: boolean,
  anchorMessageIds?: string | readonly string[] | null
): IssueActivityRow[] {
  const row = (activity: IssueActivity): IssueActivityRow => ({
    kind: 'activity',
    activity,
  })
  if (expanded || activities.length <= 20) return activities.map(row)
  const rangeIndex = getActivityRangeIndex(activities)
  const middleStart = 2
  const middleEnd = activities.length - 10
  const requestedAnchors =
    typeof anchorMessageIds === 'string'
      ? anchorMessageIds
        ? [anchorMessageIds]
        : []
      : (anchorMessageIds ?? []).filter(Boolean)
  if (requestedAnchors.length > 0) {
    const indices = new Set<number>()
    for (const anchor of requestedAnchors) {
      for (const index of rangeIndex.messageIndices.get(anchor) ?? []) {
        if (index >= middleStart && index < middleEnd) indices.add(index)
      }
    }
    const foundIndices = [...indices].sort((left, right) => left - right)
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
          rows.push(rangeIndex.collapsedRow(cursor, start))
        }
        rows.push(...activities.slice(start, end).map(row))
        cursor = end
      }
      if (cursor < middleEnd) {
        rows.push(rangeIndex.collapsedRow(cursor, middleEnd))
      }
      rows.push(...activities.slice(middleEnd).map(row))
      return rows
    }
  }
  return [
    ...activities.slice(0, middleStart).map(row),
    rangeIndex.collapsedRow(middleStart, middleEnd),
    ...activities.slice(middleEnd).map(row),
  ]
}

/** Associate runs by message identity without adding them to unread or author counts. */
export function indexDiscussionExecutions(
  discussion: readonly IssueActivity[],
  executions: readonly IssueActivity[]
) {
  if (!executions.length) return (visible: IssueActivity[]) => visible
  const outputs = new Set<string>()
  const outputByRun = new Map<string, string>()
  for (const entry of discussion) {
    if (entry.kind !== 'comment') continue
    const { root } = entry.card
    if (root.sender.type !== 'agent' || root.metadata.activity_type === 'manager_assignment')
      continue
    outputs.add(root.messageId)
    const run = root.metadata.collaboration_execution_activity_id
    if (root.metadata.collaboration_turn_output === true && typeof run === 'string') {
      outputByRun.set(run, root.messageId)
    }
    const parent = root.replyToMessageId ?? root.rootMessageId
    if (parent && !outputByRun.has(parent)) {
      outputByRun.set(parent, root.messageId)
    }
  }
  const linked = new Map<string, IssueCommentActivity<ProjectChatMessage>[]>()
  const standalone: IssueActivity[] = []
  for (const entry of executions) {
    if (entry.kind !== 'comment') continue
    const { root } = entry.card
    // Mirrored results have already been removed by groupIssueTimelineThreads.
    // A reply must never replace the execution's own public text or assignment.
    if (
      root.metadata.activity_type === 'manager_assignment' ||
      (publicExecutionReplyText(root) ?? root.content).trim()
    ) {
      standalone.push(entry)
      continue
    }
    const owner =
      outputByRun.get(root.messageId) ??
      [root.triggerMessageId, root.replyToMessageId, root.rootMessageId].find(
        id => id && outputs.has(id)
      )
    if (!owner) {
      standalone.push(entry)
      continue
    }
    const rows = linked.get(owner) ?? []
    rows.push(entry)
    linked.set(owner, rows)
  }

  // Preserve the range index when navigating back to the same structural selection.
  const projections = new WeakMap<
    IssueActivity[],
    {
      filtered: boolean
      rows: IssueActivity[]
    }
  >()
  return (visible: IssueActivity[], filtered: boolean) => {
    const prior = projections.get(visible)
    if (prior?.filtered === filtered) return prior.rows
    const merged: IssueActivity[] = []
    let cursor = 0
    for (const entry of visible) {
      while (
        !filtered &&
        cursor < standalone.length &&
        compareIssueTimestamps(standalone[cursor].at, entry.at) < 0
      ) {
        merged.push(standalone[cursor++])
      }
      const executions = entry.kind === 'comment' && linked.get(entry.card.root.messageId)
      merged.push(executions ? { ...entry, card: { ...entry.card, executions } } : entry)
    }
    if (!filtered) {
      while (cursor < standalone.length) merged.push(standalone[cursor++])
    }
    projections.set(visible, { filtered, rows: merged })
    return merged
  }
}
