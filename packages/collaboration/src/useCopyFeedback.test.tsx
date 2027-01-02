// @vitest-environment jsdom
import { act } from 'react'
import { setupTestRoot } from './test/setupTestRoot'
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
      onClick={() => {
        void feedback.copy('## Review\n\n- Keep').catch(() => {})
      }}
    >
      {feedback.status}
    </button>
  )
}

afterEach(() => {
  vi.useRealTimers()
})

const view = setupTestRoot('sync')

function button() {
  return view.container.querySelector('button')!
}

it('expires copied feedback but retains and retries failures', async () => {
  vi.useFakeTimers()
  const copyText = vi
    .fn()
    .mockRejectedValueOnce(new Error('denied'))
    .mockResolvedValue(undefined)
  await view.render(<CopyControl copyText={copyText} />)

  await act(async () => button().click())
  expect(button().textContent).toBe('failed')
  await act(async () => button().click())
  expect(button().textContent).toBe('copied')
  expect(copyText).toHaveBeenCalledTimes(2)
  expect(copyText).toHaveBeenLastCalledWith('## Review\n\n- Keep')
  act(() => vi.advanceTimersByTime(1500))
  expect(button().textContent).toBe('idle')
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
  await view.render(<CopyControl copyText={copyText} />)

  await act(async () => button().click())
  await act(async () => button().click())
  expect(button().textContent).toBe('copied')
  await act(async () => finishFirst())
  expect(button().textContent).toBe('copied')
})
