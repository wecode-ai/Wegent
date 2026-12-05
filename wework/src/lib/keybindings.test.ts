import { describe, expect, test, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useDesktopSidebarToggleRequest } from '@/components/layout/useDesktopSidebarCollapsed'
import {
  createNativePanelShortcutSync,
  dispatchToggleModelSelectorShortcut,
  dispatchToggleSidebarShortcut,
  keybindingFromKeyboardEvent,
  normalizeKeybinding,
  OPEN_TERMINAL_COMMAND,
  shouldIgnoreWorkbenchShortcut,
  TOGGLE_MODEL_SELECTOR_COMMAND,
  TOGGLE_SIDEBAR_COMMAND,
  TOGGLE_SIDE_PANEL_COMMAND,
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

test.each([false, true])(
  'coalesces A → B → A during native synchronization (first write fails: %s)',
  async fail => {
    const writes: Array<string | null> = []
    let completeFirst!: () => void
    let rejectFirst!: (error: Error) => void
    const firstWrite = new Promise<void>((resolve, reject) => {
      completeFirst = resolve
      rejectFirst = reject
    })
    const onError = vi.fn()
    const sync = createNativePanelShortcutSync(key => {
      writes.push(key)
      return writes.length === 1 ? firstWrite : Promise.resolve()
    }, onError)
    const first = sync.update('Command+A')
    void sync.update('Command+B')
    void sync.update('Command+A')
    if (fail) rejectFirst(new Error('First write failed'))
    else completeFirst()
    await first
    expect(writes).toEqual(fail ? ['Command+A', 'Command+A'] : ['Command+A'])
    expect(onError).toHaveBeenCalledTimes(fail ? 1 : 0)
  }
)

test('reset discards native shortcut updates that have not started', async () => {
  let completeFirst!: () => void
  const firstWrite = new Promise<void>(resolve => {
    completeFirst = resolve
  })
  const write = vi.fn(() => firstWrite)
  const sync = createNativePanelShortcutSync(write, vi.fn())
  const first = sync.update('Command+A')
  void sync.update('Command+B')
  sync.reset()
  completeFirst()
  await first
  expect(write).toHaveBeenCalledExactlyOnceWith('Command+A')
})

test('panel shortcuts remain available in browser chrome while text editing keeps its keys', () => {
  const browser = document.createElement('div')
  browser.dataset.testid = 'workspace-browser-panel'
  const address = browser.appendChild(document.createElement('input'))
  const editor = document.createElement('textarea')
  for (const command of [
    OPEN_TERMINAL_COMMAND,
    TOGGLE_SIDEBAR_COMMAND,
    TOGGLE_SIDE_PANEL_COMMAND,
  ]) {
    expect(
      shouldIgnoreWorkbenchShortcut(keyboardEvent({ target: address, metaKey: true }), command)
    ).toBe(false)
    expect(
      shouldIgnoreWorkbenchShortcut(keyboardEvent({ target: editor, metaKey: true }), command)
    ).toBe(true)
    expect(
      shouldIgnoreWorkbenchShortcut(keyboardEvent({ target: address, altKey: true }), command)
    ).toBe(true)
    expect(
      shouldIgnoreWorkbenchShortcut(
        keyboardEvent({ target: address, metaKey: true, isComposing: true }),
        command
      )
    ).toBe(true)
  }
})

test('the model shortcut selects the focused composer and closes its portaled picker', () => {
  const fixture = document.createElement('div')
  fixture.innerHTML = `
    <section data-active-workbench-pane="true">
      <div data-testid="project-chat-composer"><button data-testid="model-selector-button"></button></div>
      <div data-testid="project-chat-composer"><textarea></textarea><button data-testid="model-selector-button"></button></div>
    </section>
    <div id="side-model-picker" data-model-selector-layer="true"><input></div>
  `
  document.body.append(fixture)
  const [main, side] = fixture.querySelectorAll('button')
  const mainClick = vi.fn()
  const sideClick = vi.fn()
  main.addEventListener('click', mainClick)
  side.addEventListener('click', sideClick)
  try {
    fixture.querySelector('textarea')!.focus()
    dispatchToggleModelSelectorShortcut()
    expect(sideClick).toHaveBeenCalledOnce()
    expect(mainClick).not.toHaveBeenCalled()
    side.setAttribute('aria-controls', 'side-model-picker')
    const pickerInput = fixture.querySelector('input')!
    pickerInput.focus()
    expect(
      shouldIgnoreWorkbenchShortcut(
        keyboardEvent({ target: pickerInput, ctrlKey: true, shiftKey: true }),
        TOGGLE_MODEL_SELECTOR_COMMAND
      )
    ).toBe(false)
    dispatchToggleModelSelectorShortcut()
    expect(sideClick).toHaveBeenCalledTimes(2)
    expect(mainClick).not.toHaveBeenCalled()
  } finally {
    fixture.remove()
  }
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
