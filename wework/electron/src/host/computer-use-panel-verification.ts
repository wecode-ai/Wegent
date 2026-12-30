import type { BrowserWindow } from 'electron'
import { HostCapabilityError } from './capability-router.js'
import { hostWindowTarget } from './computer-use-delivery.js'
import { withDebuggerSession } from './debugger-session.js'

/** Never expose the preview pixels, window title or arbitrary selectors to the test client. */
export async function verifyComputerUsePanel(
  main: BrowserWindow,
  panel: BrowserWindow | null,
  action: string
) {
  if (!process.env.WEWORK_E2E_CONTROL_URL?.trim() || process.env.VITE_WEWORK_E2E !== 'true') {
    throw new HostCapabilityError('e2e_control_required', 'An isolated E2E controller is required')
  }
  if (action === 'target') {
    const target = hostWindowTarget(main.getMediaSourceId())
    if (!target) {
      throw new HostCapabilityError('e2e_view_unavailable', 'Missing workbench window ID')
    }
    return target
  }
  if (
    action !== 'inspect' &&
    action !== 'toggle' &&
    action !== 'take-over' &&
    action !== 'inspect-guide' &&
    action !== 'select-guide-step' &&
    action !== 'close-guide'
  ) {
    throw new HostCapabilityError('invalid_params', 'Unsupported computer use panel action')
  }
  if (!panel || panel.isDestroyed() || !panel.isVisible()) {
    if (action === 'inspect' || action === 'inspect-guide') return { visible: false }
    throw new HostCapabilityError('e2e_view_unavailable', 'Computer use panel is not visible')
  }

  const contents = panel.webContents
  if (action === 'inspect-guide') {
    const state = await contents.executeJavaScript(`(() => {
      const guide = document.querySelector('[data-testid="computer-use-guide"]')
      const row = document.querySelector('[data-testid="computer-use-guide-drag"]')
      const icon = document.querySelector('[data-testid="computer-use-guide-icon"]')
      const done = document.querySelector('[data-testid="computer-use-guide-done"]')
      const steps = Array.from(guide.querySelectorAll('[data-step]')).filter(step => step.checkVisibility())
      const clickable = button => {
        if (!(button instanceof HTMLButtonElement) || !button.checkVisibility() || button.disabled)
          return false
        const rect = button.getBoundingClientRect()
        return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
      }
      return {
        permission: guide?.dataset.permission,
        stepCount: steps.length,
        highlighted: steps.find(step => step.getAttribute('aria-current') === 'step')?.dataset.step,
        draggable: row?.draggable && row.checkVisibility() && icon?.naturalWidth > 0,
        canReveal: clickable(row) && !!row.querySelector('#reveal')?.innerText.trim(),
        canCopyPath: clickable(document.querySelector('[data-testid="computer-use-guide-copy-path"]')),
        canFinish: clickable(done),
        granted: guide?.dataset.granted === 'true',
        fits: document.documentElement.scrollHeight <= innerHeight && document.documentElement.scrollWidth <= innerWidth,
      }
    })()`)
    return { ...state, visible: panel.isVisible(), focused: panel.isFocused() }
  }
  if (action === 'inspect') {
    const state = await contents.executeJavaScript(`(() => {
      const image = document.querySelector('[data-testid="computer-use-panel-image"]')
      const toggle = document.querySelector('[data-testid="computer-use-panel-toggle"]')
      return {
        expanded: toggle.getAttribute('aria-expanded') === 'true',
        hasImage: image.checkVisibility() && image.complete && image.naturalWidth > 0,
        hasSource: image.hasAttribute('src'),
        activeObservation: document.getElementById('status').textContent.includes('verify_state'),
      }
    })()`)
    return {
      ...state,
      visible: panel.isVisible(),
      focused: panel.isFocused(),
      height: panel.getBounds().height,
    }
  }

  // sendInputEvent needs focus. Deliver a trusted click to this non-activating window only.
  const buttonId =
    action === 'close-guide'
      ? 'computer-use-guide-close'
      : action === 'select-guide-step'
        ? 'computer-use-guide-step-1'
        : `computer-use-panel-${action}`
  const position = await contents.executeJavaScript(`(() => {
    const button = document.querySelector('[data-testid="${buttonId}"]')
    if (!button?.checkVisibility() || button.disabled) return null
    const bounds = button.getBoundingClientRect()
    const x = bounds.x + bounds.width / 2
    const y = bounds.y + bounds.height / 2
    return button.contains(document.elementFromPoint(x, y)) ? { x, y } : null
  })()`)
  if (!position)
    throw new HostCapabilityError('e2e_view_unavailable', 'Panel action is not visible')
  await withDebuggerSession(contents, async session => {
    const point = { ...position, button: 'left', clickCount: 1 }
    await session.sendCommand('Input.dispatchMouseEvent', { ...point, type: 'mousePressed' })
    try {
      await session.sendCommand('Input.dispatchMouseEvent', { ...point, type: 'mouseReleased' })
    } catch (error) {
      // Closing either panel destroys the target. The caller asserts the resulting state.
      if ((action !== 'take-over' && action !== 'close-guide') || !contents.isDestroyed())
        throw error
    }
  })
  return { action }
}
