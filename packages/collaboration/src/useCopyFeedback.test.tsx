// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useCopyFeedback } from './useCopyFeedback'

function CopyControl({
  copyText,
}: {
  copyText: (text: string) => Promise<unknown>
}) {
  const feedback = useCopyFeedback(copyText)
  return (
    <button
      type="button"
      onClick={() => void feedback.copy('## Review\n\n- Keep')}
    >
      {feedback.status}
    </button>
  )
}

afterEach(() => vi.useRealTimers())

it('expires copied feedback but retains and retries failures', async () => {
  vi.useFakeTimers()
  const copyText = vi
    .fn()
    .mockRejectedValueOnce(new Error('denied'))
    .mockResolvedValue(undefined)
  render(<CopyControl copyText={copyText} />)

  await act(async () => fireEvent.click(screen.getByRole('button')))
  expect(screen.getByRole('button')).toHaveTextContent('failed')
  await act(async () => fireEvent.click(screen.getByRole('button')))
  expect(screen.getByRole('button')).toHaveTextContent('copied')
  expect(copyText).toHaveBeenCalledTimes(2)
  expect(copyText).toHaveBeenLastCalledWith('## Review\n\n- Keep')
  act(() => vi.advanceTimersByTime(1500))
  expect(screen.getByRole('button')).toHaveTextContent('idle')
})

it('ignores a late completion from an earlier copy request', async () => {
  let finishFirst!: () => void
  const copyText = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishFirst = resolve
        }),
    )
    .mockResolvedValueOnce(undefined)
  render(<CopyControl copyText={copyText} />)

  await act(async () => fireEvent.click(screen.getByRole('button')))
  await act(async () => fireEvent.click(screen.getByRole('button')))
  expect(screen.getByRole('button')).toHaveTextContent('copied')
  await act(async () => finishFirst())
  expect(screen.getByRole('button')).toHaveTextContent('copied')
})
