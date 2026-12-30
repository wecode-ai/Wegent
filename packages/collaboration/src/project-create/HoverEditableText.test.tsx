// @vitest-environment jsdom
import { act } from 'react'
import { setupTestRoot } from '../test/setupTestRoot'
import { expect, it, vi } from 'vitest'
import { HoverEditableText } from './HoverEditableText'

const view = setupTestRoot()

it.each([
  { multiline: false, key: 'Enter' },
  { multiline: false, key: 'Escape' },
  { multiline: true, key: 'Escape' },
])(
  'restores an explicit $key exit from multiline=$multiline without leaving the dialog',
  async ({ multiline, key }) => {
    const parentKeyDown = vi.fn()
    await act(async () =>
      view.root.render(
        <section onKeyDown={parentKeyDown}>
          <HoverEditableText
            value="Draft"
            ariaLabel="Edit draft"
            multiline={multiline}
            onChange={vi.fn()}
          />
        </section>
      )
    )
    await act(async () => view.container.querySelector('button')!.click())
    const editor = view.container.querySelector('input, textarea')!
    expect(document.activeElement).toBe(editor)
    const event = new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      editor.dispatchEvent(event)
    })
    expect(event.defaultPrevented).toBe(true)
    expect(parentKeyDown).not.toHaveBeenCalled()
    expect(view.container.querySelector('input, textarea')).toBeNull()
    expect(document.activeElement).toBe(view.container.querySelector('button'))
  }
)

it('preserves multiline Enter and lets blur move focus to the next control', async () => {
  await act(async () =>
    view.root.render(
      <>
        <HoverEditableText value="Draft" ariaLabel="Edit draft" onChange={vi.fn()} />
        <button data-testid="next">Next</button>
      </>
    )
  )
  await act(async () => view.container.querySelector('button')!.click())
  const editor = view.container.querySelector('textarea')!
  const enter = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
  })
  await act(async () => {
    editor.dispatchEvent(enter)
  })
  expect(enter.defaultPrevented).toBe(false)
  expect(document.activeElement).toBe(editor)
  const next = view.container.querySelector<HTMLButtonElement>('[data-testid="next"]')!
  await act(async () => next.focus())
  expect(view.container.querySelector('textarea')).toBeNull()
  expect(document.activeElement).toBe(next)
})

it('uses a native button to activate the editable title and focuses its input', async () => {
  await act(async () =>
    view.root.render(
      <HoverEditableText
        value="Draft"
        ariaLabel="Edit draft"
        testId="group-name"
        activateOnTextClick
        multiline={false}
        onChange={vi.fn()}
      />
    )
  )
  const title = view.container.querySelector('[data-testid="group-name"]')
  expect(title).toBeInstanceOf(HTMLButtonElement)
  expect(title).toHaveProperty('type', 'button')
  await act(async () => (title as HTMLButtonElement).click())
  expect(document.activeElement).toBe(view.container.querySelector('input'))
})

it.each([false, true])(
  'keeps editing through a focusout with no destination only when the document lost focus (%s)',
  async documentFocused => {
    await act(async () =>
      view.root.render(<HoverEditableText value="Draft" ariaLabel="Edit draft" onChange={vi.fn()} />)
    )
    await act(async () => view.container.querySelector('button')!.click())
    const editor = view.container.querySelector('textarea')!
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(documentFocused)
    try {
      await act(async () => {
        editor.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
      })
      if (documentFocused) {
        expect(view.container.querySelector('textarea')).toBeNull()
      } else {
        expect(view.container.querySelector('textarea')).toBe(editor)
        expect(editor.value).toBe('Draft')
      }
    } finally {
      hasFocus.mockRestore()
    }
  }
)
