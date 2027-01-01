import { comesFirst, projectComesFirst, projectPriority, requestPriority } from './pendingPriority'
import type { RuntimeTaskAddress } from '@/types/api'
import { hasPendingIssueInput } from '@wegent/collaboration'
import { useMemo } from 'react'
import type { RuntimeInteractionsValue } from './RuntimeInteractionsContext'
import {
  interactionOriginalScheme,
  interactionSource,
  type InteractionSource,
  type RuntimeInteraction,
} from './runtimeInteractions'
import { weworkTaskScheme, weworkIssueScheme } from './scheme'
import {
  projectDismissalId,
  projectItemId,
  type PendingProjectIssueWithAge,
} from './usePendingProjectIssues'

export interface PendingWorkRow {
  id: string
  source: InteractionSource
  timestamp: number
  title: string
  question: string
  address?: RuntimeTaskAddress
  originalUrl?: string
  sourceMessageIds?: string[]
  waitingSince?: string | null
  conversation?: boolean
  project?: PendingProjectIssueWithAge
  projectAction?: 'reply' | 'review' | 'handle'
  followUp?: PendingProjectIssueWithAge['followUp']
  dismissalId?: string
  dismissed?: boolean
  issueClosure?: RuntimeInteraction['issueClosure']
  request?: RuntimeInteraction
}

function issueRank(row?: PendingWorkRow) {
  return row?.project ? projectPriority(row.project) : 0
}

export function orderWorkRows(rows: PendingWorkRow[], issues: PendingWorkRow[] = []) {
  // Stable partition of the newest-first request stream. The project index
  // already provides priority order, so the merge never re-sorts the queue.
  const buckets: PendingWorkRow[][] = []
  for (const row of rows) {
    const rank = row.request ? requestPriority(row.request) : 0
    ;(buckets[rank] ??= []).push(row)
  }
  const ordered: PendingWorkRow[] = []
  let i = 0
  let currentRank = issueRank(issues[i])
  buckets.forEach((bucket, rank) => {
    for (const row of bucket) {
      while (
        i < issues.length &&
        comesFirst(currentRank, issues[i].timestamp, rank, row.timestamp)
      ) {
        ordered.push(issues[i++])
        currentRank = issueRank(issues[i])
      }
      ordered.push(row)
    }
  })
  while (i < issues.length) ordered.push(issues[i++])
  const byId = new Map<string, PendingWorkRow>()
  const successor = new Map<string, string>()
  ordered.forEach((row, index) => {
    byId.set(row.id, row)
    successor.set(row.id, (ordered[index + 1] ?? ordered[0]).id)
  })
  return { rows: ordered, byId, successor }
}

export type PendingWorkQueue = ReturnType<typeof orderWorkRows>

/** A draft outlives the bounded history. Use its saved question only if the original aged out. */
export function useHandledWork(
  interactions: RuntimeInteractionsValue | null,
  pending: PendingWorkQueue['byId']
) {
  const history = interactions?.history
  const drafts = interactions?.replyDrafts
  const busy = interactions?.busy
  const archived = useMemo(() => new Set(history?.map(item => item.id)), [history])
  // Typing and queue refreshes preserve the retained draft index.
  const orderedDrafts = useMemo(
    () => [...(drafts ?? [])].sort((a, b) => b.interaction.answeredAt - a.interaction.answeredAt),
    [drafts]
  )
  return useMemo(() => {
    const unsent = new Map<string, string>()
    const recent = history ?? []
    const entries = []
    let index = 0
    for (const { interaction, text } of orderedDrafts) {
      const { id } = interaction
      if (!text || busy?.has(id) || pending.has(id)) continue
      unsent.set(id, text)
      if (archived.has(id)) continue
      while (index < recent.length && recent[index].answeredAt >= interaction.answeredAt) {
        entries.push(recent[index++])
      }
      entries.push(interaction)
    }
    entries.push(...recent.slice(index))
    return { archived, unsent, entries }
  }, [archived, history, orderedDrafts, busy, pending])
}

const queueSnapshots = new WeakMap<
  RuntimeInteraction[],
  { projects: PendingProjectIssueWithAge[] | undefined; queue: PendingWorkQueue }
>()

export function nextPendingRow(interactions: RuntimeInteractionsValue, id: string) {
  const requests = interactions.requestIndex
  const projects = interactions.projectIssues?.priorityIndex
  const current = requests?.position(id) ?? projects?.position(id)
  if (!current) return
  let request = requests?.after(current)
  let project = projects?.after(current)
  if (!request && !project) {
    request = requests?.first
    project = projects?.first
  }
  if (project && (!request || projectComesFirst(project, request)))
    return projectItemId(project) === id ? undefined : pendingProjectRow(project)
  return request && request.id !== id ? pendingRequestRow(request) : undefined
}

/** Materialize the full queue only for the list. */
export function usePendingWorkRows(interactions: RuntimeInteractionsValue | null) {
  const pending = interactions?.pending
  const projects = interactions?.projectIssues?.items
  return useMemo(() => {
    const cached = pending && queueSnapshots.get(pending)
    if (cached && cached.projects === projects) return cached.queue
    const rows = pending?.map(pendingRequestRow) ?? []
    const issues = projects?.map(pendingProjectRow) ?? []
    const queue = orderWorkRows(rows, issues)
    if (pending) queueSnapshots.set(pending, { projects, queue })
    return queue
  }, [pending, projects])
}

export function pendingProjectRow(project: PendingProjectIssueWithAge): PendingWorkRow {
  const { item, store, waitingSince } = project
  return {
    project,
    id: projectItemId(project),
    dismissalId: projectDismissalId(project),
    source: 'project',
    timestamp: project.timestamp,
    title:
      item.sequence_number > 0
        ? `#${item.sequence_number} · ${item.project_name}`
        : item.project_name,
    question: item.title,
    originalUrl: weworkIssueScheme(String(item.cloud_project_id), item.id, store),
    waitingSince,
    followUp: project.followUp,
    projectAction: hasPendingIssueInput(item)
      ? 'reply'
      : item.status === 'in_review'
        ? 'review'
        : 'handle',
  }
}

export function pendingDismissal(entry: PendingWorkRow) {
  return (
    entry.request ?? {
      id: entry.dismissalId ?? entry.id,
      source: entry.source,
      title: entry.title,
      question: entry.question,
      originalUrl: entry.originalUrl,
      answeredAt: Date.now(),
    }
  )
}

function pendingRequestRow(request: RuntimeInteraction): PendingWorkRow {
  const source = interactionSource(request)
  const conversation =
    source === 'stand_in' &&
    !request.sharedRequest &&
    !request.project?.rootCommentId &&
    !request.cached
  return {
    id: request.id,
    source,
    conversation,
    timestamp: request.createdAt,
    title: request.task.task.title,
    question: request.question,
    address: request.task.address,
    originalUrl: conversation
      ? weworkTaskScheme(request.task.address)
      : interactionOriginalScheme(request),
    sourceMessageIds: request.sourceMessageIds,
    waitingSince:
      request.sharedRequest?.waiting_since ??
      (request.sharedRequest?.recipient_user_id == null
        ? request.sharedRequest?.created_at
        : undefined),
    request,
  }
}
