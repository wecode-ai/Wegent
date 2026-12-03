// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useSyncExternalStore } from 'react'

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
  const subscribe = useCallback(
    (listener: () => void) => catalog.subscribe(enabled ? issues : [], listener),
    [catalog, enabled, issues]
  )
  const assignmentsByIssueId = useSyncExternalStore(
    subscribe,
    catalog.getSnapshot,
    catalog.getSnapshot
  )
  return { assignmentsByIssueId, replaceIssueAssignments: catalog.replace }
}
