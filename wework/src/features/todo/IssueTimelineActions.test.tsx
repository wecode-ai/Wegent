import { act, fireEvent, render, screen } from '@testing-library/react'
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
    vi.useFakeTimers()
    const copyText = vi
      .fn()
      .mockRejectedValueOnce(new Error('denied'))
      .mockResolvedValueOnce(undefined)
    render(<IssueTimelineActions rootId="reply" copy={{ ...copy, copyText }} />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy Markdown' }))
    })
    const failed = screen.getByRole('button', { name: 'Copy failed' })
    expect(failed).toHaveTextContent('Copy failed')
    expect(failed).toHaveAttribute('title', 'Copy failed')

    await act(async () => fireEvent.click(failed))
    expect(copyText).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: 'Copied' })).toHaveTextContent('Copied')
  })

  it('keeps copy and child-Issue actions in one action row', () => {
    render(
      <IssueTimelineActions
        rootId="reply"
        copy={{ ...copy, copyText: vi.fn().mockResolvedValue(undefined) }}
      >
        <button type="button">Create child Issue</button>
      </IssueTimelineActions>
    )

    const actions = screen.getByRole('button', { name: 'Create child Issue' }).parentElement
    expect(actions).toHaveClass('task-detail-thread-actions')
    expect(actions?.querySelectorAll('button')).toHaveLength(2)
    expect(actions).toContainElement(screen.getByRole('button', { name: 'Copy Markdown' }))
  })
})
