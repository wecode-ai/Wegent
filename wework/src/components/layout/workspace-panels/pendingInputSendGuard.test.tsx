import { useState } from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import type { RuntimeTaskAddress } from '@/types/api'
import type { WorkbenchMessage } from '@/types/workbench'
import { RequestUserInputCard } from '@/components/chat/RequestUserInputCard'
import { RequestUserInputComposer } from '@/components/chat/RequestUserInputComposer'
import { requestUserInputPayloadKey } from '@/components/chat/requestUserInputMessages'
import { pendingRequestUserInputPayload } from '@/components/layout/requestUserInputOverlay'
import { OpenPendingInteractionButton } from '@/features/notifications/OpenPendingInteractionButton'
import {
  RuntimeInteractionsContext,
  type RuntimeInteractionsValue,
} from '@/features/notifications/RuntimeInteractionsContext'
import { pendingInputBlocksSend } from './pendingInputSendGuard'

const address = { deviceId: 'device-1', taskId: 'task-1' } as RuntimeTaskAddress
const messages = [
  { id: 'user', role: 'user', content: 'Add this', status: 'done', createdAt: '2026-01-01' },
  {
    id: 'assistant',
    role: 'assistant',
    content: '',
    status: 'done',
    createdAt: '2026-01-01',
    blocks: [
      {
        id: 'question',
        type: 'tool',
        toolName: 'request_user_input',
        status: 'pending',
        createdAt: 1,
        renderPayload: {
          kind: 'request_user_input',
          delivery: 'async',
          itemId: 'question',
          interactionStatus: 'pending',
          questions: [{ id: 'question_1', question: 'Which issue?' }],
        },
      },
    ],
  },
] as unknown as WorkbenchMessage[]

function Conversation() {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const payload = pendingRequestUserInputPayload(messages, hidden)
  return (
    <>
      <output data-testid="blocked">
        {String(pendingInputBlocksSend('awaitingUserReply', payload, hidden))}
      </output>
      <RequestUserInputComposer
        payload={payload}
        source={address}
        renderQuestion={onCollapse =>
          payload && (
            <RequestUserInputCard
              payload={payload}
              source={address}
              onSubmit={async () => true}
              onCollapse={onCollapse}
              onSkip={() => setHidden(new Set([requestUserInputPayloadKey(payload)!]))}
            />
          )
        }
      >
        <div data-testid="composer" />
      </RequestUserInputComposer>
    </>
  )
}

it('lets the next message through once an asynchronous question is skipped', async () => {
  render(<Conversation />)
  expect(screen.getByTestId('blocked')).toHaveTextContent('true')
  await userEvent.click(screen.getByTestId('request-user-input-skip-button'))
  expect(screen.getByTestId('composer')).toBeInTheDocument()
  expect(screen.getByTestId('blocked')).toHaveTextContent('false')
})

it('keeps blocking while a collapsed question can still be expanded', async () => {
  render(<Conversation />)
  await userEvent.click(screen.getByTestId('request-user-input-ignore-button'))
  expect(screen.getByTestId('request-user-input-expand')).toBeInTheDocument()
  expect(screen.getByTestId('blocked')).toHaveTextContent('true')
})

it('never lets a skipped question release a blocking request or an unseen question', () => {
  const skipped = new Set(['item:old'])
  expect(pendingInputBlocksSend('waitingForUserInput', null, skipped)).toBe(true)
  expect(pendingInputBlocksSend('awaitingUserReply', null, new Set())).toBe(true)
  expect(pendingInputBlocksSend(null, null, new Set())).toBe(false)
})

it('opens the request that blocks this conversation', async () => {
  const open = vi.fn()
  const pending = [
    { id: 'other', task: { address: { deviceId: 'device-1', taskId: 'task-2' } } },
    { id: 'skipped', requestKey: 'item:skipped', createdAt: 1, task: { address } },
    { id: 'blocking', requestKey: 'item:blocking', createdAt: 2, task: { address } },
    { id: 'later', requestKey: 'item:later', createdAt: 3, task: { address } },
  ]
  render(
    <RuntimeInteractionsContext.Provider
      value={{ pending, open } as unknown as RuntimeInteractionsValue}
    >
      <OpenPendingInteractionButton
        address={address}
        request={{ kind: 'request_user_input', itemId: 'blocking' }}
      />
    </RuntimeInteractionsContext.Provider>
  )
  await userEvent.click(screen.getByTestId('open-pending-interaction'))
  expect(open).toHaveBeenCalledWith('blocking')
})
