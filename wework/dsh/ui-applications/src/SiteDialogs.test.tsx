import '@/i18n'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { ApiError } from '@/api/http'
import type { Site, SitesApi, SiteAccessPolicy, SiteCollaborator } from '@/api/sites'
import { createSiteCollaboratorsResource } from './siteCollaboratorsResource'
import { SiteAccessDialog } from './SiteAccessDialog'
import { SiteCollaboratorsDialog } from './SiteCollaboratorsDialog'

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
const member: SiteCollaborator = { subject: 'member', added_by: 'owner', created_at: '' }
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
    listCollaborators: vi.fn().mockResolvedValue({ items: [member] }),
    addCollaborator: vi.fn().mockResolvedValue({ ...member, subject: 'new-member' }),
    searchUsers: vi.fn().mockResolvedValue([
      { id: 1, user_name: 'new-member' },
      { id: 2, user_name: 'another-member' },
    ]),
    searchAccessDepartments: vi.fn().mockResolvedValue([]),
    removeCollaborator: vi.fn().mockResolvedValue(undefined),
  }
  return { ...methods, api: methods as unknown as SitesApi }
}

test('keeps failed access reads unsavable and retries only on request', async () => {
  const f = source()
  f.getSiteAccess.mockRejectedValueOnce(new Error('Offline'))
  render(<SiteAccessDialog api={f.api} site={site} onClose={vi.fn()} />)
  expect(await screen.findByRole('alert')).toHaveTextContent('Offline')
  expect(screen.getByTestId('site-access-save')).toBeDisabled()
  fireEvent.click(screen.getByTestId('site-access-retry'))
  await waitFor(() => expect(screen.getByTestId('site-access-save')).toBeEnabled())
  expect(f.getSiteAccess).toHaveBeenCalledTimes(2)
})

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

test('resets access drafts and ignores late old-owner saves', async () => {
  const old = source(),
    next = source(),
    pending = deferred<SiteAccessPolicy>()
  old.updateSiteAccess.mockReturnValue(pending.promise)
  const { rerender } = render(<SiteAccessDialog api={old.api} site={site} onClose={vi.fn()} />)
  await screen.findByTestId('site-access-audience-custom')
  fireEvent.click(screen.getByTestId('site-access-audience-custom'))
  fireEvent.change(screen.getByTestId('site-access-search'), {
    target: { value: 'new-member' },
  })
  fireEvent.click(await screen.findByTestId('site-access-member-select-new-member'))
  fireEvent.click(screen.getByTestId('site-access-save'))
  fireEvent.click(screen.getByTestId('site-access-save'))
  expect(old.updateSiteAccess).toHaveBeenCalledTimes(1)
  rerender(
    <SiteAccessDialog api={next.api} site={{ ...site, siteid: 'site-b' }} onClose={vi.fn()} />
  )
  await screen.findByTestId('site-access-audience-owner')
  expect(screen.getByTestId('site-access-audience-owner')).toBeChecked()
  await act(async () => pending.resolve({ ...policy, audience: 'custom', subjects: ['alice'] }))
  expect(screen.getByTestId('site-access-audience-owner')).toBeChecked()
  expect(next.updateSiteAccess).not.toHaveBeenCalled()
})

test('traps access focus, refuses Escape during save and restores the opener', async () => {
  const f = source(),
    pending = deferred<SiteAccessPolicy>(),
    close = vi.fn()
  const opener = document.createElement('button')
  document.body.append(opener)
  opener.focus()
  const { unmount } = render(<SiteAccessDialog api={f.api} site={site} onClose={close} />)
  await waitFor(() => expect(screen.getByTestId('site-access-close')).toHaveFocus())
  await screen.findByTestId('site-access-audience-owner')
  f.updateSiteAccess.mockReturnValueOnce(pending.promise)
  fireEvent.click(screen.getByTestId('site-access-save'))
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  expect(close).not.toHaveBeenCalled()
  await act(async () => pending.resolve(policy))
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  expect(close).toHaveBeenCalledOnce()
  unmount()
  await waitFor(() => expect(opener).toHaveFocus())
  opener.remove()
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
      department_ids: ['7'],
      expected_revision_number: 1,
    },
    expect.any(String)
  )
  await waitFor(() => expect(screen.getByTestId('site-access-save')).toBeEnabled())
})

test('does not present failed collaborator reads as an empty list and permits retry', async () => {
  const f = source()
  f.listCollaborators.mockRejectedValueOnce(new Error('Members offline'))
  render(<SiteCollaboratorsDialog api={f.api} site={site} onClose={vi.fn()} />)
  expect(await screen.findByRole('alert')).toHaveTextContent('Members offline')
  expect(screen.queryByTestId('site-collaborator-remove-member')).not.toBeInTheDocument()
  fireEvent.click(screen.getByTestId('site-collaborators-retry'))
  await screen.findByTestId('site-collaborator-remove-member')
  expect(f.listCollaborators).toHaveBeenCalledTimes(2)
})

test('preserves an accepted addition when an older initial list arrives', async () => {
  const f = source(),
    pending = deferred<{ items: SiteCollaborator[] }>()
  f.listCollaborators.mockReturnValueOnce(pending.promise)
  render(<SiteCollaboratorsDialog api={f.api} site={site} onClose={vi.fn()} />)
  fireEvent.change(screen.getByTestId('site-collaborator-subject-input'), {
    target: { value: 'new-member' },
  })
  fireEvent.click(await screen.findByTestId('site-collaborator-option-new-member'))
  fireEvent.click(screen.getByTestId('site-collaborator-add'))
  await waitFor(() => expect(screen.getByTestId('site-collaborator-subject-input')).toHaveValue(''))
  await act(async () => pending.resolve({ items: [member] }))
  expect(screen.getByTestId('site-collaborator-remove-member')).toBeInTheDocument()
  expect(screen.getByTestId('site-collaborator-remove-new-member')).toBeInTheDocument()
  expect(f.listCollaborators).toHaveBeenCalledOnce()
})

test('adds only an account selected from search results', async () => {
  const f = source()
  render(<SiteCollaboratorsDialog api={f.api} site={site} onClose={vi.fn()} />)
  const input = screen.getByTestId('site-collaborator-subject-input')
  const add = screen.getByTestId('site-collaborator-add')

  fireEvent.change(input, { target: { value: 'new-member' } })
  const option = await screen.findByTestId('site-collaborator-option-new-member')
  expect(add).toBeDisabled()
  expect(screen.getByTestId('site-collaborator-search-hint')).toBeInTheDocument()

  fireEvent.click(option)
  expect(input).toHaveValue('new-member')
  expect(add).toBeEnabled()
  fireEvent.click(add)
  await waitFor(() => expect(input).toHaveValue(''))
  expect(f.addCollaborator).toHaveBeenCalledWith('site-a', 'new-member', expect.any(String))
})

test('rejects an arbitrary username without a search selection', async () => {
  const f = source()
  f.searchUsers.mockResolvedValue([])
  render(<SiteCollaboratorsDialog api={f.api} site={site} onClose={vi.fn()} />)
  const input = screen.getByTestId('site-collaborator-subject-input')

  fireEvent.change(input, { target: { value: 'not-a-real-user' } })
  expect(await screen.findByTestId('site-collaborator-search-empty')).toBeInTheDocument()
  expect(screen.getByTestId('site-collaborator-add')).toBeDisabled()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(f.addCollaborator).not.toHaveBeenCalled()
})

test('filters existing collaborators with the same search query', async () => {
  const f = source()
  f.listCollaborators.mockResolvedValue({
    items: [member, { ...member, subject: 'other-member' }],
  })
  render(<SiteCollaboratorsDialog api={f.api} site={site} onClose={vi.fn()} />)
  await screen.findByTestId('site-collaborator-remove-other-member')

  fireEvent.change(screen.getByTestId('site-collaborator-subject-input'), {
    target: { value: 'other' },
  })

  expect(screen.getByTestId('site-collaborator-remove-other-member')).toBeInTheDocument()
  expect(screen.queryByTestId('site-collaborator-remove-member')).not.toBeInTheDocument()
})

test('supports keyboard selection and submission', async () => {
  const f = source()
  render(<SiteCollaboratorsDialog api={f.api} site={site} onClose={vi.fn()} />)
  const input = screen.getByTestId('site-collaborator-subject-input')

  fireEvent.change(input, { target: { value: 'new' } })
  await screen.findByTestId('site-collaborator-option-new-member')
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(input).toHaveValue('another-member')
  fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() =>
    expect(f.addCollaborator).toHaveBeenCalledWith('site-a', 'another-member', expect.any(String))
  )
})

test('reports a failed member search and retries it', async () => {
  const f = source()
  f.searchUsers.mockRejectedValueOnce(new Error('Search offline'))
  render(<SiteCollaboratorsDialog api={f.api} site={site} onClose={vi.fn()} />)
  fireEvent.change(screen.getByTestId('site-collaborator-subject-input'), {
    target: { value: 'new' },
  })
  expect(await screen.findByTestId('site-collaborator-search-error')).toBeInTheDocument()
  fireEvent.click(screen.getByTestId('site-collaborator-search-retry'))
  await screen.findByTestId('site-collaborator-option-new-member')
})

test('rejects old-owner member data and resets the unsent subject on site change', async () => {
  const f = source(),
    pending = deferred<{ items: SiteCollaborator[] }>()
  f.listCollaborators.mockReturnValueOnce(pending.promise).mockResolvedValue({ items: [] })
  const { rerender } = render(<SiteCollaboratorsDialog api={f.api} site={site} onClose={vi.fn()} />)
  fireEvent.change(screen.getByTestId('site-collaborator-subject-input'), {
    target: { value: 'old draft' },
  })
  rerender(
    <SiteCollaboratorsDialog api={f.api} site={{ ...site, siteid: 'site-b' }} onClose={vi.fn()} />
  )
  expect(screen.getByTestId('site-collaborator-subject-input')).toHaveValue('')
  await act(async () => pending.resolve({ items: [member] }))
  expect(screen.queryByTestId('site-collaborator-remove-member')).not.toBeInTheDocument()
  expect(f.listCollaborators).toHaveBeenLastCalledWith('site-b')
})

test('restores the original opener after changing the modal owner', async () => {
  const old = source(),
    next = source()
  const opener = document.createElement('button')
  document.body.append(opener)
  opener.focus()
  const { rerender, unmount } = render(
    <SiteAccessDialog api={old.api} site={site} onClose={vi.fn()} />
  )
  await screen.findByTestId('site-access-audience-owner')
  rerender(<SiteAccessDialog api={next.api} site={site} onClose={vi.fn()} />)
  await screen.findByTestId('site-access-audience-owner')
  unmount()
  await waitFor(() => expect(opener).toHaveFocus())
  opener.remove()
})

test('accepts a fresh authoritative list after a collaborator was removed elsewhere', async () => {
  const f = source()
  const resource = createSiteCollaboratorsResource(f.api, site.siteid)
  const stop = resource.subscribe(() => {})
  try {
    await waitFor(() => expect(resource.getSnapshot().loading).toBe(false))
    resource.accept('new-member', { ...member, subject: 'new-member' })
    expect(resource.getSnapshot().items.some(item => item.subject === 'new-member')).toBe(true)
    await resource.reload()
    expect(resource.getSnapshot().items).toEqual([member])
  } finally {
    stop()
  }
})
