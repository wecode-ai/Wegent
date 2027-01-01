// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import './chatInputMocks'
import '@testing-library/jest-dom'
import { render, screen } from '@testing-library/react'
import { chatInputProps } from './chatInputProps'
import { ChatInputControls } from '@/features/tasks/components/input/ChatInputControls'

jest.mock('@/features/layout/hooks/useMediaQuery')

jest.mock('next/navigation', () => ({
  useRouter: () => ({
    push: jest.fn(),
  }),
}))

jest.mock('@/features/tasks/components/input/SendButton', () => ({
  __esModule: true,
  default: () => <button type="button">Send</button>,
}))

describe('ChatInputControls chat context visibility', () => {
  it('shows knowledge base context input for device task mode', () => {
    render(<ChatInputControls {...chatInputProps('task')} />)

    expect(screen.getByTestId('chat-context-input')).toBeInTheDocument()
  })

  it('keeps knowledge base context input hidden for code mode', () => {
    render(<ChatInputControls {...chatInputProps('code')} />)

    expect(screen.queryByTestId('chat-context-input')).not.toBeInTheDocument()
  })
})
