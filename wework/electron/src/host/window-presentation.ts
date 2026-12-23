/**
 * Subset of the window-activation diagnostics consumed by presentation paths.
 * Kept structurally minimal so presentation stays testable without Electron.
 */
export interface WindowActivationDiagnosticsObserver {
  recordPresentRequest: (source: string, windowLabel?: string | null) => number | null
  recordAppActivate: () => void
  recordDidBecomeActive: () => void
  recordWindowFocus: (windowLabel?: string | null) => void
}

let sharedActivationDiagnostics: WindowActivationDiagnosticsObserver | null = null

/** Install the process-wide diagnostics observer. Pass null to detach. */
export function setWindowActivationDiagnostics(
  diagnostics: WindowActivationDiagnosticsObserver | null
): void {
  sharedActivationDiagnostics = diagnostics
}

interface PresentableWebContents {
  focus: () => void
  isDestroyed: () => boolean
}

export interface PresentableWindow {
  focus: () => void
  isDestroyed: () => boolean
  isMinimized: () => boolean
  restore: () => void
  show: () => void
  webContents: PresentableWebContents
}

export function registerApplicationActivation(
  application: {
    on(event: 'activate', listener: () => void): unknown
    on(event: 'did-become-active', listener: () => void): unknown
    hide: () => void
  },
  actions: {
    keepInBackground: () => boolean
    openWorkbenchWindow: () => Promise<void>
    reportError: (error: unknown) => void
    diagnostics?: WindowActivationDiagnosticsObserver
  }
) {
  application.on('activate', () => {
    actions.diagnostics?.recordAppActivate()
    if (actions.keepInBackground()) return
    void actions.openWorkbenchWindow().catch(actions.reportError)
  })
  application.on('did-become-active', () => {
    actions.diagnostics?.recordDidBecomeActive()
    // Focusing an auxiliary window activates the app without a Dock reopen request.
    if (actions.keepInBackground()) application.hide()
  })
}

export function createSingleFlight<T>(action: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null
  return () => {
    if (pending) return pending
    const current = action().finally(() => {
      if (pending === current) pending = null
    })
    pending = current
    return current
  }
}

/**
 * Reveal and focus a window. The optional `attribution` records the presenting
 * source for window-activation diagnostics; omitting it preserves the existing
 * behavior exactly.
 */
export function presentWindow(
  target: PresentableWindow,
  attribution?: { source: string; windowLabel?: string | null }
): boolean {
  if (target.isDestroyed()) return false
  const diagnostics = sharedActivationDiagnostics
  const requestId = attribution
    ? (diagnostics?.recordPresentRequest(attribution.source, attribution.windowLabel ?? null) ??
      null)
    : null
  if (target.isMinimized()) target.restore()
  target.show()
  target.focus()
  if (!target.webContents.isDestroyed()) target.webContents.focus()
  if (requestId !== null) {
    diagnostics?.recordWindowFocus(attribution?.windowLabel ?? null)
  }
  return true
}

export function presentWorkbenchWindow<T extends PresentableWindow>(
  preferredWindow: T | null,
  mainWindow: T | null,
  attribution?: { source: string }
): T | null {
  if (preferredWindow && presentWindow(preferredWindow, attribution)) return preferredWindow
  return mainWindow &&
    mainWindow !== preferredWindow &&
    presentWindow(mainWindow, attribution ? { ...attribution, windowLabel: 'main' } : undefined)
    ? mainWindow
    : null
}
