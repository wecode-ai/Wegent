import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode, Suspense, useLayoutEffect, useState } from 'react'
import { describe, expect, test, vi } from 'vitest'
import { useStableEvent } from './useStableEvent'

function StableEventProbe({ onCall }: { onCall: (value: string) => void }) {
  const [value, setValue] = useState('initial')
  const stableEvent = useStableEvent(() => onCall(value))

  useLayoutEffect(() => {
    if (value === 'updated') stableEvent()
  }, [stableEvent, value])

  return (
    <button
      type="button"
      data-testid="stable-event-update-button"
      onClick={() => setValue('updated')}
    >
      update
    </button>
  )
}

describe('useStableEvent', () => {
  test('uses the latest committed handler before layout effects can dispatch events', async () => {
    const onCall = vi.fn()
    render(<StableEventProbe onCall={onCall} />)

    await userEvent.click(screen.getByRole('button', { name: 'update' }))

    expect(onCall).toHaveBeenCalledWith('updated')
  })

  test('retains committed owner handlers across suspended owner changes in StrictMode', () => {
    const onCall = vi.fn()
    const onCommit = vi.fn<(handler: () => void) => void>()
    const pending = new Promise<void>(() => {})
    function ScopedEventProbe({
      owner,
      value,
      suspend,
    }: {
      owner: string
      value: string
      suspend?: boolean
    }) {
      const event = useStableEvent(() => onCall(owner, value), owner)
      useLayoutEffect(() => onCommit(event), [event, value])
      if (suspend) throw pending
      return null
    }
    const probe = (owner: string, value: string, suspend = false) => (
      <StrictMode>
        <Suspense fallback={<span>suspended</span>}>
          <ScopedEventProbe owner={owner} value={value} suspend={suspend} />
        </Suspense>
      </StrictMode>
    )
    const latest = () => onCommit.mock.lastCall![0]
    const view = render(probe('first', 'initial'))
    const first = latest()
    view.rerender(probe('first', 'updated'))
    expect(latest()).toBe(first)

    view.rerender(probe('second', 'uncommitted', true))
    expect(screen.getByText('suspended')).toBeVisible()
    first()
    expect(onCall).toHaveBeenLastCalledWith('first', 'updated')

    view.rerender(probe('second', 'committed'))
    const second = latest()
    expect(second).not.toBe(first)
    second()
    expect(onCall).toHaveBeenLastCalledWith('second', 'committed')
    first()
    expect(onCall).toHaveBeenLastCalledWith('first', 'updated')

    view.rerender(probe('first', 'returned'))
    expect(latest()).not.toBe(first)
    latest()()
    expect(onCall).toHaveBeenLastCalledWith('first', 'returned')
    first()
    expect(onCall).toHaveBeenLastCalledWith('first', 'updated')
  })
})
