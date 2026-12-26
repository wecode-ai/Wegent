// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import {
  createCollaborationIssueCardModel,
  issueNeedsExecutionConfiguration,
  resolveIssueCardAssignee,
} from './model'

const labels = {
  assignee: 'Assignee',
  createdAt: 'Created',
  priority: {
    none: 'Normal',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    urgent: 'Urgent',
  },
  unassigned: 'Unassigned',
} as const

describe('collaboration issue card model', () => {
  it('resolves user, team and agent assignees through one precedence rule', () => {
    expect(
      resolveIssueCardAssignee({
        id: 'ISSUE-1',
        title: 'Issue',
        priority: 'none',
        assignee_name: 'Ada',
        assignee_team_name: 'Platform',
      })
    ).toEqual({ assigneeKind: 'user', assigneeName: 'Ada' })
    expect(
      resolveIssueCardAssignee({
        id: 'ISSUE-1',
        title: 'Issue',
        priority: 'none',
        assignee_team_name: 'Platform',
      })
    ).toEqual({ assigneeKind: 'team', assigneeName: 'Platform' })
    expect(
      resolveIssueCardAssignee(
        {
          id: 'ISSUE-1',
          title: 'Issue',
          priority: 'none',
          assignee_agent_id: 'agent-1',
        },
        { 'agent-1': 'Codex' }
      )
    ).toEqual({ assigneeKind: 'agent', assigneeName: 'Codex' })
  })

  it('builds shared reference, priority, tags, unread and creation-date display data', () => {
    expect(
      createCollaborationIssueCardModel({
        item: {
          id: 'ISSUE-1',
          title: 'Share the board card',
          priority: 'high',
          created_at: '2026-09-12T03:00:00Z',
          tags: ['frontend'],
          is_unread: true,
        },
        labels,
        reference: 'WEG-1',
      })
    ).toMatchObject({
      date: { value: '2026-09-12' },
      priorityLabel: 'High',
      reference: 'WEG-1',
      tags: ['frontend'],
      title: 'Share the board card',
      unread: true,
    })
  })

  it('uses creation time even when updates and deadlines have different dates', () => {
    expect(
      createCollaborationIssueCardModel({
        item: {
          id: 'ISSUE-1',
          title: 'No deadline',
          priority: 'none',
          created_at: '2026-09-14T00:00:00Z',
          updated_at: '2026-09-21T00:00:00Z',
          due_at: '2026-09-23T00:00:00Z',
        },
        reference: 'WEG-1',
        labels,
        now: new Date(2026, 8, 21),
      }).date
    ).toEqual({ value: '2026-09-14', label: '09-14' })
  })

  it('does not substitute another timestamp when creation time is absent', () => {
    expect(
      createCollaborationIssueCardModel({
        item: {
          id: 'ISSUE-1',
          title: 'No date',
          priority: 'none',
          updated_at: '2026-09-21',
          due_at: '2026-09-23',
        },
        reference: 'WEG-1',
        labels,
      }).date
    ).toBeNull()
  })

  it('keeps complete references and creation dates while shortening their card labels', () => {
    const build = (created_at: string) =>
      createCollaborationIssueCardModel({
        item: {
          id: 'ISSUE-16',
          title: 'Issue',
          priority: 'none',
          created_at,
          updated_at: '2026-09-20T00:00:00Z',
        },
        reference: 'PRJ3EB7D2-16',
        labels,
        now: new Date(2026, 8, 21),
      })
    expect(build('2026-09-21T00:00:00Z')).toMatchObject({
      reference: 'PRJ3EB7D2-16',
      shortReference: '#16',
      date: { value: '2026-09-21', label: '09-21' },
    })
    expect(build(new Date(2026, 8, 23, 0, 15).toISOString()).date?.label).toBe('09-23')
    expect(build('2026-09-23').date?.label).toBe('09-23')
    expect(build('2027-09-23').date?.label).toBe('2027-09-23')
  })

  it('flags a robot-owned card whose latest run is waiting for runtime configuration', () => {
    const build = (execution_state?: string | null) =>
      issueNeedsExecutionConfiguration({
        id: 'ISSUE-1',
        title: 'Issue',
        priority: 'none',
        execution_state,
      })
    expect(build('waiting_runtime')).toBe(true)
    expect(build('running')).toBe(false)
    expect(build('queued')).toBe(false)
    expect(build(null)).toBe(false)
    expect(build(undefined)).toBe(false)
  })
})

it('displays the collaboration group that owns an automatically assigned issue', () => {
  expect(
    resolveIssueCardAssignee({
      id: 'issue',
      title: 'Requirement',
      priority: 'none',
      assignee_group_id: 'group',
      assignee_group_name: '产品全流程小组',
    })
  ).toEqual({ assigneeKind: 'group', assigneeName: '产品全流程小组' })
})

it('keeps the group visible alongside the round assignee', () => {
  const item = {
    id: 'issue',
    title: 'Requirement',
    priority: 'none',
    assignee_group_id: 'group',
    assignee_group_name: '产品全流程小组',
  } as const
  expect(
    resolveIssueCardAssignee({ ...item, assignee_agent_id: 'dev' }, { dev: '研发工程师' }),
  ).toEqual({
    assigneeKind: 'group',
    assigneeName: '产品全流程小组 · 研发工程师',
  })
  expect(
    resolveIssueCardAssignee({
      ...item,
      assignee_user_id: 7,
      assignee_name: 'Ada',
    }),
  ).toEqual({ assigneeKind: 'group', assigneeName: '产品全流程小组 · Ada' })
})
