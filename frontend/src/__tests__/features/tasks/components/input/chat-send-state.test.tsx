// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import './chatInputMocks'
import '@testing-library/jest-dom'
import { fireEvent, render, screen } from '@testing-library/react'
import type { ChatInputControlsProps } from '@/features/tasks/components/input/ChatInputControls'
import { chatInputProps } from './chatInputProps'
import { ChatInputControls } from '@/features/tasks/components/input/ChatInputControls'
import { getChatSendState } from '@/features/tasks/components/input/chatSendState'
import type { Team } from '@/types/api'

jest.mock('@/features/layout/hooks/useMediaQuery')

jest.mock('@/features/tasks/components/input/SendButton', () => ({
  __esModule: true,
  default: ({
    ariaLabel,
    disabled,
    isLoading,
    onClick,
  }: {
    ariaLabel?: string
    disabled?: boolean
    isLoading?: boolean
    onClick?: () => void
  }) => (
    <button
      type="button"
      aria-label={ariaLabel ?? 'Send message'}
      disabled={disabled || isLoading}
      data-loading={isLoading ? 'true' : 'false'}
      onClick={onClick}
    >
      Send
    </button>
  ),
}))

jest.mock('@/components/ui/action-button', () => ({
  __esModule: true,
  ActionButton: ({ title, onClick }: { title?: string; onClick?: () => void }) => (
    <button type="button" aria-label={title || 'Action'} onClick={onClick}>
      {title || 'Action'}
    </button>
  ),
}))

function createProps(): ChatInputControlsProps {
  return {
    ...chatInputProps('chat'),
    selectedTeam: { id: 5, name: 'Ready agent', agent_type: 'chat' } as Team,
  }
}

describe('ChatInputControls send state', () => {
  it('keeps a draft unsendable until the selected agent is resolved', () => {
    const props = createProps()
    const view = render(<ChatInputControls {...props} selectedTeam={null} />)
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()

    view.rerender(<ChatInputControls {...props} />)
    expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled()
  })

  it('shows stop action while the runtime is active', () => {
    render(<ChatInputControls {...createProps()} isStreaming />)

    expect(screen.getByRole('button', { name: 'Stop generating' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument()
  })

  it('keeps stop available while an agent is unresolved', () => {
    render(<ChatInputControls {...createProps()} selectedTeam={null} isStreaming canQueueMessage />)
    expect(screen.getByRole('button', { name: 'Stop generating' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Queue message' })).not.toBeInTheDocument()
  })

  it('keeps cancellation available while an agent is unresolved', () => {
    render(<ChatInputControls {...createProps()} selectedTeam={null} canCancelTask />)
    expect(screen.getByRole('button', { name: 'Cancel task' })).toBeEnabled()
  })

  it('labels queued send action separately from stop action', () => {
    render(<ChatInputControls {...createProps()} isStreaming canQueueMessage />)

    expect(screen.getByRole('button', { name: 'Stop generating' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Queue message' })).toBeInTheDocument()
  })

  it('keeps queued send action available while the current stream is active', () => {
    const onSendMessage = jest.fn()

    render(
      <ChatInputControls
        {...createProps()}
        isStreaming
        canQueueMessage
        onSendMessage={onSendMessage}
      />
    )

    const queueButton = screen.getByRole('button', { name: 'Queue message' })
    fireEvent.click(queueButton)

    expect(screen.getByRole('button', { name: 'Stop generating' })).toBeInTheDocument()
    expect(queueButton).toBeEnabled()
    expect(queueButton).toHaveAttribute('data-loading', 'false')
    expect(onSendMessage).toHaveBeenCalledTimes(1)
  })

  it('shows a cancel task action when runtime allows cancellation', () => {
    const onCancelTask = jest.fn()

    render(<ChatInputControls {...createProps()} canCancelTask onCancelTask={onCancelTask} />)

    fireEvent.click(screen.getByRole('button', { name: 'Cancel task' }))

    expect(onCancelTask).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('loading-dots')).not.toBeInTheDocument()
  })
})

describe('getChatSendState', () => {
  const readyInput = {
    isStreaming: false,
    isStopping: false,
    isModelSelectionRequired: false,
    isAttachmentReadyToSend: true,
    hasNoTeams: false,
    hasSelectedTeam: true,
    shouldHideChatInput: false,
    canQueueMessage: false,
  }

  it('allows queue send while streaming when input has content and queuing is available', () => {
    expect(
      getChatSendState({
        ...readyInput,
        isStreaming: true,
        taskInputMessage: 'next question',
        canQueueMessage: true,
      })
    ).toEqual({
      primaryAction: 'queue',
      isPrimaryDisabled: false,
      showStopAction: true,
      showPendingAction: false,
    })
  })

  it('allows queue send while the current stream is active', () => {
    expect(
      getChatSendState({
        ...readyInput,
        isStreaming: true,
        taskInputMessage: 'next question',
        canQueueMessage: true,
      })
    ).toEqual({
      primaryAction: 'queue',
      isPrimaryDisabled: false,
      showStopAction: true,
      showPendingAction: false,
    })
  })

  it('keeps stop as the only action while streaming with empty input', () => {
    expect(
      getChatSendState({
        ...readyInput,
        isStreaming: true,
        taskInputMessage: '',
        canQueueMessage: true,
      })
    ).toEqual({
      primaryAction: 'stop',
      isPrimaryDisabled: false,
      showStopAction: true,
      showPendingAction: false,
    })
  })

  it('keeps stop as the only action while streaming with hidden empty input', () => {
    expect(
      getChatSendState({
        ...readyInput,
        isStreaming: true,
        shouldHideChatInput: true,
        taskInputMessage: '',
        canQueueMessage: true,
      })
    ).toEqual({
      primaryAction: 'stop',
      isPrimaryDisabled: false,
      showStopAction: true,
      showPendingAction: false,
    })
  })

  it('uses normal send outside streaming', () => {
    expect(getChatSendState({ ...readyInput, taskInputMessage: 'hello' })).toEqual({
      primaryAction: 'send',
      isPrimaryDisabled: false,
      showStopAction: false,
      showPendingAction: false,
    })
  })

  it('allows normal send when the input only has ready attachments', () => {
    expect(getChatSendState({ ...readyInput, taskInputMessage: '', hasAttachments: true })).toEqual(
      {
        primaryAction: 'send',
        isPrimaryDisabled: false,
        showStopAction: false,
        showPendingAction: false,
      }
    )
  })

  it('uses normal send when runtime cannot cancel the task', () => {
    expect(
      getChatSendState({ ...readyInput, taskInputMessage: 'hello', canCancelTask: false })
    ).toEqual({
      primaryAction: 'send',
      isPrimaryDisabled: false,
      showStopAction: false,
      showPendingAction: false,
    })
  })

  it('uses cancel as the primary action when runtime allows task cancellation', () => {
    expect(
      getChatSendState({ ...readyInput, taskInputMessage: 'hello', canCancelTask: true })
    ).toEqual({
      primaryAction: 'cancel',
      isPrimaryDisabled: false,
      showStopAction: false,
      showPendingAction: false,
    })
  })

  it('shows stop loading while stopping', () => {
    expect(
      getChatSendState({ ...readyInput, isStopping: true, taskInputMessage: 'hello' })
    ).toEqual({
      primaryAction: 'loading',
      isPrimaryDisabled: true,
      showStopAction: true,
      showPendingAction: false,
    })
  })
})
