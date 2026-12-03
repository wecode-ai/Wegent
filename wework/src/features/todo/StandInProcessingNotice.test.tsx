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
    reload: vi.fn(),
    refreshing: false,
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
  const onRetry = vi.fn()
  const { rerender } = render(
    <StandInFeedbackAttention
      counts={feedbackAttentionForRole(attention)}
      onReview={onReview}
      onRetry={onRetry}
    />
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
      onRetry={onRetry}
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
      onRetry={onRetry}
    />
  )
  expect(screen.queryByRole('status')).toBeNull()
})

it('shows feedback read failures beside healthy counts, including when no counts are known', () => {
  const onReview = vi.fn()
  const onRetry = vi.fn()
  const props = { onReview, onRetry }
  const { rerender } = render(
    <StandInFeedbackAttention
      {...props}
      counts={feedbackAttentionForRole({
        issueDeletedByRole: { '@primary': 2 },
        errors: { dingTalk: 'control_storage_failed' },
      })}
    />
  )
  expect(screen.getByRole('status')).toHaveTextContent('事项反馈待恢复 2 条')
  expect(screen.getByRole('alert')).toHaveTextContent('钉钉反馈读取失败')
  fireEvent.click(screen.getByTestId('stand-in-feedback-retry'))
  expect(onRetry).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: '在对话中处理' })).toBeInTheDocument()
  rerender(
    <StandInFeedbackAttention
      {...props}
      counts={feedbackAttentionForRole(
        {
          errors: { dingTalk: 'control_storage_failed' },
        },
        'other'
      )}
    />
  )
  expect(screen.queryByRole('alert')).toBeNull()
  rerender(
    <StandInFeedbackAttention
      {...props}
      counts={feedbackAttentionForRole(
        { errors: { issueDeleted: 'stand_in_settings' } },
        'allocator'
      )}
      retrying
    />
  )
  expect(screen.getByRole('alert')).toHaveTextContent('事项反馈读取失败')
  expect(screen.queryByRole('status')).toBeNull()
  expect(screen.queryByRole('button', { name: '在对话中处理' })).toBeNull()
  expect(screen.getByTestId('stand-in-feedback-retry')).toBeDisabled()
  rerender(
    <StandInFeedbackAttention
      {...props}
      counts={feedbackAttentionForRole({
        issueDeletedByRole: {},
        issueRetentionGapsByRole: {},
        dingTalkAmbiguousCount: 0,
        dingTalkDeletedCount: 0,
      })}
    />
  )
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByTestId('stand-in-feedback-attention')).toBeNull()
})
