import type { KeyboardInputEvent, WebContents } from 'electron'
import { HostCapabilityError } from './capability-router.js'

const KEYS: Record<string, string> = {
  Meta: 'Meta',
  Control: 'Control',
  '1': '1',
  '9': '9',
  '[': '[',
  ']': ']',
  Tab: 'Tab',
  Enter: 'Enter',
  Backspace: 'Backspace',
  Space: 'Space',
  Escape: 'Escape',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  A: 'A',
  B: 'B',
  C: 'C',
  F: 'F',
  F3: 'F3',
  G: 'G',
  J: 'J',
  M: 'M',
  P: 'P',
  R: 'R',
  S: 'S',
  T: 'T',
  W: 'W',
  x: 'x',
  z: 'Z',
}

const MODIFIERS: Record<string, 'shift' | 'control' | 'alt' | 'meta'> = {
  Shift: 'shift',
  Control: 'control',
  Alt: 'alt',
  Meta: 'meta',
}

export type E2EKeyPhase = 'press' | 'down' | 'up'

function requireE2EControl(environment: NodeJS.ProcessEnv) {
  if (!environment.WEWORK_E2E_CONTROL_URL || environment.VITE_WEWORK_E2E !== 'true') {
    throw new HostCapabilityError('e2e_control_required', 'An isolated E2E controller is required')
  }
}

function requireAvailableContents(contents: WebContents) {
  if (contents.isDestroyed()) {
    throw new HostCapabilityError('e2e_view_unavailable', 'Verification view is unavailable')
  }
}

const FOCUS_SETTLE_TIMEOUT_MS = 2000
const FOCUS_POLL_INTERVAL_MS = 10

function requireFocusedContents(contents: WebContents) {
  requireAvailableContents(contents)
  if (!contents.isFocused()) {
    throw new HostCapabilityError(
      'e2e_focus_timeout',
      `Verification view did not acquire focus within ${FOCUS_SETTLE_TIMEOUT_MS}ms`
    )
  }
}

async function focusAndWaitForContentsFocus(contents: WebContents) {
  if (contents.isFocused()) return
  if (typeof contents.on !== 'function' || typeof contents.off !== 'function') {
    contents.focus()
    requireFocusedContents(contents)
    return
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      clearInterval(poll)
      contents.off('focus', onFocus)
      contents.off('destroyed', onDestroyed)
      if (error) reject(error)
      else resolve()
    }
    const onDestroyed = () =>
      finish(new HostCapabilityError('e2e_view_unavailable', 'Verification view is unavailable'))
    const onFocus = () => {
      if (contents.isDestroyed()) {
        onDestroyed()
        return
      }
      if (contents.isFocused()) finish()
    }
    contents.on('focus', onFocus)
    contents.on('destroyed', onDestroyed)
    const poll = setInterval(onFocus, FOCUS_POLL_INTERVAL_MS)
    const timeout = setTimeout(() => {
      if (contents.isDestroyed()) {
        onDestroyed()
        return
      }
      if (contents.isFocused()) {
        finish()
        return
      }
      finish(
        new HostCapabilityError(
          'e2e_focus_timeout',
          `Verification view did not acquire focus within ${FOCUS_SETTLE_TIMEOUT_MS}ms`
        )
      )
    }, FOCUS_SETTLE_TIMEOUT_MS)
    try {
      contents.focus()
      onFocus()
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)))
    }
  })
  requireFocusedContents(contents)
}

async function focusInputContents(contents: WebContents, focusWindow: () => void | Promise<void>) {
  // The renderer may already have focused an exact editor. Re-activating
  // its window here can replace that focus before native input is delivered.
  if (contents.isFocused()) return
  await focusWindow()
  requireAvailableContents(contents)
  await focusAndWaitForContentsFocus(contents)
}

export async function sendE2EKey(
  contents: WebContents,
  key: string,
  focusWindow: () => void | Promise<void>,
  environment: NodeJS.ProcessEnv = process.env,
  phase: E2EKeyPhase = 'press',
  focus = true
) {
  requireE2EControl(environment)
  const parts = key.split('+')
  const mainKey = parts.pop() ?? ''
  const keyCode = Object.hasOwn(KEYS, mainKey) ? KEYS[mainKey] : undefined
  if (!keyCode || parts.some(part => !Object.hasOwn(MODIFIERS, part))) {
    throw new HostCapabilityError('e2e_invalid_key', 'Unsupported verification key')
  }
  requireAvailableContents(contents)
  const modifiers: KeyboardInputEvent['modifiers'] = parts.map(part => MODIFIERS[part])
  if (phase === 'down' && Object.hasOwn(MODIFIERS, mainKey)) modifiers.push(MODIFIERS[mainKey])
  if (focus) {
    await focusInputContents(contents, focusWindow)
  }
  if (phase !== 'up') {
    contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
  }
  // Chromium activates native buttons on Enter's character event.
  const character =
    mainKey === 'Space' ? ' ' : mainKey === 'Enter' ? '\r' : mainKey.length === 1 ? mainKey : null
  if (phase === 'press' && character && parts.every(part => part === 'Shift')) {
    contents.sendInputEvent({ type: 'char', keyCode: character, modifiers })
  }
  if (phase !== 'down') {
    contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }
  return { backend: 'electron-send-input-event', key, phase }
}

export async function sendE2EText(
  contents: WebContents,
  text: string,
  focusWindow: () => void | Promise<void>,
  environment: NodeJS.ProcessEnv = process.env
) {
  requireE2EControl(environment)
  requireAvailableContents(contents)
  await focusInputContents(contents, focusWindow)
  await contents.insertText(text)
  return { backend: 'electron-insert-text', textLength: text.length }
}
