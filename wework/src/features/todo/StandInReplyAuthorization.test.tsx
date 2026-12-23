import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import '@/i18n'
import { type ReplySource, StandInReplyAuthorization } from './StandInReplyAuthorization'

function fixture(askBeforeAct = true, disabled = false, source: ReplySource = 'dingtalk') {
  const policy = { automatic: true, askBeforeAct, immediate: false }
  const onChange = vi.fn()
  const user = userEvent.setup()
  render(
    <StandInReplyAuthorization
      name="产品研发群"
      policy={policy}
      disabled={disabled}
      source={source}
      testId="source-reply-policy"
      onChange={onChange}
    />
  )
  return {
    policy,
    onChange,
    user,
    toggle: screen.getByTestId('source-reply-policy-confirm-replies'),
  }
}

describe('source reply authorization', () => {
  it('keeps runtime permissions separate from reply authorization', async () => {
    const { user, onChange, policy } = fixture(false, false, 'custom')
    const environment = screen.getByTestId('source-reply-policy-environment')
    expect(environment).toHaveAttribute('aria-checked', 'false')
    await user.click(environment)
    expect(screen.getByRole('alertdialog')).toHaveTextContent('完整访问权限')
    await user.click(screen.getByTestId('source-reply-policy-keep-read-only'))
    expect(onChange).not.toHaveBeenCalled()
    await user.click(environment)
    await user.click(screen.getByTestId('source-reply-policy-allow-environment'))
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ ...policy, useAssistantPermissions: true })
  })

  it('shows per-action confirmation without granting persistent authority on mount', () => {
    const { toggle, onChange } = fixture()
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText('发送前逐次确认')).toBeVisible()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('explains the exact scope before disabling confirmation and allows cancellation', async () => {
    const { toggle, onChange, user } = fixture()
    await user.click(toggle)
    const dialog = screen.getByRole('alertdialog', { name: '关闭发送前逐次确认？' })
    expect(dialog).toHaveTextContent('产品研发群')
    expect(dialog).not.toHaveTextContent('新收件人仍需确认')
    expect(dialog).toHaveTextContent('可随时重新开启')
    expect(within(dialog).getByTestId('source-reply-policy-allow-replies')).toHaveTextContent(
      '关闭逐次确认'
    )
    expect(onChange).not.toHaveBeenCalled()
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    await user.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('keeps tool approvals separate from a scoped custom connector grant', async () => {
    const { toggle, user, onChange, policy } = fixture(true, false, 'custom')
    await user.click(toggle)
    const dialog = screen.getByRole('alertdialog')
    expect(dialog).toHaveTextContent('产品研发群')
    expect(dialog).toHaveTextContent('工具自身的审批仍然有效')
    expect(onChange).not.toHaveBeenCalled()
    await user.click(within(dialog).getByTestId('source-reply-policy-allow-replies'))
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ ...policy, askBeforeAct: false })
  })

  it('shows email-specific recipient constraints only for email sources', async () => {
    const { toggle, user } = fixture(true, false, 'email')
    await user.click(toggle)
    const dialog = screen.getByRole('alertdialog', { name: '关闭发送前逐次确认？' })
    expect(dialog).toHaveTextContent('新收件人')
  })

  it('grants persistent reply authority only after the explicit scope confirmation', async () => {
    const { toggle, onChange, policy, user } = fixture()
    await user.click(toggle)
    expect(onChange).not.toHaveBeenCalled()
    await user.click(screen.getByTestId('source-reply-policy-allow-replies'))
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ ...policy, askBeforeAct: false })
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('revokes persistent authorization directly without changing intake or timing', async () => {
    const { toggle, onChange, policy, user } = fixture(false)
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    await user.click(toggle)
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ ...policy, askBeforeAct: true })
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it.each([true, false])('does not mutate a disabled authorization setting: %s', async mode => {
    const { toggle, onChange, user } = fixture(mode, true)
    expect(toggle).toBeDisabled()
    await user.click(toggle)
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })
})
