import type { WebContents } from 'electron'
import type { DebuggerSession } from './debugger-session.js'
import { withTimeout } from './browser-operation-timeout.js'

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

/** CDP resolves a dialog decision, but Electron's native message box stays open
 * and keeps the owner window disabled until its private cancel event fires.
 * Recheck this internal event when upgrading Electron. */
export function cancelNativeDialog(target: Pick<WebContents, 'emit' | 'isDestroyed'>): void {
  if (target.isDestroyed()) return
  target.emit('-cancel-dialogs', { resetState: false })
}
