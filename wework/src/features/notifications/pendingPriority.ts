import { OrderedItemList } from '@wegent/collaboration/platform'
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
  return comparePriority(rank, time, otherRank, otherTime) < 0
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

function comparePriority(rank: number, time: number, otherRank: number, otherTime: number) {
  return rank - otherRank || otherTime - time
}

// Preserve the same stable order as orderWorkRows, including exact ties between sources.
type Position = { rank: number; time: number; project: boolean; index: number }
export function createProjectIndex<T>(items: T[]) {
  const positions = new Map<string, Position>()
  const ordered = new OrderedItemList<Position>(
    (a, b) =>
      comparePriority(a.rank, a.time, b.rank, b.time) ||
      Number(a.project) - Number(b.project) ||
      a.index - b.index
  )
  return {
    insert(id: string, index: number, rank: number, time: number) {
      const position = { rank, time, project: true, index }
      positions.set(id, position)
      ordered.insert(position)
    },
    remove(id: string) {
      const position = positions.get(id)
      if (position) ordered.remove(position)
    },
    snapshot() {
      const visible = ordered.snapshot()
      const at = (i: number) => {
        const entry = visible.getAt(i)
        return entry && items[entry.index]
      }
      return {
        position(id: string) {
          const entry = positions.get(id)
          return entry && visible.indexOf(entry) >= 0 ? entry : undefined
        },
        first: at(0),
        after: (position: Position) =>
          at(visible.lowerBoundIndex({ ...position, index: position.index + 1 })),
        toArray: () => Array.from(visible, entry => items[entry.index]),
      }
    },
  }
}

// Pending requests already arrive newest first. Preserve that order within each rank.
export function createRequestIndex() {
  const positions = new Map<string, Position>()
  const buckets: RuntimeInteraction[][] = []
  return {
    insert(item: RuntimeInteraction) {
      const rank = requestPriority(item)
      const bucket = (buckets[rank] ??= [])
      positions.set(item.id, { rank, time: item.createdAt, project: false, index: bucket.length })
      bucket.push(item)
    },
    position: (id: string) => positions.get(id),
    get first() {
      return buckets.find(Boolean)?.[0]
    },
    after(position: Position) {
      const bucket = buckets[position.rank]
      if (bucket) {
        const index = position.project
          ? firstOlderRequest(bucket, position.time)
          : position.index + 1
        if (bucket[index]) return bucket[index]
      }
      for (let rank = position.rank + 1; rank < buckets.length; rank++) {
        if (buckets[rank]) return buckets[rank][0]
      }
    },
  }
}

function firstOlderRequest(bucket: RuntimeInteraction[], time: number) {
  let low = 0
  let high = bucket.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (bucket[mid].createdAt >= time) low = mid + 1
    else high = mid
  }
  return low
}
