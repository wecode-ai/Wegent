import type { ReactNode } from 'react'
import { render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { ProjectIssueContextPanel } from './ProjectIssueContextPanel'

const cloud = vi.hoisted(() => ({
  getLoopItem: vi.fn(),
  getCloudProject: vi.fn(),
  listLoopItems: vi.fn(),
}))

vi.mock('@/features/workbench/useWorkbench', () => ({
  useWorkbench: () => ({
    state: { devices: [], projects: [], user: { id: 9 } },
    services: { projectSpaceApis: { cloud } },
  }),
}))

vi.mock('./TodoEditor', () => ({
  TodoEditor: ({ item, headerActions }: { item: { title: string }; headerActions?: ReactNode }) => (
    <>
      <h2>{item.title}</h2>
      {headerActions}
    </>
  ),
}))

const invitedIssue = {
  id: 'ISSUE-1',
  title: 'Invited issue',
  cloud_project_id: '42',
  invited_only: true,
  can_view_detail: true,
}

function issuePanel(active = true) {
  return (
    <ProjectIssueContextPanel
      projectId="42"
      issueId="ISSUE-1"
      store="backend"
      url="wework://boards/42/issues/ISSUE-1"
      active={active}
      showOpenBoard
    />
  )
}

beforeEach(() => {
  vi.resetAllMocks()
})

it('opens an invited Issue using its scoped projection', async () => {
  cloud.getLoopItem.mockResolvedValue(invitedIssue)

  render(issuePanel())

  expect(await screen.findByRole('heading', { name: 'Invited issue' })).toBeVisible()
  expect(screen.queryByTestId('work-item-open-board')).not.toBeInTheDocument()
  expect(cloud.getCloudProject).not.toHaveBeenCalled()
  expect(cloud.listLoopItems).not.toHaveBeenCalled()
})

it.each([
  { cloud_project_id: '43' },
  { id: 'ISSUE-2' },
  { can_view_detail: false },
  { invited_only: false, can_view_detail: false },
])('rejects an Issue projection with mismatched identity or access %o', async overrides => {
  cloud.getLoopItem.mockResolvedValue({ ...invitedIssue, ...overrides })

  render(issuePanel())

  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.queryByRole('heading', { name: 'Invited issue' })).not.toBeInTheDocument()
  expect(cloud.getCloudProject).not.toHaveBeenCalled()
  expect(cloud.listLoopItems).not.toHaveBeenCalled()
})

it('replaces project detail when renewed access only permits the Issue', async () => {
  cloud.getLoopItem
    .mockResolvedValueOnce({ ...invitedIssue, title: 'Member issue', invited_only: false })
    .mockResolvedValueOnce(invitedIssue)
  cloud.getCloudProject.mockResolvedValue({ id: '42', project_store: 'backend' })
  cloud.listLoopItems.mockResolvedValue({ items: [] })

  const { rerender } = render(issuePanel())
  expect(await screen.findByRole('heading', { name: 'Member issue' })).toBeVisible()
  expect(screen.getByTestId('work-item-open-board')).toBeVisible()

  rerender(issuePanel(false))
  rerender(issuePanel())

  expect(await screen.findByRole('heading', { name: 'Invited issue' })).toBeVisible()
  expect(screen.queryByRole('heading', { name: 'Member issue' })).not.toBeInTheDocument()
  expect(screen.queryByTestId('work-item-open-board')).not.toBeInTheDocument()
  expect(cloud.getCloudProject).toHaveBeenCalledTimes(1)
  expect(cloud.listLoopItems).toHaveBeenCalledTimes(1)
})
