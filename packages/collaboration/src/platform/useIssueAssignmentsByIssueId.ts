// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useSyncExternalStore } from 'react'

import type { SharedWorkspaceAssignmentsApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationIssue } from '../types'
import { createIssueAssignmentsCatalog } from './issueAssignmentsResource'

const NO_ISSUES: readonly CollaborationIssue[] = []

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
  const selection = enabled ? issues : NO_ISSUES
  const subscribe = useCallback(
    (listener: () => void) => catalog.subscribe(selection, listener),
    [catalog, selection]
  )
  const getSnapshot = useMemo(() => catalog.select(selection), [catalog, selection])
  const assignmentsByIssueId = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return { assignmentsByIssueId, replaceIssueAssignments: catalog.replace }
}
