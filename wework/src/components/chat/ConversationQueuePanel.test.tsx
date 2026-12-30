import { act, render, screen } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import i18n from '@/i18n'
import { ConversationQueuePanel } from './ConversationQueuePanel'

afterEach(async () => {
  await act(() => i18n.changeLanguage('zh-CN'))
})

test('shows why a restored message stopped in the current language', async () => {
  render(
    <ConversationQueuePanel
      queuedMessages={[
        {
          id: 'a',
          content: 'Follow up',
          status: 'failed',
          createdAt: '2026-12-30T00:00:00Z',
          restoreIssue: 'unconfirmed',
        },
      ]}
      guidanceMessages={[]}
    />
  )
  expect(screen.getByText('可能已经发出，请先查看对话再重试')).toBeInTheDocument()
  await act(() => i18n.changeLanguage('en'))
  expect(
    screen.getByText('May already be sent. Check the chat before retrying.')
  ).toBeInTheDocument()
})
