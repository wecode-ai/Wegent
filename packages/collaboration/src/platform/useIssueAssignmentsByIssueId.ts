// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useMemo, useSyncExternalStore } from 'react'

import type { SharedWorkspaceAssignmentsApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationIssue } from '../types'
import { createIssueAssignmentsCatalog } from './issueAssignmentsResource'

export function useIssueAssignmentsByIssueId({
  assignmentsApi,
  issues,
  enabled = true,
}: {
  assignmentsApi: SharedWorkspaceAssignmentsApi | undefined
  issues: CollaborationIssue[]
  enabled?: boolean
}) {
  const catalog = useMemo(() => createIssueAssignmentsCatalog(assignmentsApi), [assignmentsApi])
  // Assignment reads belong to issue IDs. Row refreshes and sorting can replace the issue array.
  const selectionKey = useMemo(
    () => JSON.stringify(enabled ? [...new Set(issues.map(issue => issue.id))].sort() : []),
    [enabled, issues]
  )
  const selection = useMemo(
    () => catalog.select(JSON.parse(selectionKey) as string[]),
    [catalog, selectionKey]
  )
  const assignmentsByIssueId = useSyncExternalStore(
    selection.subscribe,
    selection.getSnapshot,
    selection.getSnapshot
  )
  return { assignmentsByIssueId, replaceIssueAssignments: selection.replace }
}
