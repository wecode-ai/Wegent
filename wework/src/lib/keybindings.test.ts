import { describe, expect, test, vi } from 'vitest'
import { act, fireEvent, render, renderHook } from '@testing-library/react'
import { createElement } from 'react'
import * as desktopHost from '@/api/dsh/desktopHost'
import { useConversationFind } from '@/components/chat/useConversationFind'
import { deviceSurfaceExtension } from '@extensions/device-surface'
import { WorkspaceBrowserTabPanel } from '@/components/layout/workspace-panels/WorkspaceBrowserPanel'
import * as browser from './embedded-browser'
import { getPlatform } from './platform'
import { useDesktopSidebarToggleRequest } from '@/components/layout/useDesktopSidebarCollapsed'
import {
  createKeybindingMatcher,
  createNativePanelShortcutSync,
  dispatchToggleSidebarShortcut,
  keybindingFromKeyboardEvent,
  normalizeKeybinding,
  OPEN_TERMINAL_COMMAND,
  shouldIgnoreWorkbenchShortcut,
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

test('matches keycap symbols and aliases as whole keys, independently of modifier order', () => {
  for (const query of ['⌘', 'Cmd', 'Command', '⌘K', 'cmd + k']) {
    expect(createKeybindingMatcher(query)('Command+K')).toBe(true)
  }
  expect(createKeybindingMatcher('⌘K')('Command+Backspace')).toBe(false)
  expect(createKeybindingMatcher('⌘K')(null)).toBe(false)
  expect(createKeybindingMatcher('⌘'.repeat(100000))('Command+K')).toBe(false)
  expect(createKeybindingMatcher('shift ctrl m')('Control+Shift+M')).toBe(true)
  expect(createKeybindingMatcher('⌥⇧↵')('Alt+Shift+Enter')).toBe(true)
  expect(createKeybindingMatcher('Cmd++')('Command+Plus')).toBe(true)
  expect(createKeybindingMatcher('⌘−')('Command+Minus')).toBe(true)
})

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
  const browserFindBar = document.createElement('div')
  browserFindBar.dataset.testid = 'workspace-browser-find-bar'
  const browserFindInput = browserFindBar.appendChild(document.createElement('input'))
  const conversationFindBar = document.createElement('div')
  conversationFindBar.dataset.testid = 'conversation-find-bar'
  const conversationFindInput = conversationFindBar.appendChild(document.createElement('input'))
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
      shouldIgnoreWorkbenchShortcut(
        keyboardEvent({ target: browserFindInput, metaKey: true }),
        command
      )
    ).toBe(false)
    expect(
      shouldIgnoreWorkbenchShortcut(
        keyboardEvent({ target: conversationFindInput, metaKey: true }),
        command
      )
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

test('browser find releases shortcuts on internal pages and discards late replies', async () => {
  const page = 'https://example.test/page'
  const internal = 'https://example.test/internal'
  const label = 'browser-tab'
  let url = page
  // The public build has no internal device surface.
  vi.spyOn(deviceSurfaceExtension, 'isInternalPageUrl').mockImplementation(
    value => value === internal
  )
  // Profile and extension listeners outlive the panel. Keep their host socket out of jsdom.
  vi.spyOn(desktopHost, 'subscribeDesktopHostEvents').mockReturnValue(() => {})
  vi.spyOn(browser, 'canUseEmbeddedBrowser').mockReturnValue(true)
  vi.spyOn(browser, 'setEmbeddedBrowserViewportObservers').mockResolvedValue()
  vi.spyOn(browser, 'setEmbeddedBrowserBounds').mockResolvedValue()
  vi.spyOn(browser, 'navigateEmbeddedBrowser').mockImplementation(async next => {
    url = next
  })
  vi.spyOn(browser, 'readEmbeddedBrowserPageState').mockImplementation(async () => ({
    nativeLabel: label,
    title: null,
    url,
    isLoading: false,
  }))
  const syncFind = vi.spyOn(browser, 'setEmbeddedBrowserFindOpen').mockResolvedValue()
  const evaluate = vi.spyOn(browser, 'evalEmbeddedBrowserJson').mockResolvedValue(null)
  const panel = (expanded: boolean) =>
    createElement(WorkspaceBrowserTabPanel, {
      active: true,
      expanded,
      label,
      transferFromLabel: 'previous-tab',
      transferredUrl: page,
      transferredNativeLabel: label,
    })
  const view = render(panel(true))
  const conversation = renderHook(() =>
    useConversationFind({ conversationKey: 'chat', messages: [], loading: false }, true)
  )
  const find = (target: HTMLElement | Window = window) =>
    fireEvent.keyDown(target, {
      key: 'f',
      ...(getPlatform() === 'mac' ? { metaKey: true } : { ctrlKey: true }),
    })
  const navigate = async (target: string) => {
    const address = view.getByTestId('workspace-browser-url-input') as HTMLInputElement
    fireEvent.change(address, { target: { value: target } })
    await act(async () => {
      fireEvent.submit(address.form!)
    })
    expect(url).toBe(target)
  }
  const outside = document.body.appendChild(document.createElement('textarea'))
  const selection = Promise.withResolvers<string>()
  const step = Promise.withResolvers<unknown>()
  try {
    evaluate.mockReturnValueOnce(selection.promise)
    await act(async () => {
      expect(find()).toBe(false)
      // The debounced search can use the same evaluator while act flushes updates.
      expect(evaluate.mock.results.at(-1)?.value).toBe(selection.promise)
    })
    for (let cycle = 0; cycle < 2; cycle++) {
      expect(syncFind).toHaveBeenLastCalledWith(true, label, true)
      const input = view.getByTestId('workspace-browser-find-input')
      expect(input).toHaveValue('')
      fireEvent.change(input, { target: { value: 'query' } })
      const next = {
        key: 'g',
        ...(getPlatform() === 'mac' ? { metaKey: true } : { ctrlKey: true }),
      }
      outside.focus()
      expect(fireEvent.keyDown(outside, next)).toBe(true)
      expect(fireEvent.keyDown(outside, { key: 'F3' })).toBe(true)
      input.focus()
      if (cycle === 1) {
        evaluate.mockReturnValueOnce(step.promise)
        expect(fireEvent.keyDown(input, next)).toBe(false)
        expect(evaluate.mock.results.at(-1)?.value).toBe(step.promise)
      }
      await navigate(internal)
      expect(view.queryByTestId('workspace-browser-find-bar')).toBeNull()
      expect(syncFind).toHaveBeenLastCalledWith(false, label, false)
      const address = view.getByTestId('workspace-browser-url-input')
      address.focus()
      expect(find(address)).toBe(true)
      expect(conversation.result.current.open).toBe(false)
      outside.focus()
      expect(find(outside)).toBe(false)
      expect(conversation.result.current.open).toBe(true)
      address.focus()
      expect(fireEvent.keyDown(address, next)).toBe(true)
      expect(fireEvent.keyDown(address, { key: 'Escape' })).toBe(true)
      expect(conversation.result.current.open).toBe(true)
      await navigate(page)
      expect(syncFind).toHaveBeenLastCalledWith(false, label, true)
      expect(view.queryByTestId('workspace-browser-find-bar')).toBeNull()
      expect(find()).toBe(false)
      await act(async () => {
        if (cycle === 0) selection.resolve('old selection')
        else step.resolve({ query: 'query', matches: 5, active: 1 })
      })
    }
    const current = view.getByTestId('workspace-browser-find-input')
    expect(current).toHaveValue('')
    fireEvent.change(current, { target: { value: 'new' } })
    expect(view.getByTestId('workspace-browser-find-next-button')).toBeDisabled()

    // A guest pointer event can precede the host's focus notification.
    view.rerender(panel(false))
    outside.focus()
    fireEvent.pointerDown(current)
    expect(document.activeElement).toBe(outside)
    expect(find(outside)).toBe(false)
    expect(conversation.result.current.open).toBe(true)
    expect(view.queryByTestId('workspace-browser-find-bar')).toBeNull()
  } finally {
    conversation.unmount()
    outside.remove()
    selection.resolve('')
    step.resolve(null)
    await act(async () => {
      view.unmount()
    })
    vi.restoreAllMocks()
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
