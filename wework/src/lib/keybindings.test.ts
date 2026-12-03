import { describe, expect, test, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useDesktopSidebarToggleRequest } from '@/components/layout/useDesktopSidebarCollapsed'
import {
  dispatchToggleSidebarShortcut,
  keybindingFromKeyboardEvent,
  normalizeKeybinding,
} from './keybindings'

function keyboardEvent(overrides: Partial<KeyboardEvent>): KeyboardEvent {
  return {
    key: '',
    code: '',
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    ...overrides,
  } as KeyboardEvent
}

describe('keybindingFromKeyboardEvent', () => {
  test('records shifted shortcuts from physical keys for native accelerators', () => {
    const event = keyboardEvent({
      key: '@',
      code: 'Digit2',
      metaKey: true,
      shiftKey: true,
    })

    expect(normalizeKeybinding(keybindingFromKeyboardEvent(event, true))).toBe('Shift+Command+2')
  })
})

test('the sidebar shortcut activates the visible tab control even with a custom test id', () => {
  const fixture = document.createElement('div')
  fixture.innerHTML = `
    <section inert><button data-sidebar-toggle data-testid="collapse-sidebar-button"></button></section>
    <section><button data-sidebar-toggle data-testid="auxiliary-expand-sidebar-button"></button></section>
  `
  document.body.append(fixture)
  const [hidden, active] = fixture.querySelectorAll('button')
  const hiddenClick = vi.fn()
  const activeClick = vi.fn()
  hidden.addEventListener('click', hiddenClick)
  active.addEventListener('click', activeClick)
  vi.spyOn(hidden, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList)
  vi.spyOn(active, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList)
  try {
    dispatchToggleSidebarShortcut()
    expect(activeClick).toHaveBeenCalledOnce()
    expect(hiddenClick).not.toHaveBeenCalled()
  } finally {
    fixture.remove()
  }
})

test('the sidebar shortcut works on an active surface without a toggle button', () => {
  const toggle = vi.fn()
  const view = renderHook(() => useDesktopSidebarToggleRequest(toggle))
  try {
    dispatchToggleSidebarShortcut()
    expect(toggle).toHaveBeenCalledOnce()
  } finally {
    view.unmount()
  }
})
