import { act, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { expect, test, vi } from 'vitest'
import { TextInputDialog } from '@wegent/collaboration/controls/TextInputDialog'
import { HoverCard } from './hover-card'

function Host() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <HoverCard testId="preview" content="Preview" interactive>
        <button onClick={() => setOpen(true)}>Edit</button>
      </HoverCard>
      <TextInputDialog
        open={open}
        inputTestId="field"
        confirmTestId="save"
        title="Edit"
        label="Name"
        initialValue="Item"
        cancelLabel="Cancel"
        confirmLabel="Save"
        failedLabel="Failed"
        onClose={() => setOpen(false)}
        onSubmit={() => {}}
      />
    </>
  )
}

// Cover both sides of the first paint, when the SDK applies inert to the background.
test.each([0, 449])('pending hover at %i ms leaves Escape to the dialog', async elapsed => {
  vi.useFakeTimers()
  try {
    render(<Host />)
    const button = screen.getByText('Edit')
    const hover = () => {
      fireEvent.pointerOver(button, { pointerType: 'mouse' })
      fireEvent.pointerEnter(screen.getByTestId('preview-trigger'), { pointerType: 'mouse' })
      fireEvent.pointerMove(button, { pointerType: 'mouse' })
    }
    hover()
    await act(async () => vi.advanceTimersByTimeAsync(elapsed))
    fireEvent.click(button)
    await act(async () => vi.advanceTimersByTimeAsync(600))
    const field = screen.getByTestId('field')
    expect(field).toHaveFocus()
    expect(button.closest('[inert]')).not.toBeNull()
    expect(screen.queryByTestId('preview')).toBeNull()
    fireEvent.keyDown(field, { key: 'Escape', code: 'Escape', keyCode: 27 })
    await act(async () => vi.runAllTicks())
    expect(screen.queryByTestId('field')).toBeNull()
    hover()
    await act(async () => vi.advanceTimersByTimeAsync(600))
    expect(screen.getByTestId('preview')).toBeInTheDocument()
  } finally {
    vi.useRealTimers()
  }
})
