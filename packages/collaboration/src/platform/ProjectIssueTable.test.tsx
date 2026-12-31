import { sdkSelectValue } from '../test/selectControl'
// @vitest-environment jsdom

// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { act, useState } from 'react'
import { setupTestRoot } from '../test/setupTestRoot'
import { describe, expect, it, vi } from 'vitest'

import type { CollaborationAssignment, CollaborationIssue } from '../types'
import { createCollaborationTranslator } from '../i18n'
import { ProjectIssueTable } from './ProjectIssueTable'
import { visibleIssueAssignments } from './model'

const issue = {
  id: 'issue-1',
  cloud_project_id: 'project-1',
  sequence_number: 1,
  parent_id: null,
  created_by_user_id: 1,
  assignee_user_id: 7,
  assignee_name: '旧负责人',
  title: 'Keyboard accessible issue',
  description: '',
  status: 'inbox',
  priority: 'none',
  due_at: null,
  tags: [],
  sort_order: 0,
  version: 1,
  created_at: '2026-09-11T00:00:00Z',
  updated_at: '2026-09-11T00:00:00Z',
  completed_at: null,
  can_edit: true,
} satisfies CollaborationIssue

const assignment = {
  id: 'assignment-1',
  issue_id: issue.id,
  target_type: 'agent',
  target_id: 'agent-1',
  target_name: '真实智能体',
  workflow_step: null,
  body: '',
  comment_id: null,
  created_by_user_id: 1,
  created_by_user_name: '李明',
  status: 'active',
  created_at: '2026-09-11T00:00:00Z',
  updated_at: '2026-09-11T00:00:00Z',
} satisfies CollaborationAssignment
const secondIssue = {
  ...issue,
  id: 'issue-2',
  sequence_number: 2,
  title: 'Second issue',
  status: 'in_progress',
  tags: ['backend'],
} satisfies CollaborationIssue
const secondAssignment = {
  ...assignment,
  id: 'assignment-2',
  issue_id: secondIssue.id,
  target_type: 'human',
  target_id: '8',
  target_name: '王芳',
} satisfies CollaborationAssignment

describe('ProjectIssueTable', () => {

  const view = setupTestRoot()

  function render(
    assignmentsByIssueId: Record<string, CollaborationAssignment[]>,
    onOpen = vi.fn(),
    issues: CollaborationIssue[] = [issue],
    projectKey?: string
  ) {
    act(() => {
      view.root.render(
        <ProjectIssueTable
          issues={issues}
          assignmentsByIssueId={assignmentsByIssueId}
          emptyLabel="Empty"
          issueLabel="Issue"
          statusLabel="Status"
          assignmentsLabel="Assignments"
          updatedLabel="Updated"
          projectKey={projectKey}
          onOpen={onOpen}
        />
      )
    })
    return onOpen
  }

  it('keeps filter recovery and one create action when a milestone has no matching Issues', () => {
    const onCreate = vi.fn()
    function FilteredTable() {
      const [filtered, setFiltered] = useState(true)
      return (
        <ProjectIssueTable
          issues={filtered ? [] : [issue]}
          assignmentsByIssueId={{}}
          emptyLabel="Empty milestone"
          issueLabel="Issue"
          statusLabel="Status"
          assignmentsLabel="Assignments"
          updatedLabel="Updated"
          createLabel="New Issue"
          onCreate={onCreate}
          onOpen={vi.fn()}
          toolbarAction={
            <button data-testid="restore-milestone-filter" onClick={() => setFiltered(false)}>
              All milestones
            </button>
          }
        />
      )
    }
    act(() => view.root.render(<FilteredTable />))
    expect(
      view.container.querySelector('[data-testid="collaboration-issue-table-empty"]')
    ).not.toBeNull()
    const create = view.container.querySelector<HTMLButtonElement>(
      '[data-testid="collaboration-issue-table-empty-create"]'
    )!
    act(() => create.click())
    expect(onCreate).toHaveBeenCalledOnce()
    expect(view.container.querySelectorAll('.collaboration-primary-button')).toHaveLength(1)
    act(() =>
      view.container
        .querySelector<HTMLButtonElement>('[data-testid="restore-milestone-filter"]')!
        .click()
    )
    expect(view.container.querySelector('[data-testid="collaboration-issue-table-empty"]')).toBeNull()
    expect(view.container.textContent).toContain(issue.title)
    expect(view.container.querySelectorAll('.collaboration-primary-button')).toHaveLength(1)
  })

  it('opens an issue through a native keyboard-accessible button', () => {
    const onOpen = render({ [issue.id]: [assignment] })
    const trigger = view.container.querySelector(
      'tbody tr button[data-tooltip-label]'
    ) as HTMLButtonElement
    expect(trigger.tagName).toBe('BUTTON')
    expect(trigger.getAttribute('data-tooltip-label')).toBe(issue.title)
    trigger.focus()
    expect(document.activeElement).toBe(trigger)

    act(() => {
      trigger.click()
    })

    expect(onOpen).toHaveBeenCalledWith(issue)
    expect(onOpen).toHaveBeenCalledTimes(1)
    const row = trigger.closest('tr')!
    const checkbox = row.querySelector<HTMLElement>('[role="checkbox"]')!
    act(() => checkbox.click())
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(checkbox.getAttribute('aria-checked')).toBe('true')
    trigger.blur()
    act(() => row.cells[2].click())
    expect(onOpen).toHaveBeenCalledTimes(2)
    expect(document.activeElement).toBe(trigger)
  })

  it('uses stable business-column widths instead of compressing filter headers', () => {
    render({ [issue.id]: [assignment] }, vi.fn(), [issue], 'PROJ')

    expect(view.container.querySelector('col.collaboration-issue-table-col-status')).not.toBeNull()
    expect(view.container.querySelector('col.collaboration-issue-table-col-assignee')).not.toBeNull()
    expect(view.container.querySelector('col.collaboration-issue-table-col-tags')).not.toBeNull()
    expect(view.container.querySelector('col.collaboration-issue-table-col-start')).not.toBeNull()
    expect(view.container.querySelector('col.collaboration-issue-table-col-due')).not.toBeNull()
    expect(
      view.container.querySelector('[data-testid="collaboration-issue-table-sort-status"] span')
        ?.textContent
    ).toBe('Status')
    expect(
      view.container.querySelector('[data-testid="collaboration-issue-table-status-filter"]')
    ).not.toBeNull()
    expect(view.container.textContent).toContain('Start')
    expect(view.container.textContent).toContain('End')
    expect(view.container.querySelector('.collaboration-issue-key')).toBeNull()
    expect(view.container.textContent).not.toContain('PROJ-1')
  })

  it('shows real assignment target names and preserves an authoritative empty list', () => {
    render({ [issue.id]: [assignment] })
    expect(view.container.textContent).toContain('真实智能体')
    expect(view.container.textContent).not.toContain('旧负责人')

    render({ [issue.id]: [] })
    expect(view.container.textContent).toContain('—')
    expect(view.container.textContent).not.toContain('Issue 内分配')
    expect(view.container.textContent).not.toContain('旧负责人')
    expect(visibleIssueAssignments(issue, [])).toEqual([])
    expect(visibleIssueAssignments(issue, undefined)).toEqual([])
  })

  it('filters the Issue table by status, assignee, and tag', async () => {
    render(
      {
        [issue.id]: [assignment],
        [secondIssue.id]: [secondAssignment],
      },
      vi.fn(),
      [issue, secondIssue]
    )

    const rows = () => view.container.querySelectorAll('[data-testid^="collaboration-issue-table-row-"]')
    const change = async (testId: string, value: string) => {
      const select = view.container.querySelector(`[data-testid="${testId}"]`) as HTMLElement
      await sdkSelectValue(select, value)
    }

    await change('collaboration-issue-table-status-filter', 'in_progress')
    expect(rows()).toHaveLength(1)
    expect(view.container.textContent).toContain(secondIssue.title)

    await change('collaboration-issue-table-status-filter', '')
    await change('collaboration-issue-table-assignee-filter', 'agent:agent-1')
    expect(rows()).toHaveLength(1)
    expect(view.container.textContent).toContain(issue.title)

    await change('collaboration-issue-table-assignee-filter', '')
    await change('collaboration-issue-table-tag-filter', 'backend')
    expect(rows()).toHaveLength(1)
    expect(view.container.textContent).toContain(secondIssue.title)
  })

  it('sorts filtered issues by sortable table columns', () => {
    const datedIssue = {
      ...issue,
      start_at: '2026-10-12T00:00:00Z',
      due_at: '2026-10-14T00:00:00Z',
    } satisfies CollaborationIssue
    const undatedSecondIssue = {
      ...secondIssue,
      start_at: null,
      due_at: null,
    } satisfies CollaborationIssue
    render(
      {
        [datedIssue.id]: [assignment],
        [undatedSecondIssue.id]: [secondAssignment],
      },
      vi.fn(),
      [undatedSecondIssue, datedIssue]
    )

    const visibleTitles = () =>
      [...view.container.querySelectorAll('.collaboration-issue-title')].map(node => node.textContent)
    const titleHeader = view.container
      .querySelector('[data-testid="collaboration-issue-table-sort-title"]')
      ?.closest('th')
    const titleSort = view.container.querySelector(
      '[data-testid="collaboration-issue-table-sort-title"]'
    ) as HTMLButtonElement

    act(() => titleSort.click())
    expect(visibleTitles()).toEqual([datedIssue.title, undatedSecondIssue.title])
    expect(titleHeader?.getAttribute('aria-sort')).toBe('ascending')

    act(() => titleSort.click())
    expect(visibleTitles()).toEqual([undatedSecondIssue.title, datedIssue.title])
    expect(titleHeader?.getAttribute('aria-sort')).toBe('descending')

    const startSort = view.container.querySelector(
      '[data-testid="collaboration-issue-table-sort-start_at"]'
    ) as HTMLButtonElement
    act(() => startSort.click())
    expect(visibleTitles()).toEqual([datedIssue.title, undatedSecondIssue.title])
  })

  it('clears unavailable filters when the project issue set changes', async () => {
    render(
      {
        [issue.id]: [assignment],
        [secondIssue.id]: [secondAssignment],
      },
      vi.fn(),
      [issue, secondIssue],
      'PROJ'
    )
    const status = view.container.querySelector(
      '[data-testid="collaboration-issue-table-status-filter"]'
    ) as HTMLElement
    await sdkSelectValue(status, 'in_progress')

    render({ [issue.id]: [assignment] }, vi.fn(), [issue], 'PROJ')

    expect(await sdkSelectValue(status)).toBe('')
    expect(
      view.container.querySelectorAll('[data-testid^="collaboration-issue-table-row-"]')
    ).toHaveLength(1)
  })

  it('exposes the execution failure reason next to the execution state', () => {
    const failedIssue = {
      ...issue,
      execution_state: 'failed',
      execution_error:
        'worktree_persistent_storage_unverified: Persistent Worktree storage is not verified',
    } satisfies CollaborationIssue
    act(() => {
      view.root.render(
        <ProjectIssueTable
          issues={[
            failedIssue,
            {
              ...failedIssue,
              id: 'missing-credentials',
              execution_error: '401 Unauthorized: Missing authentication credentials',
            },
          ]}
          translate={createCollaborationTranslator('en')}
          assignmentsByIssueId={{ [failedIssue.id]: [assignment] }}
          emptyLabel="Empty"
          issueLabel="Issue"
          statusLabel="Status"
          assignmentsLabel="Assignments"
          executionLabel="Execution"
          updatedLabel="Updated"
          onOpen={vi.fn()}
        />
      )
    })

    const cell = view.container.querySelector(
      `[data-testid="collaboration-issue-table-execution-${failedIssue.id}"]`
    ) as HTMLTableCellElement
    expect(cell.textContent).toBe('failed')
    expect(cell.getAttribute('data-tooltip-label')).toBe(failedIssue.execution_error)
    const authCell = view.container.querySelector(
      '[data-testid="collaboration-issue-table-execution-missing-credentials"]'
    )
    expect(authCell?.getAttribute('data-tooltip-label')).toContain('on the execution device')
  })

  it('selects visible issues and applies a batch status update', async () => {
    const onBulkStatusChange = vi.fn().mockResolvedValue([])
    act(() => {
      view.root.render(
        <ProjectIssueTable
          issues={[issue, secondIssue]}
          assignmentsByIssueId={{
            [issue.id]: [assignment],
            [secondIssue.id]: [secondAssignment],
          }}
          emptyLabel="Empty"
          issueLabel="Issue"
          statusLabel="Status"
          assignmentsLabel="Assignments"
          updatedLabel="Updated"
          availableStatuses={['inbox', 'in_progress']}
          onBulkStatusChange={onBulkStatusChange}
          onOpen={vi.fn()}
        />
      )
    })

    const selectAll = view.container.querySelector(
      '[data-testid="collaboration-issue-table-select-all"]'
    ) as HTMLInputElement
    act(() => {
      selectAll.click()
    })
    expect(
      view.container.querySelector('[data-testid="collaboration-issue-table-batch"]')
    ).not.toBeNull()

    const batchStatus = view.container.querySelector(
      '[data-testid="collaboration-issue-table-batch-status"]'
    ) as HTMLElement
    await sdkSelectValue(batchStatus, 'in_progress')
    const apply = view.container.querySelector(
      '[data-testid="collaboration-issue-table-batch-apply"]'
    ) as HTMLButtonElement
    await act(async () => {
      apply.click()
    })

    expect(onBulkStatusChange).toHaveBeenCalledWith([issue, secondIssue], 'in_progress')
    expect(view.container.querySelector('[data-testid="collaboration-issue-table-batch"]')).toBeNull()
  })

  it.each(['all', 'partial', 'unexpected'] as const)(
    'shows %s failures and keeps only failed issues selected for recovery',
    async mode => {
      const failures = (mode === 'all' ? [issue, secondIssue] : [secondIssue]).map(item => ({
        issueId: item.id,
        message: 'Permission denied',
      }))
      const onBulkStatusChange = vi.fn().mockResolvedValue(failures)
      if (mode === 'unexpected')
        onBulkStatusChange.mockRejectedValueOnce(new Error('Network unavailable'))
      act(() =>
        view.root.render(
          <ProjectIssueTable
            issues={[issue, secondIssue]}
            assignmentsByIssueId={{}}
            emptyLabel="Empty"
            issueLabel="Issue"
            statusLabel="Status"
            assignmentsLabel="Assignments"
            updatedLabel="Updated"
            availableStatuses={['inbox', 'in_progress']}
            onOpen={vi.fn()}
            onBulkStatusChange={onBulkStatusChange}
          />
        )
      )
      act(() =>
        (
          view.container.querySelector(
            '[data-testid="collaboration-issue-table-select-all"]'
          ) as HTMLInputElement
        ).click()
      )
      await sdkSelectValue(
        view.container.querySelector(
          '[data-testid="collaboration-issue-table-batch-status"]'
        ) as HTMLElement,
        'in_progress'
      )
      const apply = () =>
        (
          view.container.querySelector(
            '[data-testid="collaboration-issue-table-batch-apply"]'
          ) as HTMLButtonElement
        ).click()
      await act(async () => apply())
      const error = view.container.querySelector(
        '[data-testid="collaboration-issue-table-batch-error"]'
      )!
      expect(error.getAttribute('role')).toBe('alert')
      expect(error.textContent).toContain(secondIssue.title)
      expect(error.textContent).toContain(
        mode === 'unexpected' ? 'Status update failed' : 'Permission denied'
      )
      const selected = [
        ...view.container.querySelectorAll<HTMLInputElement>('tbody [role="checkbox"]'),
      ].filter(input => input.getAttribute('aria-checked') === 'true')
      expect(selected).toHaveLength(mode === 'partial' ? 1 : 2)
      onBulkStatusChange.mockResolvedValue([])
      await act(async () => apply())
      expect(onBulkStatusChange.mock.calls[1][0]).toEqual(
        mode === 'partial' ? [secondIssue] : [issue, secondIssue]
      )
      expect(view.container.querySelector('[role="alert"]')).toBeNull()
      expect(view.container.querySelector('[data-testid="collaboration-issue-table-batch"]')).toBeNull()
    }
  )

  it('limits batch actions to selected issues that remain visible', async () => {
    const onBulkStatusChange = vi.fn().mockResolvedValue([])
    act(() => {
      view.root.render(
        <ProjectIssueTable
          issues={[issue, secondIssue]}
          assignmentsByIssueId={{
            [issue.id]: [assignment],
            [secondIssue.id]: [secondAssignment],
          }}
          emptyLabel="Empty"
          issueLabel="Issue"
          statusLabel="Status"
          assignmentsLabel="Assignments"
          updatedLabel="Updated"
          availableStatuses={['inbox', 'in_progress']}
          onBulkStatusChange={onBulkStatusChange}
          onOpen={vi.fn()}
        />
      )
    })

    act(() => {
      ;(
        view.container.querySelector(
          '[data-testid="collaboration-issue-table-select-all"]'
        ) as HTMLInputElement
      ).click()
    })
    await sdkSelectValue(
      view.container.querySelector(
        '[data-testid="collaboration-issue-table-status-filter"]'
      ) as HTMLElement,
      'in_progress'
    )
    await sdkSelectValue(
      view.container.querySelector(
        '[data-testid="collaboration-issue-table-batch-status"]'
      ) as HTMLElement,
      'in_progress'
    )
    await act(async () => {
      ;(
        view.container.querySelector(
          '[data-testid="collaboration-issue-table-batch-apply"]'
        ) as HTMLButtonElement
      ).click()
    })

    expect(onBulkStatusChange).toHaveBeenCalledWith([secondIssue], 'in_progress')
  })

  it('uses an archive icon and archives all eligible selected issues', () => {
    const readOnlyIssue = {
      ...issue,
      id: 'read-only',
      can_edit: false,
    } satisfies CollaborationIssue
    const onDelete = vi.fn()
    const onBulkDelete = vi.fn()
    act(() => {
      view.root.render(
        <ProjectIssueTable
          issues={[issue, secondIssue, readOnlyIssue]}
          assignmentsByIssueId={{
            [issue.id]: [assignment],
            [secondIssue.id]: [secondAssignment],
          }}
          emptyLabel="Empty"
          issueLabel="Issue"
          statusLabel="Status"
          assignmentsLabel="Assignments"
          updatedLabel="Updated"
          actionsLabel="Actions"
          deleteLabel="Archive issue"
          batchDeleteLabel="Archive selected"
          onDelete={onDelete}
          onBulkDelete={onBulkDelete}
          onOpen={vi.fn()}
        />
      )
    })

    const archive = view.container.querySelector(
      `[data-testid="collaboration-issue-table-delete-${issue.id}"]`
    ) as HTMLButtonElement
    expect(archive.textContent).toBe('')
    expect(archive.querySelector('svg')).not.toBeNull()
    expect(archive.getAttribute('data-tooltip-label')).toBe('Archive issue')
    act(() => archive.click())
    expect(onDelete).toHaveBeenCalledWith(issue)
    expect(
      view.container.querySelector(
        `[data-testid="collaboration-issue-table-delete-${readOnlyIssue.id}"]`
      )
    ).toBeNull()

    const selectAll = view.container.querySelector(
      '[data-testid="collaboration-issue-table-select-all"]'
    ) as HTMLInputElement
    act(() => selectAll.click())
    const bulkArchive = view.container.querySelector(
      '[data-testid="collaboration-issue-table-batch-delete"]'
    ) as HTMLButtonElement
    expect(bulkArchive.disabled).toBe(false)
    act(() => bulkArchive.click())
    expect(onBulkDelete).toHaveBeenCalledWith([issue, secondIssue])
  })
})
