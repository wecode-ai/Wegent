import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { GroupManager } from '@/features/settings/components/groups/GroupManager'
import { getGroup, listGroups } from '@/apis/groups'
import { ApiError } from '@/apis/client'
import type { Group } from '@/types/group'

let params = new URLSearchParams('tab=group-manager&group=target%2Fhr&keep=1')
let user = { id: 1 }
let scope = 'account-1'
const replace = jest.fn()
jest.mock('next/navigation', () => ({
  useSearchParams: () => params,
  usePathname: () => '/settings',
  useRouter: () => ({ replace, push: jest.fn() }),
}))
jest.mock('@/features/common/UserContext', () => ({ useUser: () => ({ user }) }))
jest.mock('@/hooks/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/apis/client', () => ({
  __esModule: true,
  default: { getCacheScope: () => scope },
  ApiError: class extends Error {
    constructor(
      message: string,
      public status: number
    ) {
      super(message)
    }
  },
}))
jest.mock('@/apis/groups', () => ({ getGroup: jest.fn(), listGroups: jest.fn() }))
jest.mock('@/features/settings/components/groups/CreateGroupDialog', () => ({
  CreateGroupDialog: () => null,
}))
jest.mock('@/features/settings/components/groups/EditGroupDialog', () => ({
  EditGroupDialog: () => null,
}))
jest.mock('@/features/settings/components/groups/DeleteGroupConfirmDialog', () => ({
  DeleteGroupConfirmDialog: () => null,
}))
jest.mock('@/features/settings/components/groups/GroupMembersDialog', () => ({
  GroupMembersDialog: ({
    isOpen,
    group,
    onClose,
  }: {
    isOpen: boolean
    group: Group | null
    onClose: () => void
  }) =>
    isOpen && group ? (
      <div role="dialog">
        {group.name} {group.my_role}
        <button onClick={onClose}>Close members</button>
      </div>
    ) : null,
}))
const group = (name: string) => ({ name, display_name: 'Same name', my_role: 'Reporter' }) as Group
function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}
afterEach(() => localStorage.removeItem('auth_token'))

beforeEach(() => {
  params = new URLSearchParams('tab=group-manager&group=target%2Fhr&keep=1')
  user = { id: 1 }
  scope = 'account-1'
  jest.clearAllMocks()
  jest.mocked(listGroups).mockImplementation(() => new Promise(() => {}))
  jest.mocked(getGroup).mockResolvedValue(group('target/hr'))
})

it('opens the exact target without waiting for the first page and preserves its role', async () => {
  render(<GroupManager />)
  expect(await screen.findByRole('dialog')).toHaveTextContent('target/hr Reporter')
  expect(getGroup).toHaveBeenCalledWith('target/hr')
  expect(listGroups).toHaveBeenCalledWith({ page: 1, limit: 100 })
})

it('removes only the target parameter on close and does not reopen after refresh', async () => {
  const { rerender } = render(<GroupManager />)
  await screen.findByRole('dialog')
  await userEvent.setup().click(screen.getByText('Close members'))
  expect(replace).toHaveBeenCalledWith('/settings?tab=group-manager&keep=1', { scroll: false })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  params = new URLSearchParams('tab=group-manager&keep=1')
  rerender(<GroupManager />)
  expect(getGroup).toHaveBeenCalledTimes(1)
})

it.each([
  [403, 'targetForbidden'],
  [404, 'targetMissing'],
  [500, 'targetFailed'],
])('shows a local target error for %s', async (status, key) => {
  jest.mocked(getGroup).mockRejectedValueOnce(new ApiError('failed', Number(status)))
  render(<GroupManager />)
  expect(await screen.findByRole('alert')).toHaveTextContent(`groupManager.${key}`)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  await userEvent.setup().click(screen.getByTestId('group-target-retry'))
  expect(await screen.findByRole('dialog')).toHaveTextContent('target/hr')
})

it.each(['target', 'user', 'session'])('ignores late responses after changing %s', async change => {
  const old = pending<Group>(),
    next = pending<Group>()
  jest.mocked(getGroup).mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
  const { rerender } = render(<GroupManager />)
  await waitFor(() => expect(getGroup).toHaveBeenCalledTimes(1))
  if (change === 'target') params = new URLSearchParams('tab=group-manager&group=next')
  else if (change === 'user') user = { id: 2 }
  if (change === 'session') {
    scope = 'account-2'
    act(() => {
      localStorage.setItem('auth_token', 'rotated')
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    })
  } else rerender(<GroupManager />)
  await waitFor(() => expect(getGroup).toHaveBeenCalledTimes(2))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  await act(async () => next.resolve(group('next')))
  expect(await screen.findByRole('dialog')).toHaveTextContent('next')
  await act(async () => old.resolve(group('old')))
  expect(screen.getByRole('dialog')).not.toHaveTextContent('old')
  if (change === 'session') {
    await userEvent.setup().click(screen.getByText('Close members'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  }
})

it('does not request a target when opened normally', () => {
  params = new URLSearchParams('tab=group-manager')
  render(<GroupManager />)
  expect(getGroup).not.toHaveBeenCalled()
})

it.each([false, true])(
  'preserves target state when the independent list finishes (closed=%s)',
  async closed => {
    const list = pending<Awaited<ReturnType<typeof listGroups>>>()
    jest.mocked(listGroups).mockReturnValueOnce(list.promise)
    render(<GroupManager />)
    await screen.findByRole('dialog')
    if (closed) await userEvent.setup().click(screen.getByText('Close members'))
    await act(async () => list.resolve({ items: [], total: 0, page: 1, limit: 100 } as never))
    if (closed) expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    else expect(screen.getByRole('dialog')).toHaveTextContent('target/hr')
    expect(getGroup).toHaveBeenCalledTimes(1)
  }
)
