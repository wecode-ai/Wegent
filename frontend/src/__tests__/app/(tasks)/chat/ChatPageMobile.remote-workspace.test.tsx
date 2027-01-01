// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import './remoteWorkspaceMocks'
import '@testing-library/jest-dom'
import { render, screen } from '@testing-library/react'

import { ChatPageMobile } from '@/app/(tasks)/chat/ChatPageMobile'

let mockSearchParams: URLSearchParams | undefined = new URLSearchParams()

jest.mock('next/navigation', () => ({
  useSearchParams: () => mockSearchParams,
  useRouter: () => ({
    push: jest.fn(),
    replace: jest.fn(),
  }),
}))

jest.mock('@/features/tasks/components/sidebar', () => ({
  TaskSidebar: () => <div>task-sidebar</div>,
}))

jest.mock('@/features/theme/ThemeToggle', () => ({
  ThemeToggle: () => <div>theme-toggle</div>,
}))

jest.mock('@/features/tasks/components/chat', () => ({
  ChatArea: () => <div>chat-area</div>,
}))

jest.mock('@/apis/groups', () => ({
  listGroups: jest.fn(() => new Promise(() => {})),
}))

jest.mock('@/features/settings/services/bots', () => ({
  fetchBotsList: jest.fn().mockResolvedValue([]),
}))

jest.mock('@/features/settings/components/TeamEditDialog', () => ({
  __esModule: true,
  default: () => <div>team-edit-dialog</div>,
}))

jest.mock('@/features/tasks/hooks/useTeamEditExtension', () => ({
  useTeamEditExtension: () => ({}),
}))

jest.mock('@/hooks/useTranslation')

jest.mock('@/features/tasks/components/remote-workspace', () => ({
  RemoteWorkspaceEntry: ({ taskId }: { taskId?: number | null }) => (
    <div data-testid="remote-workspace-entry">{String(taskId)}</div>
  ),
}))

describe('ChatPageMobile remote workspace integration', () => {
  beforeEach(() => {
    mockSearchParams = new URLSearchParams()
  })

  test('chat mobile renders remote workspace entry in top nav when task selected', () => {
    render(<ChatPageMobile />)

    expect(screen.getByTestId('remote-workspace-entry')).toHaveTextContent('42')
  })

  test('chat mobile renders when search params are unavailable', () => {
    mockSearchParams = undefined

    render(<ChatPageMobile />)

    expect(screen.getByText('chat-area')).toBeInTheDocument()
  })
})
