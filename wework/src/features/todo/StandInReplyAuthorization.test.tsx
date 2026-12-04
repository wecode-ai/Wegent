import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { StandInHandlingPolicy, StandInOutboundApproval } from '@/api/personalStandIn'
import '@/i18n'
import { StandInReplyAuthorization } from './StandInReplyAuthorization'

function fixture(
  mode: StandInOutboundApproval = 'manual',
  disabled = false,
  options?: { email?: boolean; legacyAskBeforeAct?: boolean }
) {
  const policy: StandInHandlingPolicy =
    options?.legacyAskBeforeAct !== undefined
      ? { automatic: true, askBeforeAct: options.legacyAskBeforeAct, immediate: false }
      : {
          automatic: true,
          askBeforeAct: mode === 'manual',
          outboundApproval: mode,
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
    trigger: screen.getByTestId('source-reply-policy-confirm-replies'),
  }
}

describe('source reply authorization', () => {
  it('shows per-action confirmation without granting persistent authority on mount', () => {
    const { trigger, onChange } = fixture('manual')
    expect(trigger).toHaveTextContent('发送前逐次确认')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('maps legacy askBeforeAct=false to AI-reviewed send', () => {
    const { trigger } = fixture('manual', false, { legacyAskBeforeAct: false })
    expect(trigger).toHaveTextContent('AI 审核后发送')
  })

  it('explains the exact scope before enabling AI-reviewed send and allows cancellation', async () => {
    const { trigger, onChange, user } = fixture('manual')
    await user.click(trigger)
    await user.click(screen.getByTestId('source-reply-policy-confirm-replies-ai'))
    const dialog = screen.getByRole('alertdialog', { name: '允许 AI 审核后回复？' })
    expect(dialog).toHaveTextContent('产品研发群')
    expect(dialog).not.toHaveTextContent('新收件人仍需确认')
    expect(onChange).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(trigger).toHaveTextContent('发送前逐次确认')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('shows email-specific recipient constraints only for email sources', async () => {
    const { trigger, user } = fixture('manual', false, { email: true })
    await user.click(trigger)
    await user.click(screen.getByTestId('source-reply-policy-confirm-replies-ai'))
    const dialog = screen.getByRole('alertdialog', { name: '允许 AI 审核后回复？' })
    expect(dialog).toHaveTextContent('新收件人')
  })

  it('grants AI-reviewed send authority only after explicit confirmation', async () => {
    const ai = fixture('manual')
    await ai.user.click(ai.trigger)
    await ai.user.click(screen.getByTestId('source-reply-policy-confirm-replies-ai'))
    expect(ai.onChange).not.toHaveBeenCalled()
    await ai.user.click(screen.getByTestId('source-reply-policy-allow-replies'))
    expect(ai.onChange).toHaveBeenCalledExactlyOnceWith({
      ...ai.policy,
      outboundApproval: 'ai',
      askBeforeAct: false,
    })
  })

  it('grants automatic send authority only after explicit confirmation', async () => {
    const auto = fixture('ai')
    await auto.user.click(auto.trigger)
    await auto.user.click(screen.getByTestId('source-reply-policy-confirm-replies-automatic'))
    expect(auto.onChange).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog', { name: '允许直接自动发送？' })).toBeInTheDocument()
    await auto.user.click(screen.getByTestId('source-reply-policy-allow-replies'))
    expect(auto.onChange).toHaveBeenCalledExactlyOnceWith({
      ...auto.policy,
      outboundApproval: 'automatic',
      askBeforeAct: false,
    })
  })

  it('downgrades authorization directly without confirmation dialog', async () => {
    const { trigger, onChange, policy, user } = fixture('automatic')
    await user.click(trigger)
    await user.click(screen.getByTestId('source-reply-policy-confirm-replies-manual'))
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      ...policy,
      outboundApproval: 'manual',
      askBeforeAct: true,
    })
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it.each(['manual', 'ai', 'automatic'] as const)(
    'does not mutate a disabled authorization setting: %s',
    async mode => {
      const { trigger, onChange, user } = fixture(mode, true)
      expect(trigger).toBeDisabled()
      await user.click(trigger)
      expect(onChange).not.toHaveBeenCalled()
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    }
  )
})
