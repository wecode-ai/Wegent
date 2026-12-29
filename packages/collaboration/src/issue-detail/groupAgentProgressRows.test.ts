// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { ProjectChatMessage } from '@wegent/chat-core'
import { describe, expect, it } from 'vitest'
import { groupConsecutiveAgentProgressRows } from './groupAgentProgressRows'
import { collapsedIssueActivity, type IssueActivityRow } from './issueActivityTimeline'

function commentRow(
  id: string,
  at: string,
  overrides: {
    senderType?: 'agent' | 'user'
    senderId?: string
    senderName?: string
    actorUserId?: string | null
    actorDisplayName?: string | null
    type?: ProjectChatMessage['type']
    content?: string
    sequenceNumber?: number
    status?: ProjectChatMessage['status']
    runtimeAddress?: ProjectChatMessage['runtimeAddress']
    replies?: ProjectChatMessage[]
    metadata?: Record<string, unknown>
  } = {}
): IssueActivityRow {
  const root: ProjectChatMessage = {
    messageId: id,
    projectId: 'proj-1',
    type: overrides.type ?? 'text',
    sender: {
      type: overrides.senderType ?? 'agent',
      id: overrides.senderId ?? 'agent-1',
      name: overrides.senderName ?? 'reviewer-bot',
    },
    actorUserId: overrides.actorUserId,
    actorDisplayName: overrides.actorDisplayName,
    content: overrides.content ?? 'Checking repository files...',
    createdAt: at,
    sequenceNumber: overrides.sequenceNumber ?? 1,
    status: overrides.status ?? 'completed',
    runtimeAddress: overrides.runtimeAddress,
    metadata: overrides.metadata ?? {},
  }
  const replies = overrides.replies ?? []
  return {
    kind: 'activity',
    activity: {
      kind: 'comment',
      at,
      index: 0,
      card: { root, replies, displayReplies: replies },
    },
  }
}

describe('groupConsecutiveAgentProgressRows', () => {
  it('collapses consecutive explicit progress updates across mixed UTC formats', () => {
    const rows: IssueActivityRow[] = [
      commentRow('m1', '2026-12-09T06:17:00', {
        type: 'agent_status',
        sequenceNumber: 1,
        content: '开始检查 PR',
      }),
      commentRow('m2', '2026-12-09T06:18:00Z', {
        type: 'agent_chunk',
        sequenceNumber: 2,
        content: '已委派子任务核对',
      }),
      commentRow('m3', '2026-12-09T06:19:00', {
        type: 'text',
        metadata: { kind: 'task_ai_subagent' },
        sequenceNumber: 3,
        content: '正在汇总检查结论',
      }),
      commentRow('m4', '2026-12-09T06:30:00Z', {
        senderType: 'user',
        senderId: 'user-1',
        senderName: 'alice',
        sequenceNumber: 4,
        content: '复审结论如下',
      }),
    ]
    const grouped = groupConsecutiveAgentProgressRows(rows)
    expect(grouped).toHaveLength(2)
    expect(grouped[0]).toMatchObject({
      kind: 'agent-progress-group',
      author: 'reviewer-bot',
      firstSequence: 1,
      lastSequence: 3,
      lastAt: '2026-12-09T06:19:00',
    })
    if (grouped[0].kind === 'agent-progress-group') {
      expect(grouped[0].items.map(item => item.card.root.messageId)).toEqual(['m1', 'm2', 'm3'])
    }
    expect(grouped[1].kind).toBe('activity')
  })

  it('never collapses short plain-text conclusions or manager decision rationales', () => {
    const rows: IssueActivityRow[] = [
      commentRow('m1', '2026-12-09T06:17:00Z', {
        type: 'text',
        sequenceNumber: 1,
        content: '已复核完成，同意合并。',
      }),
      commentRow('m2', '2026-12-09T06:18:00Z', {
        type: 'text',
        sequenceNumber: 2,
        content: '已补充验证结论。',
      }),
      commentRow('m3', '2026-12-09T06:18:30Z', {
        type: 'text',
        metadata: { activity_type: 'manager_status_comment' },
        sequenceNumber: 3,
        content: '已指派给后端负责跟进。',
      }),
      commentRow('m4', '2026-12-09T06:18:45Z', {
        type: 'text',
        metadata: { activity_type: 'manager_status_comment' },
        sequenceNumber: 4,
        content: '等待测试验证后关闭。',
      }),
      commentRow('m5', '2026-12-09T06:19:00Z', {
        senderType: 'user',
        senderId: 'user-1',
        senderName: 'alice',
        sequenceNumber: 5,
        content: '收到',
      }),
    ]
    const grouped = groupConsecutiveAgentProgressRows(rows)
    expect(grouped).toHaveLength(5)
    expect(grouped.every(row => row.kind === 'activity')).toBe(true)
  })

  it('does not collapse execution cards, links/attachments, active/failed statuses, or distinct stand-in owners', () => {
    const rows: IssueActivityRow[] = [
      commentRow('exec-1', '2026-12-09T06:10:00Z', {
        type: 'agent_status',
        sequenceNumber: 1,
        runtimeAddress: { deviceId: 'dev-1', taskId: 'task-1' },
      }),
      commentRow('exec-2', '2026-12-09T06:11:00Z', {
        type: 'agent_status',
        sequenceNumber: 2,
        metadata: { activity_type: 'member_execution' },
      }),
      commentRow('exec-3', '2026-12-09T06:12:00Z', {
        type: 'agent_status',
        sequenceNumber: 3,
        metadata: { backend_task_id: 42, execution_url: 'https://example.com/tasks/42' },
      }),
      commentRow('link-1', '2026-12-09T06:13:00Z', {
        type: 'agent_status',
        sequenceNumber: 4,
        content: '已创建 PR https://example.com/org/repo/pull/123',
      }),
      commentRow('attach-1', '2026-12-09T06:14:00Z', {
        type: 'agent_status',
        sequenceNumber: 5,
        content: '报告已上传 [report.md](wegent://attachments/att-1)',
      }),
      commentRow('pending-1', '2026-12-09T06:15:00Z', {
        sequenceNumber: 6,
        type: 'agent_status',
        status: 'pending',
        metadata: { run_status: 'waiting_approval' },
      }),
      commentRow('failed-1', '2026-12-09T06:16:00Z', {
        sequenceNumber: 7,
        type: 'agent_status',
        status: 'failed',
        metadata: { run_status: 'failed' },
      }),
      commentRow('standin-a', '2026-12-09T06:17:00Z', {
        type: 'agent_status',
        sequenceNumber: 8,
        senderId: 'stand-in:primary',
        senderName: '我的助理',
        actorUserId: '1',
        actorDisplayName: 'alice',
      }),
      commentRow('standin-b', '2026-12-09T06:18:00Z', {
        type: 'agent_status',
        sequenceNumber: 9,
        senderId: 'stand-in:primary',
        senderName: '我的助理',
        actorUserId: '2',
        actorDisplayName: 'bob',
      }),
      commentRow('standin-b-2', '2026-12-09T06:19:00Z', {
        type: 'text',
        metadata: { kind: 'task_ai_subagent' },
        sequenceNumber: 10,
        senderId: 'stand-in:primary',
        senderName: '我的助理',
        actorUserId: '2',
        actorDisplayName: 'bob',
      }),
      commentRow('tail', '2026-12-09T06:20:00Z', {
        senderType: 'user',
        senderId: 'user-1',
        senderName: 'alice',
        sequenceNumber: 11,
        content: '收到',
      }),
    ]
    const grouped = groupConsecutiveAgentProgressRows(rows, { delegatedLabel: '助理代办' })
    // Only standin-b + standin-b-2 (same actorUserId: '2') merge into 1 group with owner prefix.
    const groups = grouped.filter(row => row.kind === 'agent-progress-group')
    expect(groups).toHaveLength(1)
    if (groups[0].kind === 'agent-progress-group') {
      expect(groups[0].author).toBe('bob (助理代办)')
      expect(groups[0].items.map(item => item.card.root.messageId)).toEqual([
        'standin-b',
        'standin-b-2',
      ])
    }
  })

  it('does not collapse across >15m gaps, replies, structured conclusions, streaming, or pinned items', () => {
    const rows: IssueActivityRow[] = [
      commentRow('gap-1', '2026-12-09T06:00:00Z', { type: 'agent_status', sequenceNumber: 1 }),
      commentRow('gap-2', '2026-12-09T06:20:00Z', { type: 'agent_status', sequenceNumber: 2 }),
      commentRow('with-reply', '2026-12-09T06:21:00Z', {
        type: 'agent_status',
        sequenceNumber: 3,
        replies: [
          {
            messageId: 'r1',
            projectId: 'proj-1',
            type: 'text',
            sender: { type: 'user', id: 'user-1', name: 'alice' },
            content: 'ok',
            createdAt: '2026-12-09T06:22:00Z',
            sequenceNumber: 4,
            status: 'completed',
            metadata: {},
          },
        ],
      }),
      commentRow('structured', '2026-12-09T06:22:00Z', {
        type: 'agent_status',
        sequenceNumber: 5,
        content: '1. 第一项问题\n2. 第二项问题',
      }),
      commentRow('pinned', '2026-12-09T06:23:00Z', { type: 'agent_status', sequenceNumber: 6 }),
      commentRow('streaming', '2026-12-09T06:24:00Z', {
        type: 'agent_status',
        sequenceNumber: 7,
        status: 'streaming',
      }),
      commentRow('standin-result', '2026-12-09T06:25:00Z', {
        type: 'agent_status',
        sequenceNumber: 8,
        content: '已确认，可以合并。',
        metadata: { member_assistant_result: { status: 'completed', summary: '已确认，可以合并。' } },
      }),
      commentRow('after-result', '2026-12-09T06:26:00Z', {
        type: 'agent_status',
        sequenceNumber: 9,
        content: '已完成后续检查。',
      }),
    ]
    const grouped = groupConsecutiveAgentProgressRows(rows, {
      pinnedMessageIds: new Set(['pinned']),
    })
    expect(grouped.every(row => row.kind === 'activity')).toBe(true)
    expect(grouped).toHaveLength(rows.length)
  })

  it('bounds mounted rows while keeping distant reply and notification anchors both mounted', () => {
    const activities = Array.from({ length: 100 }, (_, index) => {
      const row = commentRow(`m-${index + 1}`, `2026-12-09T06:${String(index % 60).padStart(2, '0')}:00Z`, {
        sequenceNumber: index + 1,
      })
      if (row.kind !== 'activity') throw new Error('expected activity row')
      return row.activity
    })
    const rows = collapsedIssueActivity(activities, false, ['m-15', 'm-65'])
    const mountedIds = rows
      .filter(
        (row): row is Extract<IssueActivityRow, { kind: 'activity' }> =>
          row.kind === 'activity' && row.activity.kind === 'comment'
      )
      .map(row => row.activity.card.root.messageId)
    const collapsedPlaceholders = rows.filter(row => row.kind === 'collapsed')
    expect(mountedIds.length).toBeLessThanOrEqual(32)
    expect(mountedIds).toContain('m-15')
    expect(mountedIds).toContain('m-65')
    expect(collapsedPlaceholders).toEqual([
      { kind: 'collapsed', count: 12, firstSequence: 3, lastSequence: 14 },
      { kind: 'collapsed', count: 40, firstSequence: 25, lastSequence: 64 },
      { kind: 'collapsed', count: 16, firstSequence: 75, lastSequence: 90 },
    ])
    const nextRows = collapsedIssueActivity(activities, false, 'm-15')
    expect(nextRows.filter(row => row.kind === 'collapsed')).toEqual([
      { kind: 'collapsed', count: 12, firstSequence: 3, lastSequence: 14 },
      { kind: 'collapsed', count: 56, firstSequence: 35, lastSequence: 90 },
    ])
  })
})
