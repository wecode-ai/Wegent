// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { CollaborationIssue } from '../types'

export interface ConfirmedIssueRead {
  contentRevision: number
  activitySequence: number
}

function updatedReadCursor(
  confirmed: ConfirmedIssueRead | undefined,
  confirmation: CollaborationIssue,
): ConfirmedIssueRead | undefined {
  const contentRevision = Math.max(
    confirmed?.contentRevision ?? 0,
    confirmation.is_unread === false ? (confirmation.content_revision ?? 0) : 0,
  )
  const activitySequence = Math.max(
    confirmed?.activitySequence ?? 0,
    confirmation.activity_read_sequence ?? 0,
  )
  return contentRevision > (confirmed?.contentRevision ?? 0) ||
    activitySequence > (confirmed?.activitySequence ?? 0)
    ? { contentRevision, activitySequence }
    : confirmed
}

export function confirmIssueRead(
  reads: Record<string, ConfirmedIssueRead>,
  confirmation: CollaborationIssue,
): Record<string, ConfirmedIssueRead> {
  const confirmed = reads[confirmation.id]
  const updated = updatedReadCursor(confirmed, confirmation)
  return updated && updated !== confirmed ? { ...reads, [confirmation.id]: updated } : reads
}

export function newestIssue<I extends CollaborationIssue>(
  current: I | null | undefined,
  incoming: I,
): I {
  return current && isNewerIssue(current, incoming) ? current : incoming
}

export function isNewerIssue(current: CollaborationIssue, incoming: CollaborationIssue) {
  return (
    current.id === incoming.id &&
    (current.version > incoming.version ||
      (current.version === incoming.version &&
        (current.content_revision ?? 0) > (incoming.content_revision ?? 0)))
  )
}

// Board, mutation and read responses omit the detail-only relationship projection.
// An explicit list, including an empty one, always replaces a previous projection.
export function mergeIssueRelations<I extends CollaborationIssue>(
  current: I | null | undefined,
  incoming: I,
): I {
  if (
    current?.related_issues === undefined ||
    incoming.related_issues !== undefined ||
    incoming.id !== current.id ||
    incoming.cloud_project_id !== current.cloud_project_id ||
    incoming.can_view_detail === false ||
    incoming.invited_only
  ) {
    return incoming
  }
  return { ...incoming, related_issues: current.related_issues }
}

export function mergeIssueReadConfirmation<I extends CollaborationIssue>(
  current: I | null | undefined,
  confirmation: I,
  confirmed?: ConfirmedIssueRead,
): I {
  return mergeIssueReadCursor(
    mergeIssueRelations(current, newestIssue(current, confirmation)),
    updatedReadCursor(confirmed, confirmation),
  )
}

export function mergeIssueReadCursor<I extends CollaborationIssue>(
  issue: I,
  confirmed?: ConfirmedIssueRead,
): I {
  if (!confirmed) return issue
  const isUnread =
    issue.content_revision !== undefined && issue.content_revision <= confirmed.contentRevision
      ? false
      : issue.is_unread
  const activitySequence = Math.max(issue.activity_read_sequence ?? 0, confirmed.activitySequence)
  if (isUnread === issue.is_unread && activitySequence <= (issue.activity_read_sequence ?? 0))
    return issue
  return {
    ...issue,
    is_unread: isUnread,
    ...(activitySequence > 0 ? { activity_read_sequence: activitySequence } : {}),
  }
}

export interface IssueReadProjection {
  confirmedIssueReads: Record<string, ConfirmedIssueRead>
  selectedIssue: CollaborationIssue | null
  issues: CollaborationIssue[]
  myWork: CollaborationIssue[]
  projectItems: Record<string, CollaborationIssue[]>
}

// Keep the index alongside the immutable projection, never on the issue or in storage.
const positions = new WeakMap<CollaborationIssue[], Map<string, number>>()

function indexIssues(items: CollaborationIssue[]) {
  const existing = positions.get(items)
  if (existing) return existing
  const index = new Map<string, number>()
  items.forEach((item, offset) => index.set(item.id, offset))
  positions.set(items, index)
  return index
}

export function indexedIssue(items: CollaborationIssue[], id: string) {
  const offset = indexIssues(items).get(id)
  return offset === undefined ? undefined : items[offset]
}

export function projectIssueSnapshot(
  existing: CollaborationIssue[],
  incoming: CollaborationIssue[],
) {
  const previous = indexIssues(existing)
  const index = new Map<string, number>()
  const items = incoming.map((item, offset) => {
    const id = item.id
    index.set(id, offset)
    const old = previous.get(id)
    return newestIssue(old === undefined ? undefined : existing[old], item)
  })
  positions.set(items, index)
  return items
}

// A cursor projection preserves IDs and order. Keep a single owner for each
// mutable index so a later append cannot affect a branch of an older snapshot.
function copyIssues<I extends CollaborationIssue>(items: I[]) {
  const next = items.slice()
  const index = positions.get(items)
  if (index) {
    positions.delete(items)
    positions.set(next, index)
  }
  return next
}

export function mergeIssueBatch<T extends IssueReadProjection>(
  state: T,
  projectId: string,
  issues: CollaborationIssue[],
  active: boolean,
): T {
  let selectedIssue = state.selectedIssue
  const merge = (prior: CollaborationIssue[]) => {
    const index = indexIssues(prior)
    let next = prior
    for (const issue of issues) {
      const offset = index.get(issue.id)
      const old = offset === undefined ? undefined : next[offset]
      const cursor = state.confirmedIssueReads[issue.id]
      if (selectedIssue?.cloud_project_id === projectId && selectedIssue.id === issue.id) {
        const updated = mergeIssueRelations(selectedIssue, newestIssue(selectedIssue, issue))
        selectedIssue = mergeIssueReadCursor(updated, cursor)
      }
      const item = mergeIssueReadCursor(newestIssue(old, issue), cursor)
      if (old === item) continue
      if (next === prior) next = copyIssues(prior)
      if (offset === undefined) index.set(item.id, next.push(item) - 1)
      else next[offset] = item
    }
    return next
  }
  const prior = state.projectItems[projectId] ?? []
  const items = merge(prior)
  const activeItems = !active ? state.issues : prior === state.issues ? items : merge(state.issues)
  if (items === prior && activeItems === state.issues && selectedIssue === state.selectedIssue)
    return state
  return {
    ...state,
    selectedIssue,
    issues: activeItems,
    projectItems:
      items === prior ? state.projectItems : { ...state.projectItems, [projectId]: items },
  }
}

export function mergeIssueReadState<T extends IssueReadProjection>(
  previous: T,
  next: T,
  confirmation?: CollaborationIssue,
): T {
  const confirmedIssueReads = confirmation
    ? confirmIssueRead(next.confirmedIssueReads, confirmation)
    : next.confirmedIssueReads
  const cursorChanged = confirmedIssueReads !== previous.confirmedIssueReads
  const mergeIssue = <I extends CollaborationIssue>(issue: I): I =>
    mergeIssueReadCursor(issue, confirmedIssueReads[issue.id])
  const mergeList = <I extends CollaborationIssue>(before: I[], items: I[]): I[] => {
    if (!cursorChanged && before === items) return items
    let result = items
    function apply(item: I, offset: number) {
      const updated = mergeIssue(item)
      if (updated === item) return
      if (result === items) result = copyIssues(items)
      result[offset] = updated
    }
    const index = positions.get(items)
    if (
      index &&
      before === items &&
      confirmation &&
      previous.confirmedIssueReads === next.confirmedIssueReads
    ) {
      const offset = index.get(confirmation.id)
      if (offset !== undefined) apply(items[offset], offset)
    } else items.forEach(apply)
    return result
  }
  const issues = mergeList(previous.issues, next.issues)
  return {
    ...next,
    confirmedIssueReads,
    selectedIssue:
      !cursorChanged && previous.selectedIssue === next.selectedIssue
        ? next.selectedIssue
        : next.selectedIssue
          ? mergeIssue(next.selectedIssue)
          : null,
    issues,
    myWork: mergeList(previous.myWork, next.myWork),
    projectItems:
      !cursorChanged && previous.projectItems === next.projectItems
        ? next.projectItems
        : Object.fromEntries(
            Object.entries(next.projectItems).map(([projectId, items]) => [
              projectId,
              items === next.issues
                ? issues
                : mergeList(previous.projectItems[projectId] ?? [], items),
            ]),
          ),
  }
}
