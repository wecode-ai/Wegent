/**
 * Recovers a window that another program reveals after Wework hid it.
 *
 * Electron only tells Chromium a window is visible again when Wework calls
 * `show()`. If a taskbar helper, window manager, or automation tool reveals
 * the hidden window natively instead, the window is on screen and focused but
 * its page stays `hidden` and receives no mouse or wheel input. Switching away
 * and back does not fix it, so replay the reveal through Electron,
 * without taking focus from whichever window has it.
 */

const WM_WINDOWPOSCHANGED = 0x0047

export interface ExternallyRevealableWindow {
  hookWindowMessage(message: number, callback: () => void): void
  isDestroyed(): boolean
  isVisible(): boolean
  isWindowMessageHooked(message: number): boolean
  on(event: 'hide' | 'show', listener: () => void): unknown
  showInactive(): void
  unhookWindowMessage(message: number): void
}

export function recoverExternallyRevealedWindow(
  window: ExternallyRevealableWindow,
  platform: NodeJS.Platform
): void {
  if (platform !== 'win32') return
  const stopWatching = () => {
    if (window.isWindowMessageHooked(WM_WINDOWPOSCHANGED)) {
      window.unhookWindowMessage(WM_WINDOWPOSCHANGED)
    }
  }
  const recover = () => {
    // Wework's own calls emit `show` synchronously, which already stopped the watch.
    if (window.isDestroyed() || !window.isWindowMessageHooked(WM_WINDOWPOSCHANGED)) return
    if (!window.isVisible()) return
    stopWatching()
    window.showInactive()
  }
  window.on('show', stopWatching)
  window.on('hide', () => {
    stopWatching()
    window.hookWindowMessage(WM_WINDOWPOSCHANGED, () => setImmediate(recover))
  })
}
