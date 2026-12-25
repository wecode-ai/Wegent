// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { issueGroupLabel } from '../issueGroupLabel'
import { parseBackendTimestamp } from '../issue-detail/issueTimestamp'
import { localDateKey } from '../project-schedule/model'
import type { CollaborationPriority } from '../types'

export interface CollaborationIssueCardItem {
  assignee_user_id?: number | null
  created_by_user_id?: number
  created_by_user_name?: string | null
  human_requests?: readonly import('../issueParticipation').IssueHumanRequest[]
  status?: string
  id: string
  title: string
  priority: CollaborationPriority
  created_at?: string | null
  due_at?: string | null
  updated_at?: string | null
  tags?: readonly string[] | null
  is_unread?: boolean
  assignee_group_id?: string | null
  assignee_group_name?: string | null
  assignee_name?: string | null
  assignee_agent_id?: string | null
  assignee_agent_name?: string | null
  assignee_team_id?: number | null
  assignee_team_name?: string | null
  execution_state?: string | null
  ai_state?: { status?: string | null; agent_name?: string | null } | null
  processing_actor?: { kind: 'agent' | 'stand_in'; name: string } | null
}

/**
 * A robot-owned Issue whose latest Run is blocked on missing model or
 * workspace configuration. The board card shows the reason so the owner is not
 * left guessing why an in-progress Issue is not running.
 */
export function issueNeedsExecutionConfiguration(item: CollaborationIssueCardItem): boolean {
  return item.execution_state === 'waiting_runtime'
}

export interface CollaborationIssueCardDisplay {
  showAssignee: boolean
  showDate: boolean
  showPriority: boolean
  showReference?: boolean
  showTags: boolean
}

export interface CollaborationIssueCardLabels {
  participation?: { agent: string; standIn: string; human: (name: string) => string }
  statuses?: Readonly<Record<string, string>>
  assignee: string
  createdAt: string
  priority: Record<CollaborationPriority, string>
  unassigned: string
}

export interface CollaborationIssueCardModel {
  assigneeKind: 'agent' | 'team' | 'group' | 'user' | null
  assigneeName: string | null
  date: {
    value: string
    label: string
  } | null
  priority: CollaborationPriority
  priorityLabel: string
  reference: string
  shortReference: string
  statusLabel?: string
  tags: readonly string[]
  title: string
  unread: boolean
}

export function resolveIssueCardAssignee(
  item: CollaborationIssueCardItem,
  agentNames?: Readonly<Record<string, string>>
): Pick<CollaborationIssueCardModel, 'assigneeKind' | 'assigneeName'> {
  if (item.assignee_group_id) {
    return {
      assigneeKind: 'group',
      assigneeName: issueGroupLabel(item, {
        agent: item.assignee_agent_id ? agentNames?.[item.assignee_agent_id] : undefined,
      }),
    }
  }
  if (item.assignee_name) {
    return { assigneeKind: 'user', assigneeName: item.assignee_name }
  }
  if (item.assignee_team_name) {
    return { assigneeKind: 'team', assigneeName: item.assignee_team_name }
  }
  if (item.assignee_agent_id) {
    return {
      assigneeKind: 'agent',
      assigneeName: item.assignee_agent_name ?? agentNames?.[item.assignee_agent_id] ?? null,
    }
  }
  return { assigneeKind: null, assigneeName: null }
}

function formatIssueCardDate(value?: string | null): string | null {
  if (!value) return null
  if (value.length === 10) return value
  const date = parseBackendTimestamp(value)
  return date ? localDateKey(date) : value
}

export function createCollaborationIssueCardModel({
  agentNames,
  item,
  labels,
  reference,
  now = new Date(),
}: {
  agentNames?: Readonly<Record<string, string>>
  item: CollaborationIssueCardItem
  labels: CollaborationIssueCardLabels
  reference: string
  now?: Date
}): CollaborationIssueCardModel {
  const assignee = resolveIssueCardAssignee(item, agentNames)
  const date = formatIssueCardDate(item.created_at)
  const shortReference = reference.match(/-(\d+)$/)?.[1]
  return {
    ...assignee,
    date: date
      ? {
          value: date,
          label: date.startsWith(`${now.getFullYear()}-`) ? date.slice(5) : date,
        }
      : null,
    priority: item.priority,
    priorityLabel: labels.priority[item.priority],
    reference,
    shortReference: shortReference ? `#${shortReference}` : reference,
    statusLabel: item.status ? (labels.statuses?.[item.status] ?? item.status) : undefined,
    tags: item.tags ?? [],
    title: item.title,
    unread: Boolean(item.is_unread),
  }
}
