import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import '@/i18n'
import { ShareTargetSearch } from './ShareTargetSearch'
import type { ShareUser } from '@/api/shareDirectory'

const user = {
  id: 8,
  user_name: 'Current member',
  email: 'member@example.test',
} as ShareUser

describe('Plugin share directory selection', () => {
  it('ignores stale results, retries a failed query, and selects one unique identity', async () => {
    let resolveOld!: (value: ShareUser[]) => void
    const searchUsers = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveOld = resolve
          })
      )
      .mockResolvedValueOnce([user, user])
      .mockRejectedValueOnce(new Error('Directory unavailable'))
      .mockResolvedValueOnce([user, user])
    const searchGroups = vi
      .fn()
      .mockResolvedValue([{ id: 9, name: 'dept/team', display_name: 'Team' }])
    const onSelect = vi.fn()
    render(
      <ShareTargetSearch
        searchUsers={searchUsers}
        searchGroups={searchGroups}
        onSelect={onSelect}
      />
    )
    const input = await screen.findByTestId('plugin-share-search')
    fireEvent.change(input, { target: { value: 'old' } })
    await waitFor(() => expect(searchUsers).toHaveBeenCalledWith('old', expect.any(AbortSignal)))
    fireEvent.change(input, { target: { value: 'current' } })
    await screen.findByTestId('plugin-share-user-8')
    expect(searchUsers.mock.calls[0][1].aborted).toBe(true)
    expect(screen.getAllByTestId('plugin-share-user-8')).toHaveLength(1)
    await act(async () => resolveOld([{ ...user, id: 4, user_name: 'Stale member' }]))
    expect(screen.queryByTestId('plugin-share-user-4')).toBeNull()
    fireEvent.change(input, { target: { value: 'retry' } })
    const retry = await screen.findByTestId('plugin-share-search-retry')
    expect(screen.getByRole('alert')).toBeVisible()
    expect(await screen.findByTestId('plugin-share-namespace-9')).toHaveTextContent('dept/team')
    const departmentCalls = searchGroups.mock.calls.length
    fireEvent.click(retry)
    fireEvent.click(await screen.findByTestId('plugin-share-user-8'))
    expect(searchUsers).toHaveBeenLastCalledWith('retry', expect.any(AbortSignal))
    expect(searchGroups).toHaveBeenCalledTimes(departmentCalls)
    expect(searchGroups).toHaveBeenLastCalledWith('retry', expect.any(AbortSignal))
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({
      entityType: 'user',
      entityId: '8',
      displayName: 'Current member',
    })
  })

  it('keeps members selectable while department search is pending or failed', async () => {
    let fail!: (error: Error) => void
    const departments = new Promise<never>((_, reject) => {
      fail = reject
    })
    const onSelect = vi.fn()
    render(
      <ShareTargetSearch
        searchUsers={async () => [user]}
        searchGroups={() => departments}
        onSelect={onSelect}
      />
    )
    fireEvent.change(await screen.findByTestId('plugin-share-search'), {
      target: { value: 'current' },
    })
    expect(await screen.findByTestId('plugin-share-user-8')).toBeVisible()
    await act(async () => fail(new Error('Directory unavailable')))
    expect(await screen.findByTestId('plugin-share-search-retry')).toBeVisible()
    fireEvent.click(screen.getByTestId('plugin-share-user-8'))
    expect(onSelect).toHaveBeenCalledWith({
      entityType: 'user',
      entityId: '8',
      displayName: user.user_name,
    })
  })
})
