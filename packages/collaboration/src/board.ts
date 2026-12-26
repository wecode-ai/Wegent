// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import {
  collaborationMessages,
  localizeStandardStatuses,
  type CollaborationTranslate,
} from './i18n'

import { configuredStatuses, defaultStatuses } from './projectStatuses'
import type { CollaborationIssue, CollaborationProject, CollaborationStatus } from './types'

export interface CollaborationBoardGroup {
  id: string
  label: string
  color?: CollaborationStatus['color']
  issues: CollaborationIssue[]
}

export { collectIssueSubtreeIds } from './issue-archive/prepareIssueArchive'

function assigneeLabel(issue: CollaborationIssue, unassigned: string): string {
  return (
    issue.assignee_group_name ??
    issue.assignee_name ??
    issue.assignee_agent_name ??
    issue.assignee_team_name ??
    unassigned
  )
}

export function groupBoardIssues(
  project: CollaborationProject,
  issues: CollaborationIssue[],
  statuses: CollaborationStatus[],
  unassigned: string,
  noTag: string
): CollaborationBoardGroup[] {
  const groupBy = project.board_config?.group_by ?? 'status'
  if (groupBy === 'status') {
    return statuses.map(status => ({
      id: status.id,
      label: status.name,
      color: status.color,
      issues: issues.filter(issue => issue.status === status.id),
    }))
  }

  const groups = new Map<string, CollaborationIssue[]>()
  for (const issue of issues) {
    const keys =
      groupBy === 'priority'
        ? [issue.priority]
        : groupBy === 'assignee'
          ? [assigneeLabel(issue, unassigned)]
          : issue.tags.length > 0
            ? issue.tags
            : [noTag]
    for (const key of keys) groups.set(key, [...(groups.get(key) ?? []), issue])
  }
  return [...groups.entries()].map(([id, groupedIssues]) => ({
    id,
    label: id,
    issues: groupedIssues,
  }))
}

export function projectStatuses(
  project: CollaborationProject,
  messages: (typeof collaborationMessages)['zh-CN'] | (typeof collaborationMessages)['en'],
  translate: CollaborationTranslate
): CollaborationStatus[] {
  const statuses = configuredStatuses(project)
  return statuses
    ? localizeStandardStatuses(statuses, translate)
    : defaultStatuses.map(({ id, label, color }) => ({ id, name: messages[label], color }))
}
