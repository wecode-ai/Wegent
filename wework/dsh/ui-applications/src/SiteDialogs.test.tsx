import '@/i18n'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { ApiError } from '@/api/http'
import type { Site, SitesApi, SiteAccessPolicy } from '@/api/sites'
import { SiteAccessDialog } from './SiteAccessDialog'

const site = { siteid: 'site-a', name: 'Site A' } as Site
const policy: SiteAccessPolicy = {
  id: 'policy',
  project_id: 'project',
  target: 'inner',
  audience: 'owner',
  subjects: [],
  revision_number: 1,
  created_by: 'owner',
  created_at: '',
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => {
    resolve = accept
  })
  return { promise, resolve }
}
function source() {
  const methods = {
    getSiteAccess: vi.fn().mockResolvedValue(policy),
    updateSiteAccess: vi.fn().mockResolvedValue(policy),
    searchUsers: vi.fn().mockResolvedValue([
      { id: 1, user_name: 'new-member' },
      { id: 2, user_name: 'another-member' },
    ]),
    searchAccessDepartments: vi.fn().mockResolvedValue([]),
  }
  return { ...methods, api: methods as unknown as SitesApi }
}

test('keeps the access draft editable until a revision conflict requires a reload', async () => {
  const f = source()
  const conflict = (reason: string) =>
    new ApiError('internal detail', 409, 'CONFLICT', { details: { reason } })
  f.updateSiteAccess
    .mockRejectedValueOnce(conflict('access_managed_by_operations'))
    .mockRejectedValueOnce(new ApiError('internal detail', 503))
    .mockRejectedValueOnce(conflict('access_revision_conflict'))
  render(<SiteAccessDialog api={f.api} site={site} onClose={vi.fn()} />)
  const login = await screen.findByTestId('site-access-audience-login')
  const save = screen.getByTestId('site-access-save')
  fireEvent.click(login)
  for (const message of [/运维|operations/i, /访问权限保存失败|failed to save access/i]) {
    fireEvent.click(save)
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.queryByTestId('site-access-retry')).toBeNull()
    expect(login).toBeChecked()
    expect(save).toBeEnabled()
  }
  fireEvent.click(save)
  const reload = await screen.findByTestId('site-access-retry')
  expect(save).toBeDisabled()
  fireEvent.click(reload)
  await waitFor(() => expect(save).toBeEnabled())
  expect(screen.getByTestId('site-access-audience-owner')).toBeChecked()
})

test('keeps site members selectable during a slow or failed department lookup and retries only departments', async () => {
  const f = source()
  const pending = deferred<void>()
  f.getSiteAccess.mockResolvedValue({ ...policy, department_sharing: true })
  f.searchAccessDepartments
    .mockImplementationOnce(async () => {
      await pending.promise
      throw new Error('Offline')
    })
    .mockResolvedValueOnce([{ id: 7, name: 'new-member/team' }])
  render(<SiteAccessDialog api={f.api} site={site} onClose={vi.fn()} />)
  fireEvent.click(await screen.findByTestId('site-access-audience-custom'))
  fireEvent.change(screen.getByTestId('site-access-search'), {
    target: { value: 'new-member' },
  })
  expect(await screen.findByTestId('site-access-member-select-new-member')).toBeVisible()
  await act(async () => pending.resolve())
  const retry = await screen.findByTestId('site-access-search-retry')
  expect(screen.getByTestId('site-access-member-select-new-member')).toBeVisible()
  fireEvent.click(retry)
  expect(await screen.findByTestId('site-access-search-department-7')).toBeVisible()
  expect(f.searchUsers).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByTestId('site-access-member-select-new-member'))
  expect(screen.getByTestId('site-access-member-remove-new-member')).toBeVisible()
})

test('keeps a selected department and member across scope switches and saves the current revision', async () => {
  const f = source()
  f.getSiteAccess.mockResolvedValue({ ...policy, department_sharing: true })
  f.searchAccessDepartments.mockResolvedValue([
    { id: 7, name: 'engineering/team', display_name: 'Team' },
    { id: 8, name: 'design/team', display_name: 'Team' },
  ])

  render(<SiteAccessDialog api={f.api} site={site} onClose={vi.fn()} />)
  fireEvent.click(await screen.findByTestId('site-access-audience-custom'))
  expect(screen.getByTestId('site-access-empty')).toBeVisible()
  expect(screen.getByTestId('site-access-save')).toBeDisabled()

  fireEvent.change(screen.getByTestId('site-access-search'), { target: { value: 'team' } })
  expect(await screen.findByTestId('site-access-search-department-8')).toHaveTextContent(
    'design/team'
  )
  const engineering = screen.getByTestId('site-access-search-department-7')
  expect(engineering).toHaveTextContent('engineering/team')
  fireEvent.click(engineering)
  expect(screen.getByTestId('site-access-search')).toHaveValue('')
  fireEvent.change(screen.getByTestId('site-access-search'), {
    target: { value: 'new-member' },
  })
  fireEvent.click(await screen.findByTestId('site-access-member-select-new-member'))
  fireEvent.click(screen.getByTestId('site-access-audience-owner'))
  expect(screen.queryByTestId('site-access-search')).not.toBeInTheDocument()
  fireEvent.click(screen.getByTestId('site-access-audience-custom'))
  expect(screen.getByTestId('site-access-selected-targets')).toHaveTextContent('Team · #7')
  expect(screen.getByTestId('site-access-department-remove-7')).toBeVisible()
  expect(screen.getByTestId('site-access-member-remove-new-member')).toBeVisible()

  fireEvent.click(screen.getByTestId('site-access-save'))
  expect(f.updateSiteAccess).toHaveBeenCalledExactlyOnceWith(
    site.siteid,
    {
      audience: 'custom',
      subjects: ['new-member'],
      department_targets: [{ entity_type: 'namespace', entity_id: '7', display_name: 'Team' }],
      expected_revision_number: 1,
    },
    expect.any(String)
  )
  await waitFor(() => expect(screen.getByTestId('site-access-save')).toBeEnabled())
})

test('keeps a rejected department visible until removed and sends an explicit clear', async () => {
  const f = source()
  f.getSiteAccess.mockResolvedValue({
    ...policy,
    audience: 'custom',
    subjects: ['member'],
    department_sharing: true,
    department_targets: [{ entity_type: 'namespace', entity_id: '7', display_name: 'Team' }],
  })
  f.updateSiteAccess.mockRejectedValueOnce(
    new ApiError('denied', 403, 'PERMISSION_DENIED', {
      details: { reason: 'department_selection_denied' },
    })
  )
  render(<SiteAccessDialog api={f.api} site={site} onClose={vi.fn()} />)
  const remove = await screen.findByTestId('site-access-department-remove-7')
  const save = screen.getByTestId('site-access-save')
  fireEvent.click(save)
  expect(await screen.findByText(/无法保存当前选择|selection could not be saved/i)).toBeVisible()
  expect(remove).toBeVisible()
  fireEvent.click(remove)
  fireEvent.click(save)
  expect(f.updateSiteAccess).toHaveBeenLastCalledWith(
    site.siteid,
    {
      audience: 'custom',
      subjects: ['member'],
      department_targets: [],
      expected_revision_number: 1,
    },
    expect.any(String)
  )
  await waitFor(() => expect(save).toBeEnabled())
})

test('keeps namespace and org_department targets distinct when their IDs match', async () => {
  const f = source()
  f.getSiteAccess.mockResolvedValue({ ...policy, department_sharing: true })
  f.searchAccessDepartments.mockResolvedValue([
    { id: 7, name: 'engineering/team', display_name: 'Team' },
    { entity_type: 'org_department', id: '7', name: 'org/team', display_name: 'Org Team' },
  ])

  render(<SiteAccessDialog api={f.api} site={site} onClose={vi.fn()} />)
  fireEvent.click(await screen.findByTestId('site-access-audience-custom'))
  fireEvent.change(screen.getByTestId('site-access-search'), { target: { value: 'team' } })
  const external = await screen.findByTestId('site-access-search-org_department-7')
  expect(external).toHaveTextContent('org/team')
  expect(external).toHaveTextContent('#7')
  fireEvent.click(external)
  fireEvent.change(screen.getByTestId('site-access-search'), { target: { value: 'team' } })
  fireEvent.click(await screen.findByTestId('site-access-search-department-7'))

  expect(screen.getByTestId('site-access-department-remove-7')).toBeVisible()
  expect(screen.getByTestId('site-access-org_department-remove-7')).toBeVisible()
  fireEvent.click(screen.getByTestId('site-access-save'))
  expect(f.updateSiteAccess).toHaveBeenCalledExactlyOnceWith(
    site.siteid,
    {
      audience: 'custom',
      subjects: [],
      department_targets: [
        { entity_type: 'org_department', entity_id: '7', display_name: 'Org Team' },
        { entity_type: 'namespace', entity_id: '7', display_name: 'Team' },
      ],
      expected_revision_number: 1,
    },
    expect.any(String)
  )
  await waitFor(() => expect(screen.getByTestId('site-access-save')).toBeEnabled())
})
