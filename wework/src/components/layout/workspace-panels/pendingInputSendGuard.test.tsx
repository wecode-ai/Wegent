import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import type { RuntimeTaskAddress } from '@/types/api'
import { OpenPendingInteractionButton } from '@/features/notifications/OpenPendingInteractionButton'
import {
  RuntimeInteractionsContext,
  type RuntimeInteractionsValue,
} from '@/features/notifications/RuntimeInteractionsContext'
import { pendingInputBlocksSend } from './pendingInputSendGuard'

const address = { deviceId: 'device-1', taskId: 'task-1' } as RuntimeTaskAddress

it('never lets a skipped question release a blocking request or an unseen question', () => {
  const skipped = new Set(['item:old'])
  expect(pendingInputBlocksSend('waitingForUserInput', null, skipped)).toBe(true)
  expect(pendingInputBlocksSend('awaitingUserReply', null, new Set())).toBe(true)
  expect(pendingInputBlocksSend(null, null, new Set())).toBe(false)
})

it.each([
  ['blocking', 'blocking'],
  // A dismissed request is no longer listed, so no other question may take its place.
  ['dismissed', undefined],
])('opens the blocking request %s, never another one', async (itemId, opened) => {
  const open = vi.fn()
  const pending = [
    { id: 'other', task: { address: { deviceId: 'device-1', taskId: 'task-2' } } },
    // The list scopes a permission request to its turn; the conversation does not.
    {
      id: 'blocking',
      requestKey: 'interaction:["turn-1","item:blocking"]',
      payload: { kind: 'request_user_input', itemId: 'blocking', interactionScope: 'turn-1' },
      createdAt: 2,
      task: { address },
    },
    {
      id: 'later',
      requestKey: 'item:later',
      payload: { kind: 'request_user_input', itemId: 'later' },
      createdAt: 3,
      task: { address },
    },
  ]
  render(
    <RuntimeInteractionsContext.Provider
      value={{ pending, open } as unknown as RuntimeInteractionsValue}
    >
      <OpenPendingInteractionButton
        address={address}
        request={{ kind: 'request_user_input', itemId }}
      />
    </RuntimeInteractionsContext.Provider>
  )
  await userEvent.click(screen.getByTestId('open-pending-interaction'))
  expect(open).toHaveBeenCalledWith(opened)
})
