import { act, render, screen, waitFor } from '@testing-library/react'
import { GroupDeepLink } from '@/features/settings/components/groups/GroupDeepLink'
import { getGroup, listGroupMembers } from '@/apis/groups'
import type { Group } from '@/types/group'

let mockParams = new URLSearchParams('tab=group-manager&group=first')
jest.mock('next/navigation', () => ({
  useSearchParams: () => mockParams,
  usePathname: () => '/settings',
  useRouter: () => ({ replace: jest.fn() }),
}))
jest.mock('@/features/common/UserContext', () => ({ useUser: () => ({ user: { id: 1 } }) }))
jest.mock('@/hooks/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/apis/client', () => ({
  __esModule: true,
  default: { getCacheScope: () => 'account-1' },
  ApiError: class extends Error {},
}))
jest.mock('@/apis/groups', () => ({ getGroup: jest.fn(), listGroupMembers: jest.fn() }))
jest.mock('@/features/groups/extension-loader', () => ({ loadGroupExtension: async () => null }))
const group = (name: string): Group => ({
  id: 99,
  name,
  display_name: name,
  parent_name: null,
  owner_user_id: 2,
  visibility: 'internal',
  description: null,
  is_active: true,
  my_role: 'Reporter',
  created_at: '2026-11-12T00:00:00Z',
  updated_at: '2026-11-12T00:00:00Z',
})
beforeEach(() => {
  jest.clearAllMocks()
  mockParams = new URLSearchParams('tab=group-manager&group=first')
  jest.mocked(getGroup).mockImplementation(async name => group(name))
  jest.mocked(listGroupMembers).mockResolvedValue({ items: [], total: 0 } as never)
})

it('opens the existing members dialog without granting management actions to a reader', async () => {
  render(<GroupDeepLink onSuccess={jest.fn()} />)
  const dialog = await screen.findByRole('dialog')
  expect(dialog).toHaveAccessibleName('first · groups:groups.members')
  await waitFor(() => expect(listGroupMembers).toHaveBeenCalledWith('first'))
  expect(screen.queryByTestId('group-members-add-button')).not.toBeInTheDocument()
  expect(screen.queryByTestId('group-members-save-changes-button')).not.toBeInTheDocument()
})

it('keeps late member results for an old target out of the current dialog', async () => {
  let resolveOld!: (value: never) => void
  jest.mocked(listGroupMembers).mockReturnValueOnce(
    new Promise(resolve => {
      resolveOld = resolve
    })
  )
  const { rerender } = render(<GroupDeepLink onSuccess={jest.fn()} />)
  await screen.findByRole('dialog')
  await waitFor(() => expect(listGroupMembers).toHaveBeenCalledWith('first'))
  mockParams = new URLSearchParams('tab=group-manager&group=second')
  rerender(<GroupDeepLink onSuccess={jest.fn()} />)
  await waitFor(() =>
    expect(screen.getByRole('dialog')).toHaveAccessibleName('second · groups:groups.members')
  )
  await act(async () =>
    resolveOld({
      items: [
        {
          user_id: 5,
          user_name: 'Old member',
          role: 'Reporter',
          created_at: '2026-11-12T00:00:00Z',
        },
      ],
      total: 1,
    } as never)
  )
  expect(screen.getByRole('dialog')).not.toHaveTextContent('Old member')
})
