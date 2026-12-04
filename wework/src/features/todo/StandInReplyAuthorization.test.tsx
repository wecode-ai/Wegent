import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { StandInHandlingPolicy } from '@/api/personalStandIn'
import '@/i18n'
import { StandInReplyAuthorization } from './StandInReplyAuthorization'

function fixture(askBeforeAct = true, disabled = false, options?: { email?: boolean }) {
  const policy: StandInHandlingPolicy = {
    automatic: true,
    askBeforeAct,
    immediate: false,
  }
  const onChange = vi.fn()
  const user = userEvent.setup()
  render(
    <StandInReplyAuthorization
      name="产品研发群"
      policy={policy}
      disabled={disabled}
      email={options?.email ?? false}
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
  it('shows per-action confirmation without granting persistent authority on mount', () => {
    const { toggle, onChange } = fixture(true)
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('explains the exact scope before disabling confirmation and allows cancellation', async () => {
    const { toggle, onChange, user } = fixture(true)
    await user.click(toggle)
    const dialog = screen.getByRole('alertdialog', { name: '关闭发送前逐次确认？' })
    expect(dialog).toHaveTextContent('产品研发群')
    expect(dialog).not.toHaveTextContent('新收件人仍需确认')
    expect(onChange).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('shows email-specific recipient constraints only for email sources', async () => {
    const { toggle, user } = fixture(true, false, { email: true })
    await user.click(toggle)
    const dialog = screen.getByRole('alertdialog', { name: '关闭发送前逐次确认？' })
    expect(dialog).toHaveTextContent('直接回复原发件人')
    expect(dialog).toHaveTextContent('新收件人')
  })

  it('enables automatic outbound sending only after explicit confirmation', async () => {
    const { toggle, onChange, policy, user } = fixture(true)
    await user.click(toggle)
    expect(onChange).not.toHaveBeenCalled()
    await user.click(screen.getByTestId('source-reply-policy-allow-replies'))
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      ...policy,
      askBeforeAct: false,
      outboundApproval: 'automatic',
    })
  })

  it('restores manual per-send confirmation directly without confirmation dialog', async () => {
    const { toggle, onChange, policy, user } = fixture(false)
    await user.click(toggle)
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      ...policy,
      askBeforeAct: true,
      outboundApproval: 'manual',
    })
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it.each([true, false])(
    'does not mutate a disabled authorization setting: askBeforeAct=%s',
    async askBeforeAct => {
      const { toggle, onChange, user } = fixture(askBeforeAct, true)
      expect(toggle).toBeDisabled()
      await user.click(toggle)
      expect(onChange).not.toHaveBeenCalled()
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    }
  )
})
