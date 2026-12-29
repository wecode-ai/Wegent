import { EventEmitter } from 'node:events'
import { describe, expect, test, vi } from 'vitest'
import { recoverExternallyRevealedWindow } from './window-external-reveal.js'

function createWindow() {
  const hooks = new Map<number, () => void>()
  const window = Object.assign(new EventEmitter(), {
    visible: true,
    destroyed: false,
    hookWindowMessage: (message: number, callback: () => void) => void hooks.set(message, callback),
    unhookWindowMessage: (message: number) => void hooks.delete(message),
    isWindowMessageHooked: (message: number) => hooks.has(message),
    isDestroyed: () => window.destroyed,
    isVisible: () => window.visible,
    showInactive: vi.fn(() => {
      window.visible = true
      window.emit('show')
    }),
  })
  return {
    window,
    hooks,
    hide: () => {
      window.visible = false
      window.emit('hide')
    },
    nativeChange: () => hooks.forEach(hook => hook()),
  }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

describe('recoverExternallyRevealedWindow', () => {
  test('replays a reveal made by another program exactly once', async () => {
    const { window, hooks, hide, nativeChange } = createWindow()
    recoverExternallyRevealedWindow(window, 'win32')
    hide()
    window.visible = true
    nativeChange()
    nativeChange()
    await settle()
    expect(window.showInactive).toHaveBeenCalledOnce()
    expect(hooks.size).toBe(0)
  })

  test('leaves a window that is still hidden alone', async () => {
    const { window, hide, nativeChange } = createWindow()
    recoverExternallyRevealedWindow(window, 'win32')
    hide()
    nativeChange()
    await settle()
    expect(window.showInactive).not.toHaveBeenCalled()
  })

  test("does not repeat Wework's own show", async () => {
    const { window, hide, nativeChange } = createWindow()
    recoverExternallyRevealedWindow(window, 'win32')
    hide()
    nativeChange()
    window.showInactive()
    await settle()
    expect(window.showInactive).toHaveBeenCalledOnce()
  })

  test('ignores a window destroyed before recovery and other platforms', async () => {
    const closed = createWindow()
    recoverExternallyRevealedWindow(closed.window, 'win32')
    closed.hide()
    closed.window.visible = true
    closed.nativeChange()
    closed.window.destroyed = true
    const mac = createWindow()
    recoverExternallyRevealedWindow(mac.window, 'darwin')
    mac.hide()
    await settle()
    expect(closed.window.showInactive).not.toHaveBeenCalled()
    expect(mac.hooks.size).toBe(0)
  })
})
