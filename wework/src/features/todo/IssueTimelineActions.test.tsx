import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IssueTimelineActions } from './IssueTimelineActions'

const copy = {
  label: 'Copy Markdown',
  copiedLabel: 'Copied',
  failedLabel: 'Copy failed',
  getContent: () => '## Review\n\n- Keep `format`',
}

describe('IssueTimelineActions', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('copies the original Markdown and acknowledges success', async () => {
    vi.useFakeTimers()
    const copyText = vi.fn().mockResolvedValue(undefined)
    render(<IssueTimelineActions rootId="reply" copy={{ ...copy, copyText }} />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy Markdown' }))
    })

    expect(copyText).toHaveBeenCalledWith(copy.getContent())
    expect(screen.getByRole('button', { name: 'Copied' })).toHaveTextContent('Copied')
    act(() => vi.advanceTimersByTime(1500))
    expect(screen.getByRole('button', { name: 'Copy Markdown' })).toBeInTheDocument()
  })

  it('shows a failure and permits a retry', async () => {
    const user = userEvent.setup()
    const copyText = vi
      .fn()
      .mockRejectedValueOnce(new Error('denied'))
      .mockResolvedValueOnce(undefined)
    render(<IssueTimelineActions rootId="reply" copy={{ ...copy, copyText }} />)

    await user.click(screen.getByRole('button', { name: 'Copy Markdown' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Copy Markdown' })).toHaveTextContent('Copy failed')
    )

    await user.click(screen.getByRole('button', { name: 'Copy Markdown' }))
    expect(copyText).toHaveBeenCalledTimes(2)
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Copied' })).toHaveTextContent('Copied')
    )
  })
})
