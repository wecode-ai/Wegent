import type { WebContents } from 'electron'
import type { DebuggerSession } from './debugger-session.js'
import { withTimeout } from './browser-operation-timeout.js'

type NativeDialogTarget = Pick<WebContents, 'emit' | 'isDestroyed'>
type PrivateEventTarget = {
  on(event: string, listener: (...args: unknown[]) => void): unknown
  off(event: string, listener: (...args: unknown[]) => void): unknown
}
type NativeDialogEvent = { dialogType?: unknown; messageText?: unknown }
const NATIVE_DIALOG_GRACE_MS = 5_000
const nativeDialogEpochs = new WeakMap<object, number>()

function nativeDialogEpoch(target: NativeDialogTarget): number {
  return nativeDialogEpochs.get(target) ?? 0
}

/** Mark a new protocol dialog opening so watchers bound to an older dialog expire. */
export function noteNativeDialogOpening(target: NativeDialogTarget): void {
  nativeDialogEpochs.set(target, nativeDialogEpoch(target) + 1)
}

/** Bound protocol setup and reads. The caller still owns the lease for any page mutation. */
export async function browserCommand(
  session: DebuggerSession,
  method: string,
  params: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
  remainingMs?: number
) {
  if (signal?.aborted) throw new Error('Browser operation cancelled')
  if (remainingMs !== undefined && remainingMs <= 0) throw new Error('Browser command timed out')
  return withTimeout(
    session.sendCommand(method, params),
    remainingMs,
    'Browser command timed out',
    signal
  )
}

/** Cleanup must run even after cancellation. Send the inverse on the same ordered
 * session, including when an enable command was sent but its reply never arrived. */
export async function cleanupBrowserCommand(
  session: DebuggerSession,
  method: string,
  params?: Record<string, unknown>
) {
  try {
    if (session.isAttached()) await browserCommand(session, method, params, undefined, 250)
  } catch {
    // Closing or detaching the target also removes its interception state.
  }
}

/** Emit Electron's private event that aborts an open native dialog. */
export function cancelNativeDialog(target: Pick<WebContents, 'emit' | 'isDestroyed'>): void {
  if (target.isDestroyed()) return
  target.emit('-cancel-dialogs', { resetState: false })
}

/** Observe Electron's private `-run-dialog` event for a target. */
export function observeNativeDialogs(
  target: Pick<WebContents, 'emit' | 'isDestroyed'>,
  listener: (event: unknown) => void
): () => void {
  const events = target as unknown as PrivateEventTarget
  const handle = (event: unknown) => listener(event)
  events.on('-run-dialog', handle)
  return () => events.off('-run-dialog', handle)
}

export interface NativeDialogWatch {
  expect(type: string, message: string): void
  handled(): void
  close(): void
}

/** CDP resolves a dialog decision before Electron opens its native message box
 * (~300ms later in Electron 43). Cancel the box now and again when Electron's
 * private `-run-dialog` event arrives for the same dialog. Recheck these
 * internal events when upgrading Electron. */
export function watchNativeDialog(target: NativeDialogTarget): NativeDialogWatch {
  // `-run-dialog` is an Electron-internal event absent from WebContents typings.
  const events = target as unknown as PrivateEventTarget
  let expected: { type: string; message: string } | undefined
  let expectedEpoch: number | undefined
  let runDialogSeen = false
  let handled = false
  let listening = false
  let graceTimer: ReturnType<typeof setTimeout> | undefined

  function isStale() {
    return expectedEpoch !== undefined && expectedEpoch !== nativeDialogEpoch(target)
  }

  function startListening() {
    if (listening) return
    listening = true
    events.on('-run-dialog', onRunDialog)
  }
  function stop() {
    if (graceTimer) {
      clearTimeout(graceTimer)
      graceTimer = undefined
    }
    if (!listening) return
    listening = false
    events.off('-run-dialog', onRunDialog)
  }
  function onRunDialog(event: unknown) {
    if (!expected) return
    if (isStale()) {
      stop()
      return
    }
    const candidate = (event ?? {}) as NativeDialogEvent
    if (
      candidate.dialogType !== expected.type ||
      String(candidate.messageText ?? '') !== expected.message
    )
      return
    runDialogSeen = true
    if (!handled) return
    cancelNativeDialog(target)
    stop()
  }
  startListening()
  return {
    expect(type, message) {
      expected = { type, message }
      expectedEpoch = nativeDialogEpoch(target)
    },
    handled() {
      if (handled) return
      if (isStale()) {
        stop()
        return
      }
      handled = true
      cancelNativeDialog(target)
      if (runDialogSeen) {
        stop()
        return
      }
      startListening()
      graceTimer = setTimeout(stop, NATIVE_DIALOG_GRACE_MS)
      graceTimer.unref?.()
    },
    close() {
      if (!handled) stop()
    },
  }
}
