import {
  RuntimeTaskLifecycleProvider,
  RuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'
import { setPersonalHomeScrollTop } from '@wegent/collaboration/platform'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type {
  CollaborationProject,
  SharedWorkspaceApi,
  WorkspaceMyWorkItem,
} from '@wegent/collaboration'
import { afterEach, expect, it, vi } from 'vitest'
import { WeworkPersonalHome } from './WeworkPersonalHome'

afterEach(() => vi.unstubAllGlobals())

it('waits for user scrolling after narrow detail focus before requesting another issue page', async () => {
  vi.stubGlobal('innerWidth', 960)
  const now = '2026-12-01T00:00:00Z'
  const project: CollaborationProject = {
    id: 'project',
    public_id: 'project',
    project_key: 'TEST',
    name: 'Project',
    description: '',
    project_store: 'backend',
    task_provider: 'local',
    provider_config: {},
    created_by_user_id: 1,
    current_user_id: 1,
    status: 'active',
    tags: [],
    version: 1,
    created_at: now,
    updated_at: now,
  }
  const issue: WorkspaceMyWorkItem = {
    id: 'first',
    cloud_project_id: project.id,
    sequence_number: 1,
    parent_id: null,
    title: 'First issue',
    description: '',
    status: 'pending',
    priority: 'medium',
    due_at: null,
    created_by_user_id: 1,
    assignee_user_id: 1,
    tags: [],
    sort_order: 0,
    version: 1,
    created_at: now,
    updated_at: now,
    completed_at: null,
    project_key: project.project_key,
    project_name: project.name,
    has_active_task: false,
  }
  const page = vi.fn(async (input?: { cursor?: string }) =>
    input?.cursor
      ? { items: [{ ...issue, id: 'second', sequence_number: 2 }], nextCursor: null }
      : { items: [issue], nextCursor: 'next' }
  )
  const source = { myWork: { page } } as unknown as SharedWorkspaceApi
  render(
    <RuntimeTaskLifecycleProvider store={new RuntimeTaskLifecycleStore()}>
      <WeworkPersonalHome
        userId={1}
        projects={[project]}
        sources={[source]}
        createIssue={null}
        renderIssueDetail={() => <div data-testid="issue-detail" />}
        conversation={(_, work) => (
          <button onClick={() => work.onOpenIssue(issue)}>Open issue</button>
        )}
      />
    </RuntimeTaskLifecycleProvider>
  )
  await waitFor(() => expect(screen.getByTestId('personal-home-load-more')).toBeEnabled())
  const viewport = screen.getByTestId('personal-home')
  const list = screen.getByTestId('personal-home-items-region')
  const detail = screen.getByTestId('personal-home-stand-in')
  Object.defineProperties(viewport, {
    clientHeight: { value: 400 },
    scrollHeight: { value: 1600 },
  })
  vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 960, 400))
  vi.spyOn(list, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(0, -viewport.scrollTop, 960, 1000)
  )
  vi.spyOn(detail, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(0, 1000 - viewport.scrollTop, 960, 600)
  )
  fireEvent.click(screen.getByText('Open issue'))
  expect(screen.getByTestId('issue-detail')).toBeVisible()
  expect(viewport.scrollTop).toBe(1000)

  // A layout change can expose part of the list after the programmatic focus jump.
  fireEvent.scroll(viewport)
  setPersonalHomeScrollTop(viewport, 950)
  setPersonalHomeScrollTop(viewport, 940)
  fireEvent.scroll(viewport)
  fireEvent.scroll(viewport)
  expect(page).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('personal-home-load-more')).toBeEnabled()

  // Native scrollbar input needs no wheel or key event to resume pagination.
  viewport.scrollTop = 600
  fireEvent.scroll(viewport)
  await waitFor(() =>
    expect(page).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'next' }))
  )
  expect(screen.getByTestId('issue-detail')).toBeVisible()
})
