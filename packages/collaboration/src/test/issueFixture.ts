import type { CollaborationIssue } from '../types'

export function issueFixture(overrides: Partial<CollaborationIssue>): CollaborationIssue {
  return {
    id: 'issue-1',
    cloud_project_id: 'project-1',
    sequence_number: 1,
    parent_id: null,
    created_by_user_id: 1,
    assignee_user_id: null,
    title: 'Issue',
    description: '',
    status: 'pending',
    priority: 'none',
    due_at: null,
    tags: [],
    sort_order: 0,
    version: 1,
    created_at: '2026-09-14T00:00:00Z',
    updated_at: '2026-09-14T00:00:00Z',
    completed_at: null,
    ...overrides,
  }
}
