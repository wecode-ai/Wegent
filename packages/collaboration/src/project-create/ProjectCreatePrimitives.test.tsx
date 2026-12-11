// @vitest-environment jsdom
import { act, cloneElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { DialogSurfaceProps } from '../controls/DialogSurface'
import { DefaultModal } from './ProjectCreatePrimitives'

const managedFocus = vi.hoisted(() => ({
  initial: undefined as DialogSurfaceProps['initialFocus'],
}))

vi.mock('../controls/DialogSurface', () => ({
  DialogSurface: ({ render, children, initialFocus }: DialogSurfaceProps) => {
    managedFocus.initial = initialFocus
    return cloneElement(render, {}, children)
  },
}))

it('treats temporary dialog focus as a fallback and remembers only actual controls', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () =>
      root.render(
        <DefaultModal title="Create project" closeLabel="Close" onClose={() => {}}>
          <input required aria-label="Name" />
          <button type="button" data-testid="secondary-action">
            Another action
          </button>
        </DefaultModal>
      )
    )
    const dialog = container.querySelector('section')!
    const name = container.querySelector('input')!
    const action = container.querySelector<HTMLButtonElement>('[data-testid="secondary-action"]')!
    const initialFocus = managedFocus.initial
    if (typeof initialFocus !== 'function') throw new Error('Expected a dialog focus request')

    dialog.focus()
    expect(document.activeElement).toBe(dialog)
    expect(initialFocus()).toBe(name)

    action.focus()
    dialog.focus()
    expect(document.activeElement).toBe(dialog)
    expect(initialFocus()).toBe(action)
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})
