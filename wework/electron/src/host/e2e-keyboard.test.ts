import type { WebContents } from 'electron'
import { describe, expect, test, vi } from 'vitest'
import { sendE2EKey, sendE2EText } from './e2e-keyboard.js'

const environment = {
  WEWORK_E2E_CONTROL_URL: 'http://127.0.0.1:1234',
  VITE_WEWORK_E2E: 'true',
}

function fixture() {
  let focused = false
  const view = {
    isDestroyed: () => false,
    isFocused: vi.fn(() => focused),
    focus: vi.fn(() => {
      focused = true
    }),
    insertText: vi.fn(),
    sendInputEvent: vi.fn(),
  }
  return { view, contents: view as unknown as WebContents, focusWindow: vi.fn() }
}

describe('isolated native keyboard verification', () => {
  test.each(['key', 'text'])('preserves an already focused editor for %s input', async kind => {
    const { view, contents, focusWindow } = fixture()
    view.isFocused.mockReturnValue(true)

    if (kind === 'key') await sendE2EKey(contents, 'Meta+Shift+B', focusWindow, environment)
    else await sendE2EText(contents, 'editor text', focusWindow, environment)

    expect(focusWindow).not.toHaveBeenCalled()
    expect(view.focus).not.toHaveBeenCalled()
    if (kind === 'key') {
      expect(view.sendInputEvent.mock.calls).toEqual([
        [{ type: 'keyDown', keyCode: 'B', modifiers: ['meta', 'shift'] }],
        [{ type: 'keyUp', keyCode: 'B', modifiers: ['meta', 'shift'] }],
      ])
    } else expect(view.insertText).toHaveBeenCalledWith('editor text')
  })

  test('waits for window activation before sending native input', async () => {
    const { view, contents } = fixture()
    let activate!: () => void
    const activated = new Promise<void>(resolve => {
      activate = resolve
    })
    const input = sendE2EKey(contents, 'Enter', () => activated, environment)
    expect(view.sendInputEvent).not.toHaveBeenCalled()
    activate()
    await input
    expect(view.sendInputEvent.mock.calls).toEqual([
      [{ type: 'keyDown', keyCode: 'Enter', modifiers: [] }],
      [{ type: 'char', keyCode: '\r', modifiers: [] }],
      [{ type: 'keyUp', keyCode: 'Enter', modifiers: [] }],
    ])
  })

  test('waits for asynchronous WebContents focus before sending native input', async () => {
    let focused = false
    const listeners = new Map<string, Set<() => void>>()
    const view = {
      isDestroyed: () => false,
      isFocused: vi.fn(() => focused),
      focus: vi.fn(),
      insertText: vi.fn(),
      sendInputEvent: vi.fn(),
      on: vi.fn((event: string, listener: () => void) => {
        const set = listeners.get(event) ?? new Set()
        set.add(listener)
        listeners.set(event, set)
      }),
      off: vi.fn((event: string, listener: () => void) => {
        listeners.get(event)?.delete(listener)
      }),
    }
    const input = sendE2EKey(view as unknown as WebContents, 'Control+F', vi.fn(), environment)
    await vi.waitFor(() => expect(view.focus).toHaveBeenCalledOnce())
    expect(view.sendInputEvent).not.toHaveBeenCalled()
    focused = true
    for (const listener of [...(listeners.get('focus') ?? [])]) listener()
    await input
    expect(view.sendInputEvent.mock.calls).toEqual([
      [{ type: 'keyDown', keyCode: 'F', modifiers: ['control'] }],
      [{ type: 'keyUp', keyCode: 'F', modifiers: ['control'] }],
    ])
    expect(listeners.get('focus')?.size ?? 0).toBe(0)
    expect(listeners.get('destroyed')?.size ?? 0).toBe(0)
  })

  test('rejects when WebContents does not acquire focus before timeout', async () => {
    vi.useFakeTimers()
    try {
      const listeners = new Map<string, Set<() => void>>()
      const view = {
        isDestroyed: () => false,
        isFocused: vi.fn(() => false),
        focus: vi.fn(),
        insertText: vi.fn(),
        sendInputEvent: vi.fn(),
        on: vi.fn((event: string, listener: () => void) => {
          const set = listeners.get(event) ?? new Set()
          set.add(listener)
          listeners.set(event, set)
        }),
        off: vi.fn((event: string, listener: () => void) => {
          listeners.get(event)?.delete(listener)
        }),
      }
      const input = sendE2EKey(view as unknown as WebContents, 'Control+F', vi.fn(), environment)
      const rejection = expect(input).rejects.toThrow(
        'Verification view did not acquire focus within 2000ms'
      )
      await vi.advanceTimersByTimeAsync(2000)
      await rejection
      expect(view.sendInputEvent).not.toHaveBeenCalled()
      expect(listeners.get('focus')?.size ?? 0).toBe(0)
      expect(listeners.get('destroyed')?.size ?? 0).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  test('rejects when WebContents is destroyed while waiting for focus', async () => {
    let destroyed = false
    const listeners = new Map<string, Set<() => void>>()
    const view = {
      isDestroyed: () => destroyed,
      isFocused: vi.fn(() => false),
      focus: vi.fn(),
      insertText: vi.fn(),
      sendInputEvent: vi.fn(),
      on: vi.fn((event: string, listener: () => void) => {
        const set = listeners.get(event) ?? new Set()
        set.add(listener)
        listeners.set(event, set)
      }),
      off: vi.fn((event: string, listener: () => void) => {
        listeners.get(event)?.delete(listener)
      }),
    }
    const input = sendE2EKey(view as unknown as WebContents, 'Control+F', vi.fn(), environment)
    await vi.waitFor(() => expect(view.focus).toHaveBeenCalledOnce())
    destroyed = true
    for (const listener of [...(listeners.get('destroyed') ?? [])]) listener()
    await expect(input).rejects.toThrow('Verification view is unavailable')
    expect(view.sendInputEvent).not.toHaveBeenCalled()
    expect(listeners.get('focus')?.size ?? 0).toBe(0)
    expect(listeners.get('destroyed')?.size ?? 0).toBe(0)
  })

  test('sends native find navigation shortcuts including F3', async () => {
    const { view, contents, focusWindow } = fixture()
    await sendE2EKey(contents, 'Meta+Shift+G', focusWindow, environment)
    await sendE2EKey(contents, 'F3', focusWindow, environment)
    await sendE2EKey(contents, 'Shift+F3', focusWindow, environment)
    expect(view.sendInputEvent.mock.calls).toEqual([
      [{ type: 'keyDown', keyCode: 'G', modifiers: ['meta', 'shift'] }],
      [{ type: 'keyUp', keyCode: 'G', modifiers: ['meta', 'shift'] }],
      [{ type: 'keyDown', keyCode: 'F3', modifiers: [] }],
      [{ type: 'keyUp', keyCode: 'F3', modifiers: [] }],
      [{ type: 'keyDown', keyCode: 'F3', modifiers: ['shift'] }],
      [{ type: 'keyUp', keyCode: 'F3', modifiers: ['shift'] }],
    ])
  })

  test('sends real shifted Tab events to the selected view', async () => {
    const { view, contents, focusWindow } = fixture()
    expect(await sendE2EKey(contents, 'Shift+Tab', focusWindow, environment)).toEqual({
      backend: 'electron-send-input-event',
      key: 'Shift+Tab',
      phase: 'press',
    })
    expect(focusWindow).toHaveBeenCalledOnce()
    expect(view.focus).toHaveBeenCalledOnce()
    expect(view.sendInputEvent.mock.calls).toEqual([
      [{ type: 'keyDown', keyCode: 'Tab', modifiers: ['shift'] }],
      [{ type: 'keyUp', keyCode: 'Tab', modifiers: ['shift'] }],
    ])
  })

  test('keeps native Space pressed until a matching key-up event', async () => {
    const { view, contents, focusWindow } = fixture()
    await sendE2EKey(contents, 'Space', focusWindow, environment, 'down')
    await sendE2EKey(contents, 'Space', focusWindow, environment, 'up')
    expect(view.sendInputEvent.mock.calls).toEqual([
      [{ type: 'keyDown', keyCode: 'Space', modifiers: [] }],
      [{ type: 'keyUp', keyCode: 'Space', modifiers: [] }],
    ])
  })

  test('sends Space as a native key sequence including its character event', async () => {
    const { view, contents, focusWindow } = fixture()
    await sendE2EKey(contents, 'Space', focusWindow, environment)
    expect(view.sendInputEvent.mock.calls.map(([event]) => event.type)).toEqual([
      'keyDown',
      'char',
      'keyUp',
    ])
  })

  test.each([
    ['Meta+A', 'A', ['meta']],
    ['Control+A', 'A', ['control']],
    ['Backspace', 'Backspace', []],
    ['Meta+z', 'Z', ['meta']],
    ['Control+z', 'Z', ['control']],
    ['Meta+Shift+z', 'Z', ['meta', 'shift']],
    ['Control+Shift+z', 'Z', ['control', 'shift']],
    ['Meta+B', 'B', ['meta']],
    ['Meta+C', 'C', ['meta']],
    ['Control+B', 'B', ['control']],
    ['Meta+Alt+B', 'B', ['meta', 'alt']],
    ['Meta+Alt+F', 'F', ['meta', 'alt']],
    ['Meta+Alt+R', 'R', ['meta', 'alt']],
    ['Meta+Alt+S', 'S', ['meta', 'alt']],
    ['Control+Alt+F', 'F', ['control', 'alt']],
    ['Control+Alt+R', 'R', ['control', 'alt']],
    ['Control+Alt+S', 'S', ['control', 'alt']],
    ['Control+Shift+M', 'M', ['control', 'shift']],
    ['Shift+PageUp', 'PageUp', ['shift']],
    ['Shift+PageDown', 'PageDown', ['shift']],
    ['Home', 'Home', []],
    ['End', 'End', []],
    ['Shift+Home', 'Home', ['shift']],
    ['Shift+End', 'End', ['shift']],
    ['Meta+W', 'W', ['meta']],
  ])('sends native shortcut %s without inserting a character', async (key, keyCode, modifiers) => {
    const { view, contents, focusWindow } = fixture()
    await sendE2EKey(contents, key as string, focusWindow, environment)
    expect(view.sendInputEvent.mock.calls).toEqual([
      [{ type: 'keyDown', keyCode, modifiers }],
      [{ type: 'keyUp', keyCode, modifiers }],
    ])
  })

  test('can send native input without re-focusing the window', async () => {
    const { view, contents, focusWindow } = fixture()
    await sendE2EKey(contents, 'Enter', focusWindow, environment, 'press', false)
    expect(focusWindow).not.toHaveBeenCalled()
    expect(view.focus).not.toHaveBeenCalled()
    expect(view.sendInputEvent.mock.calls).toEqual([
      [{ type: 'keyDown', keyCode: 'Enter', modifiers: [] }],
      [{ type: 'char', keyCode: '\r', modifiers: [] }],
      [{ type: 'keyUp', keyCode: 'Enter', modifiers: [] }],
    ])
  })

  test('inserts ordinary text through a native character event', async () => {
    const { view, contents, focusWindow } = fixture()
    await sendE2EKey(contents, 'x', focusWindow, environment)
    expect(view.sendInputEvent.mock.calls).toContainEqual([
      { type: 'char', keyCode: 'x', modifiers: [] },
    ])
  })

  test('inserts text through the focused native editor', async () => {
    const { view, contents, focusWindow } = fixture()
    await expect(sendE2EText(contents, '第一行', focusWindow, environment)).resolves.toEqual({
      backend: 'electron-insert-text',
      textLength: 3,
    })
    expect(focusWindow).toHaveBeenCalledOnce()
    expect(view.focus).toHaveBeenCalledOnce()
    expect(view.insertText).toHaveBeenCalledWith('第一行')
  })

  test('waits for native insertion and propagates its failure', async () => {
    const { view, contents, focusWindow } = fixture()
    let fail!: (error: Error) => void
    view.insertText.mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        fail = reject
      })
    )
    const settled = vi.fn()
    const insertion = sendE2EText(contents, 'text', focusWindow, environment)
    void insertion.then(settled, settled)
    await vi.waitFor(() => expect(view.insertText).toHaveBeenCalledWith('text'))
    expect(settled).not.toHaveBeenCalled()
    fail(new Error('Native insertion failed'))
    await expect(insertion).rejects.toThrow('Native insertion failed')
  })

  test.each([{}, { WEWORK_E2E_CONTROL_URL: environment.WEWORK_E2E_CONTROL_URL }])(
    'rejects input without both isolated controller signals',
    async value => {
      const { view, contents, focusWindow } = fixture()
      await expect(sendE2EKey(contents, 'Enter', focusWindow, value)).rejects.toThrow(
        'An isolated E2E controller is required'
      )
      expect(focusWindow).not.toHaveBeenCalled()
      expect(view.sendInputEvent).not.toHaveBeenCalled()
    }
  )

  test.each(['Meta+Q', 'Control+Q', 'constructor', 'text', 'Unknown+B'])(
    'rejects unsupported key %s',
    async key => {
      const { view, contents, focusWindow } = fixture()
      await expect(sendE2EKey(contents, key, focusWindow, environment)).rejects.toThrow(
        'Unsupported verification key'
      )
      expect(view.sendInputEvent).not.toHaveBeenCalled()
      expect(focusWindow).not.toHaveBeenCalled()
    }
  )
})
