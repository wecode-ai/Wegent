import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { createCollaborationTranslator } from '../i18n'
import { assignmentHistoryLabels, IssueAssignmentHistoryList } from './IssueHistoryLists'
import { issueActivityTimeline } from './issueActivityTimeline'

it('uses local agent identities for legacy activity and preserves display-name snapshots', () => {
  const resourceName = 'agent-mx7yi32k-58ix9s'
  const active = { id: 'worker', agent_id: resourceName, name: 'OpenCode workspace agent' }
  const entry = {
    by_user_id: 0,
    to_type: 'agent',
    action: 'assign',
    at: '2026-10-31T00:00:00Z',
  } as const
  const activity = issueActivityTimeline({
    cards: [],
    enabled: true,
    statusHistory: [],
    assignmentHistory: [
      { ...entry, to_id: active.id, to_name: resourceName },
      { ...entry, to_id: active.id, to_name: 'Previous display name' },
      { ...entry, to_id: 'missing', to_name: 'agent-mx7yi32k-58ix9t' },
    ],
    assignmentAgents: new Map([[active.id, active]]),
  })
  expect(activity.map(row => (row.kind === 'assignment' ? row.entry.to_name : undefined))).toEqual([
    'OpenCode workspace agent',
    'Previous display name',
    null,
  ])
})

it('labels system assignments without exposing the reserved user identifier', () => {
  const html = renderToStaticMarkup(createElement(IssueAssignmentHistoryList, {
    entries: [{ by_user_id: 0, to_type: 'agent', to_id: 'worker', to_name: 'Worker', action: 'assign', at: '2026-10-31T00:00:00Z' }],
    memberName: () => null,
    labels: assignmentHistoryLabels(createCollaborationTranslator('en')),
  }))
  expect(html).toContain('System')
  expect(html).toContain('Worker')
  expect(html).not.toContain('#0')
})

it.each([false, true])('labels legacy and explicit redelivery history (marked=%s)', marked => {
  const html = renderToStaticMarkup(
    createElement(IssueAssignmentHistoryList, {
      entries: [
        {
          by_user_id: 1,
          to_type: 'user',
          to_id: '2',
          action: 'reassign',
          ...(marked ? { redeliver: true } : {}),
          at: '2026-10-31T00:00:00Z',
        },
      ],
      memberName: userId => `User ${userId}`,
      labels: assignmentHistoryLabels(createCollaborationTranslator('en')),
    })
  )
  expect(html).toContain(marked ? 'Redeliver' : 'Reassign')
})
