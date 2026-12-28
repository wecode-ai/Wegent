import type { RuntimeTaskAddress } from '@/types/api'
import { useMemo } from 'react'
import type { RuntimeInteractionsValue } from './RuntimeInteractionsContext'
import {
  interactionOriginalScheme,
  interactionSource,
  type InteractionSource,
  type RuntimeInteraction,
} from './runtimeInteractions'
import { weworkIssueScheme } from './scheme'
import { projectDismissalId, projectItemId } from './usePendingProjectIssues'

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
  projectItem?: boolean
  dismissalId?: string
  dismissed?: boolean
  request?: RuntimeInteraction
}

export function groupWorkRows(rows: PendingWorkRow[]) {
  const bySource = new Map<InteractionSource, PendingWorkRow[]>()
  const byId = new Map<string, PendingWorkRow>()
  for (const row of rows) {
    const group = bySource.get(row.source)
    if (group) group.push(row)
    else bySource.set(row.source, [row])
    byId.set(row.id, row)
  }
  const groups = Array.from(bySource, ([source, entries]) => ({ source, entries }))
  const ordered = groups.flatMap(group => group.entries)
  const successor = new Map<string, string>()
  ordered.forEach((row, index) => successor.set(row.id, (ordered[index + 1] ?? ordered[0]).id))
  return { groups, rows: ordered, byId, successor }
}

export type PendingWorkQueue = ReturnType<typeof groupWorkRows>

/** Keep the first request and first visible Issue in the same order as the sidebar preview. */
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
    for (const project of projects ?? []) {
      const { item, store, waitingSince } = project
      rows.push({
        id: projectItemId(project),
        dismissalId: projectDismissalId(project),
        source: 'project',
        timestamp: Date.parse(waitingSince ?? item.updated_at),
        title: item.project_name,
        question: item.title,
        originalUrl: weworkIssueScheme(String(item.cloud_project_id), item.id, store),
        waitingSince,
        projectItem: true,
      })
    }
    return groupWorkRows(rows)
  }, [pending, projects])
}
