import { useRef } from 'react'
import { DialogSurface } from '../controls/DialogSurface'
// @vitest-environment jsdom
import { act, useState } from 'react'
import { setupTestRoot, queryByTestId } from '../test/setupTestRoot'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TemplateDialog } from './TemplateDialog'

const closeProject = vi.fn()

function Harness({ busy = false }: { busy?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  return (
    <DialogSurface onClose={closeProject} render={<div ref={ref} aria-label="Create project" />}>
      <input defaultValue="Keep my project draft" data-testid="project-draft" />
      <button data-testid="preview-template" onClick={() => setOpen(true)}>
        Preview
      </button>
      {open && (
        <TemplateDialog
          title="Preview template"
          closeLabel="Close"
          busy={busy}
          onClose={() => setOpen(false)}
        >
          <p>Template content</p>
        </TemplateDialog>
      )}
    </DialogSurface>
  )
}

beforeEach(() => {
  closeProject.mockClear()
})
afterEach(() => {
  vi.restoreAllMocks()
})

const view = setupTestRoot()

it.each([false, true])('handles Escape only in the top template modal, busy=%s', async busy => {
  await view.render(<Harness busy={busy} />)
  const trigger = view.queryByTestId<HTMLButtonElement>('preview-template')!
  trigger.focus()
  await act(async () => trigger.click())
  const dialog = queryByTestId('collaboration-template-dialog')!
  await act(async () =>
    dialog.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      })
    )
  )
  expect(closeProject).not.toHaveBeenCalled()
  expect((view.queryByTestId('project-draft') as HTMLInputElement).value).toBe(
    'Keep my project draft'
  )
  expect(Boolean(queryByTestId('collaboration-template-dialog'))).toBe(busy)
  if (!busy) {
    expect(document.activeElement).toBe(trigger)
    await act(async () =>
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        })
      )
    )
    expect(closeProject).toHaveBeenCalledOnce()
  }
})
