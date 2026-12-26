// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { IssueHierarchySummary } from './IssueHierarchySummary'
import { IssueStatusProjects } from './ChildIssueStatus'
import { issueHierarchy } from './issueHierarchy'
import { IssueLinkedTasks } from './IssueExecutionLists'
import { createCollaborationTranslator } from '../i18n'
import type { CollaborationIssue, CollaborationProject } from '../types'

const issue = (id: string, parent_id: string | null, status = 'in_progress') =>
  ({
    id,
    parent_id,
    status,
    title: id,
    cloud_project_id: 'project',
  }) as CollaborationIssue

it('filters the full child list without changing progress or retaining a hidden filter', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const container = document.createElement('div')
  const root = createRoot(container)
  const onOpen = vi.fn()
  const render = (done: number, open = true) => {
    const children = Array.from({ length: 5 }, (_, index) =>
      issue(String(index + 1), 'parent', index < done ? 'completed' : 'in_review')
    )
    act(() =>
      root.render(
        <IssueLinkedTasks
          tasks={[]}
          compact={{ open, toggle: vi.fn() }}
          childItems={children}
          childProgress={{ approval: 0, active: children.length - done, idle: 0, done }}
          statusDotClasses={{}}
          onOpenChildTask={onOpen}
          translate={createCollaborationTranslator('zh-CN')}
        />
      )
    )
  }
  const button = (id: string) =>
    container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
  const filter = () => button('issue-children-filter-incomplete')
  const showAll = () => button('cloud-todo-toggle-children-show-all')
  const row = (id: number) => button(`cloud-todo-open-child-task-${id}`)
  try {
    render(3)
    expect(filter()?.textContent).toBe('只看未完成（2）')
    expect(row(4)).toBeNull()
    act(() => filter()!.click())
    expect(button('cloud-todo-toggle-children')?.textContent).toContain('3/5')
    expect(row(1)).toBeNull()
    expect(showAll()).toBeNull()
    act(() => row(5)!.click())
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: '5' }))
    act(() => filter()!.click())
    expect(row(1)).not.toBeNull()
    expect(showAll()?.textContent).toContain('5')

    act(() => filter()!.click())
    render(2)
    expect(showAll()?.textContent).toContain('3')
    render(2, false)
    expect(filter()).toBeNull()
    render(2)
    expect(row(1)).not.toBeNull()
    act(() => filter()!.click())
    render(5)
    expect(filter()).toBeNull()
    expect(row(1)).not.toBeNull()
    render(3)
    expect(row(1)).not.toBeNull()
    render(0)
    expect(filter()).toBeNull()
  } finally {
    act(() => root.unmount())
  }
})

describe('IssueHierarchySummary', () => {
  it('navigates both directions and excludes restricted or unrelated board rows', () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const container = document.createElement('div'),
      root = createRoot(container)
    const parent = issue('parent', null),
      item = issue('item', 'parent')
    const child = issue('child', 'item', 'completed')
    const hidden = { ...issue('restricted', 'item'), can_view_detail: false }
    const foreign = { ...issue('foreign', 'item'), cloud_project_id: 'other' }
    const visible = {
      ...foreign,
      id: 'linked',
      status: 'status-7',
      title: 'Linked child',
      can_view_detail: true,
      project_name: 'Beta',
    }
    const project = (id: string, name: string) =>
      ({ id, board_config: { statuses: [{ id: visible.status, name }] } }) as CollaborationProject
    item.related_issues = [
      visible,
      { ...hidden, cloud_project_id: 'other' },
      issue('moved', 'item'),
    ]
    const onOpen = vi.fn(),
      onAddChild = vi.fn()
    const t = createCollaborationTranslator('zh-CN')
    try {
      act(() =>
        root.render(
          <IssueStatusProjects projects={[project('other', '等待验收')]}>
            <IssueHierarchySummary
              {...issueHierarchy(item, [
                parent,
                item,
                child,
                hidden,
                foreign,
                issue('moved', null),
              ])}
              project={project('project', '等待开发')}
              onOpen={onOpen}
              onAddChild={onAddChild}
              translate={t}
            />
          </IssueStatusProjects>
        )
      )
      expect(container.textContent).toContain('1/2 已完成')
      expect(container.textContent).toContain('Beta · Linked child')
      expect(container.textContent).toContain('等待验收')
      expect(container.textContent).not.toContain('等待开发')
      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-testid="issue-hierarchy-child-linked"]')!
          .click()
      )
      expect(onOpen).toHaveBeenLastCalledWith(visible)
      expect(container.textContent).not.toContain('restricted')
      expect(container.textContent).not.toContain('foreign')
      expect(container.textContent).not.toContain('moved')
      act(() =>
        container.querySelector<HTMLButtonElement>('[data-testid="issue-parent-link"]')!.click()
      )
      expect(onOpen).toHaveBeenLastCalledWith(parent)
      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-testid="issue-hierarchy-child-child"]')!
          .click()
      )
      expect(onOpen).toHaveBeenLastCalledWith(child)
      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-testid="issue-hierarchy-add-child"]')!
          .click()
      )
      expect(onAddChild).toHaveBeenCalledOnce()
      act(() =>
        container.querySelector<HTMLButtonElement>('[data-testid="issue-children-toggle"]')!.click()
      )
      expect(container.querySelector('[data-testid="issue-hierarchy-child-child"]')).toBeNull()
    } finally {
      act(() => root.unmount())
    }
  })
  it('does not offer a hidden parent or a creation action in a read-only detail', () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const container = document.createElement('div'),
      root = createRoot(container)
    try {
      act(() =>
        root.render(
          <IssueHierarchySummary
            {...issueHierarchy(issue('item', 'hidden'), [
              { ...issue('hidden', null), can_view_detail: false },
            ])}
            onOpen={vi.fn()}
            translate={createCollaborationTranslator('en')}
          />
        )
      )
      expect(container.innerHTML).toBe('')
    } finally {
      act(() => root.unmount())
    }
  })
})

it('keeps the creation entry without a meaningless zero-of-zero completion label', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const container = document.createElement('div')
  const root = createRoot(container)
  const onAddChild = vi.fn()
  try {
    act(() =>
      root.render(
        <IssueHierarchySummary
          {...issueHierarchy(issue('parent', null), [])}
          onOpen={vi.fn()}
          onAddChild={onAddChild}
          translate={createCollaborationTranslator('zh-CN')}
        />
      )
    )
    expect(container.querySelector('[data-testid="issue-children-progress"]')).toBeNull()
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="issue-hierarchy-add-child"]')!
        .click()
    )
    expect(onAddChild).toHaveBeenCalledOnce()
  } finally {
    act(() => root.unmount())
  }
})
