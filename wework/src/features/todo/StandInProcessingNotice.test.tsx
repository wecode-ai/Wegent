import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { StandInProcessingNotice } from './StandInProcessingNotice'
import { StandInFeedbackAttention } from './StandInFeedbackAttention'
import { feedbackAttentionForRole } from './standInProcessingFailure'

it('offers connection settings only for a verified owner-mismatch failure', () => {
  const onOpenConnectionSettings = vi.fn()
  const props = {
    api: undefined,
    userId: 0,
    deviceId: 'mac',
    onOpen: vi.fn(),
    onOpenConnectionSettings,
  }
  const snapshot = {
    status: {
      pendingCount: 1,
      running: false,
      actions: [],
      error: {
        code: 'permission_denied',
        message: 'The requested owner must match the connected account',
      },
    },
    error: null,
    setStatus: vi.fn(),
    setError: vi.fn(),
  }
  const { rerender } = render(<StandInProcessingNotice {...props} snapshot={snapshot} />)

  expect(screen.getByRole('alert').textContent).toContain('本地助理的后台评估被拒绝')
  fireEvent.click(screen.getByRole('button', { name: '检查云端连接' }))
  expect(onOpenConnectionSettings).toHaveBeenCalledOnce()

  rerender(
    <StandInProcessingNotice
      {...props}
      snapshot={{
        ...snapshot,
        status: {
          ...snapshot.status,
          error: { code: 'permission_denied', message: 'Project access denied' },
        },
      }}
    />
  )
  expect(screen.queryByRole('button', { name: '检查云端连接' })).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain('无权执行此操作')
})

it('shows actionable feedback for the owner or the selected assistant without exposing other roles', () => {
  const attention = {
    dingTalkAmbiguousCount: 2,
    dingTalkDeletedCount: 1,
    issueDeletedByRole: { '@primary': 3, allocator: 4 },
    issueRetentionGapsByRole: { allocator: 1 },
  }
  const onReview = vi.fn()
  const { rerender } = render(
    <StandInFeedbackAttention counts={feedbackAttentionForRole(attention)} onReview={onReview} />
  )
  expect(screen.getByRole('status').textContent).toContain('钉钉回复待确认归属 2 条')
  expect(screen.getByRole('status').textContent).toContain('事项反馈待恢复 3 条')
  expect(screen.getByRole('status').textContent).not.toContain('事件遗漏')
  expect(onReview).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '在对话中处理' }))
  expect(onReview).toHaveBeenCalledOnce()
  rerender(
    <StandInFeedbackAttention
      counts={feedbackAttentionForRole(attention, 'allocator')}
      onReview={onReview}
      disabled
    />
  )
  expect(screen.getByRole('status').textContent).not.toContain('钉钉')
  expect(screen.getByRole('status').textContent).toContain('事项反馈待恢复 4 条')
  expect(screen.getByRole('status').textContent).toContain('1 个评论订阅存在超过 30 天的事件遗漏')
  expect(screen.getByRole('button', { name: '在对话中处理' })).toBeDisabled()
  rerender(
    <StandInFeedbackAttention
      counts={feedbackAttentionForRole(attention, 'other')}
      onReview={onReview}
    />
  )
  expect(screen.queryByRole('status')).toBeNull()
})
