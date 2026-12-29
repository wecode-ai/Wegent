import { useRef } from 'react'
import { DialogSurface } from '../controls/DialogSurface'
// @vitest-environment jsdom
import { Bot } from 'lucide-react'
import { act } from 'react'
import { setupTestRoot } from '../test/setupTestRoot'
import { expect, it, vi } from 'vitest'
import { createCollaborationTranslator } from '../i18n'
import { AutomaticProcessingTargetPicker } from './AutomaticProcessingTargetPicker'

const view = setupTestRoot()

it('navigates multiple options, contains Escape in the picker and restores its trigger', async () => {
  const select = vi.fn()
  const closeDialog = vi.fn()
  function Dialog() {
    const ref = useRef<HTMLDivElement>(null)
    return (
      <DialogSurface onClose={closeDialog} render={<div role="dialog" ref={ref} />}>
        <AutomaticProcessingTargetPicker
          kindLabel="Agent"
          icon={Bot}
          options={[
            { targetKind: 'agent', targetId: 'a', name: 'Alpha' },
            { targetKind: 'collaboration_group', targetId: 'b', name: 'Beta' },
          ]}
          selectedId="agent:a"
          selectedName="Alpha"
          onSelect={select}
          translate={createCollaborationTranslator('en')}
        />
      </DialogSurface>
    )
  }
  await act(async () => view.root.render(<Dialog />))
  const trigger = view.container.querySelector<HTMLButtonElement>(
    '[data-testid="automatic-processing-target"]'
  )!
  const option = (id: string) =>
    view.container.querySelector<HTMLButtonElement>(
      `[data-testid="automatic-processing-target-option-${id === 'a' ? 'agent' : 'collaboration_group'}-${id}"]`
    )!
  const key = async (value: string) =>
    act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: value,
          bubbles: true,
          cancelable: true,
        })
      )
    })
  await act(async () => trigger.click())
  const input = view.container.querySelector('input')!
  const highlighted = (id: string) => {
    expect(document.activeElement).toBe(input)
    expect(input.getAttribute('aria-activedescendant')).toBe(option(id).id)
  }
  expect(document.activeElement).toBe(input)
  await key('ArrowDown')
  highlighted('a')
  await key('ArrowDown')
  highlighted('b')
  expect(option('b').tabIndex).toBe(-1)
  expect(option('a').tabIndex).toBe(-1)
  await key('Home')
  highlighted('b')
  await key('End')
  highlighted('b')
  await key('ArrowUp')
  highlighted('a')
  expect(select).not.toHaveBeenCalled()
  await key('Escape')
  expect(view.container.querySelector('[role="listbox"]')).toBeNull()
  expect(document.activeElement).toBe(trigger)
  expect(closeDialog).not.toHaveBeenCalled()
  await act(async () => trigger.click())
  await act(async () => option('b').click())
  expect(select).toHaveBeenCalledExactlyOnceWith('collaboration_group:b')
  expect(document.activeElement).toBe(trigger)
  await key('Escape')
  expect(closeDialog).toHaveBeenCalledOnce()
})
