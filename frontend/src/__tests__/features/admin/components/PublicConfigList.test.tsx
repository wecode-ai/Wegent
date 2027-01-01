// SPDX-FileCopyrightText: 2027 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { act, fireEvent, render, screen } from '@testing-library/react'
import { adminApis, type AdminPublicGhost } from '@/apis/admin'
import PublicGhostList from '@/features/admin/components/PublicGhostList'
import PublicShellList from '@/features/admin/components/PublicShellList'
import { deferred } from '@/test/deferred'

let mockScope = 'first'
jest.mock('@/apis/client', () => ({ apiClient: { getCacheScope: () => mockScope } }))
jest.mock('@/features/common/UserContext', () => ({ useUser: () => ({ user: { id: 7 } }) }))
jest.mock('@/hooks/useSessionToken', () => ({ useSessionToken: () => mockScope }))
jest.mock('@/hooks/useTranslation')
jest.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: jest.fn() }) }))
jest.mock('@/apis/admin', () => ({
  adminApis: { getPublicShells: jest.fn(), getPublicGhosts: jest.fn() },
}))

it('isolates late catalog responses from the new session and retries only the active tab', async () => {
  const first = deferred<{ items: AdminPublicGhost[]; total: number }>()
  jest
    .mocked(adminApis.getPublicGhosts)
    .mockReturnValueOnce(first.promise)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ items: [], total: 0 })
  jest.mocked(adminApis.getPublicShells).mockResolvedValue({ items: [], total: 0 })
  const { rerender } = render(<PublicGhostList />)
  expect(adminApis.getPublicShells).not.toHaveBeenCalled()
  mockScope = 'second'
  rerender(<PublicGhostList />)
  expect(await screen.findByRole('alert')).toHaveTextContent('public_ghosts.errors.load_failed')
  await act(async () => first.resolve({ items: [], total: 0 }))
  expect(screen.queryByText('public_ghosts.no_ghosts')).toBeNull()
  fireEvent.click(screen.getByTestId('ghost-retry'))
  expect(await screen.findByText('public_ghosts.no_ghosts')).toBeInTheDocument()
  rerender(<PublicShellList />)
  expect(await screen.findByText('public_shells.no_shells')).toBeInTheDocument()
  expect(adminApis.getPublicGhosts).toHaveBeenCalledTimes(3)
  expect(adminApis.getPublicShells).toHaveBeenCalledTimes(1)
})
