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
import { weworkIssueScheme } from './scheme'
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
  projectAction?: 'reply' | 'review' | 'handle'
  followUp?: PendingProjectIssueWithAge['followUp']
  dismissalId?: string
  dismissed?: boolean
  issueClosure?: RuntimeInteraction['issueClosure']
  request?: RuntimeInteraction
}

export function groupWorkRows(rows: PendingWorkRow[], issues: PendingWorkRow[] = []) {
  const bySource = new Map<InteractionSource, PendingWorkRow[]>()
  const byId = new Map<string, PendingWorkRow>()
  // Both inputs are newest first. Prefer a question on a tie.
  let nextIssue = 0
  let nextRow = 0
  while (nextRow < rows.length || nextIssue < issues.length) {
    const row =
      nextRow === rows.length ||
      (nextIssue < issues.length && issues[nextIssue].timestamp > rows[nextRow].timestamp)
        ? issues[nextIssue++]
        : rows[nextRow++]
    const group = bySource.get(row.source)
    if (group) group.push(row)
    else bySource.set(row.source, [row])
    byId.set(row.id, row)
  }
  const groups = Array.from(bySource, ([source, entries]) => ({
    source,
    entries,
  }))
  const ordered = groups.flatMap(group => group.entries)
  const successor = new Map<string, string>()
  ordered.forEach((row, index) => successor.set(row.id, (ordered[index + 1] ?? ordered[0]).id))
  return { groups, rows: ordered, byId, successor }
}

export type PendingWorkQueue = ReturnType<typeof groupWorkRows>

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

/** Merge requests and ordinary Issues before deriving the display and advance order. */
export function usePendingWorkRows(interactions: RuntimeInteractionsValue | null) {
  const pending = interactions?.pending
  const projects = interactions?.projectIssues?.items
  return useMemo(() => {
    const rows: PendingWorkRow[] = []
    for (const request of pending ?? []) {
      rows.push({
        id: request.id,
        source: interactionSource(request),
        timestamp: request.createdAt,
        title: request.task.task.title,
        question: request.question,
        address: request.task.address,
        originalUrl: interactionOriginalScheme(request),
        sourceMessageIds: request.sourceMessageIds,
        waitingSince:
          request.sharedRequest?.waiting_since ??
          (request.sharedRequest?.recipient_user_id == null
            ? request.sharedRequest?.created_at
            : undefined),
        request,
      })
    }
    const issues: PendingWorkRow[] = []
    for (const project of projects ?? []) {
      const { item, store, waitingSince } = project
      issues.push({
        id: projectItemId(project),
        dismissalId: projectDismissalId(project),
        source: 'project',
        timestamp: project.timestamp,
        title: item.project_name,
        question: item.title,
        originalUrl: weworkIssueScheme(String(item.cloud_project_id), item.id, store),
        waitingSince,
        followUp: project.followUp,
        projectAction: hasPendingIssueInput(item)
          ? 'reply'
          : item.status === 'in_review'
            ? 'review'
            : 'handle',
      })
    }
    return groupWorkRows(rows, issues)
  }, [pending, projects])
}
