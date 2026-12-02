interface FocusTarget {
  isFocused(): boolean
  on(event: 'focus', listener: () => void): unknown
  removeListener(event: 'focus', listener: () => void): unknown
}

interface BlurTarget {
  isFocused(): boolean
  on(event: 'blur', listener: () => void): unknown
  removeListener(event: 'blur', listener: () => void): unknown
}

const FOCUS_DEADLINE_MS = 5000
const FOCUS_RETRY_MS = 250

/**
 * Native activation is asynchronous; acknowledge E2E focus only after the host
 * observes it. Window managers can drop a request while a window is presented,
 * so keep requesting activation until the same deadline enforces real focus.
 */
export function focusE2EWindow(target: FocusTarget, activate: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      settled = true
      clearTimeout(timeout)
      clearInterval(retry)
      target.removeListener('focus', focused)
    }
    const focused = () => {
      if (settled || !target.isFocused()) return false
      cleanup()
      resolve()
      return true
    }
    const request = () => {
      if (settled) return
      try {
        activate()
      } catch (error) {
        cleanup()
        reject(error)
      }
    }
    const timeout = setTimeout(() => {
      // Native state can settle without another focus notification.
      if (focused()) return
      cleanup()
      reject(new Error('Native window activation did not acquire focus'))
    }, FOCUS_DEADLINE_MS)
    target.on('focus', focused)
    const retry = setInterval(() => {
      if (!focused()) request()
    }, FOCUS_RETRY_MS)
    request()
    focused()
  })
}

/** Native deactivation is asynchronous; acknowledge E2E blur only after focus is gone. */
export function blurE2EWindow(target: BlurTarget, deactivate: () => void): Promise<void> {
  if (!target.isFocused()) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout)
      target.removeListener('blur', blurred)
    }
    const blurred = () => {
      try {
        if (target.isFocused()) return false
      } catch (error) {
        cleanup()
        reject(error)
        return true
      }
      cleanup()
      resolve()
      return true
    }
    const timeout = setTimeout(() => {
      if (blurred()) return
      cleanup()
      reject(new Error('Native window did not lose focus'))
    }, 5000)
    target.on('blur', blurred)
    try {
      deactivate()
      blurred()
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}
