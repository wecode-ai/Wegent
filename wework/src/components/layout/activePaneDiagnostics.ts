import { useLayoutEffect, useRef } from 'react'

export interface ActivePaneDiagnostics {
  hasActiveTask: boolean
  /** Identifies the task whose context is attached; null for a non-task surface. */
  deviceId?: string | null
  taskId?: string | null
  getTaskContext: () => Promise<Record<string, unknown>>
  conversationReference?: string
}

type PaneDiagnosticsProvider = () => ActivePaneDiagnostics

const EMPTY_DIAGNOSTICS: ActivePaneDiagnostics = {
  hasActiveTask: false,
  deviceId: null,
  taskId: null,
  getTaskContext: () => Promise.resolve({}),
}

interface PaneDiagnosticsRegistration {
  provider: PaneDiagnosticsProvider
}

let registeredContext: PaneDiagnosticsRegistration | null = null
export function captureActivePaneDiagnostics(): ActivePaneDiagnostics {
  return registeredContext?.provider() ?? EMPTY_DIAGNOSTICS
}

/**
 * Registers the active task surface's feedback context. Registration only
 * affects the next open request; it never mutates an already open dialog.
 */
function registerPaneDiagnostics(provider: PaneDiagnosticsProvider): () => void {
  const registration: PaneDiagnosticsRegistration = { provider }
  registeredContext = registration
  return () => {
    if (registeredContext === registration) registeredContext = null
  }
}

/**
 * Keeps the latest request in a ref and registers it while the owning surface
 * is active. The ref keeps the registration stable across task updates.
 */
export function useActivePaneDiagnostics(active: boolean, request: ActivePaneDiagnostics): void {
  const requestRef = useRef(request)

  useLayoutEffect(() => {
    requestRef.current = request
  }, [request])

  useLayoutEffect(() => {
    if (!active) return
    return registerPaneDiagnostics(() =>
      withLatestTaskContext(requestRef.current, () => requestRef.current)
    )
  }, [active])
}

/**
 * Freezes the selected task and request fields while allowing the task-context
 * getter to follow the same task's latest runtime state.
 */
function withLatestTaskContext(
  openedRequest: ActivePaneDiagnostics,
  getLatestRequest: () => ActivePaneDiagnostics
): ActivePaneDiagnostics {
  return {
    ...openedRequest,
    getTaskContext: () => {
      const latestRequest = getLatestRequest()
      return hasSameTaskIdentity(openedRequest, latestRequest)
        ? latestRequest.getTaskContext()
        : openedRequest.getTaskContext()
    },
  }
}

function hasSameTaskIdentity(left: ActivePaneDiagnostics, right: ActivePaneDiagnostics): boolean {
  return left.deviceId === right.deviceId && left.taskId === right.taskId
}
