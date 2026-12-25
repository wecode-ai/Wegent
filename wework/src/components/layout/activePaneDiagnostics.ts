import { useLayoutEffect, useMemo, useRef } from 'react'

export interface ActivePaneDiagnostics {
  hasActiveTask: boolean
  /** Identifies the task whose context is attached; null for a non-task surface. */
  deviceId?: string | null
  taskId?: string | null
  getTaskContext: () => Promise<Record<string, unknown>>
  conversationReference?: string
}

export interface FeedbackRemoteDevice {
  deviceId: string
  aliases?: string[]
  isLocal?: boolean
  name: string
  deviceType: 'cloud' | 'remote' | 'app' | 'local'
  status: string
  executorVersion?: string | null
}

export interface FeedbackRemoteDeviceLogResult {
  deviceId: string
  executorVersion?: string | null
  os?: string | null
  arch?: string | null
  logs: Array<{
    name: string
    content: string
    truncated?: boolean
    sourceBytes?: number
  }>
}

export interface FeedbackRemoteRuntimeProvider {
  isActive?: () => boolean
  getDevices: () => FeedbackRemoteDevice[]
  tailDeviceLogs?: (
    deviceId: string,
    options?: { maxBytes?: number; timeoutMs?: number }
  ) => Promise<FeedbackRemoteDeviceLogResult>
}

const registeredRemoteRuntimeProviders: FeedbackRemoteRuntimeProvider[] = []

export function registerFeedbackRemoteRuntimeProvider(
  provider: FeedbackRemoteRuntimeProvider
): void {
  const existing = registeredRemoteRuntimeProviders.lastIndexOf(provider)
  if (existing >= 0) registeredRemoteRuntimeProviders.splice(existing, 1)
  registeredRemoteRuntimeProviders.push(provider)
}

export function unregisterFeedbackRemoteRuntimeProvider(
  provider: FeedbackRemoteRuntimeProvider
): void {
  const index = registeredRemoteRuntimeProviders.lastIndexOf(provider)
  if (index >= 0) registeredRemoteRuntimeProviders.splice(index, 1)
}

export function captureFeedbackRemoteRuntimeProvider(): FeedbackRemoteRuntimeProvider | null {
  for (let index = registeredRemoteRuntimeProviders.length - 1; index >= 0; index -= 1) {
    const provider = registeredRemoteRuntimeProviders[index]
    if (!provider.isActive || provider.isActive()) return provider
  }
  return null
}

type PaneDiagnosticsProvider = () => ActivePaneDiagnostics

const EMPTY_DIAGNOSTICS: ActivePaneDiagnostics = {
  hasActiveTask: false,
  deviceId: null,
  taskId: null,
  getTaskContext: () => Promise.resolve({}),
}

/** Select the active device without attaching task or conversation content. */
export function useActiveDeviceDiagnostics(active: boolean, deviceId: string): void {
  const request = useMemo(() => ({ ...EMPTY_DIAGNOSTICS, deviceId }), [deviceId])
  useActivePaneDiagnostics(active && Boolean(deviceId), request)
}

interface PaneDiagnosticsRegistration {
  provider: PaneDiagnosticsProvider
}

const registeredContexts: PaneDiagnosticsRegistration[] = []
export function captureActivePaneDiagnostics(): ActivePaneDiagnostics {
  const top = registeredContexts[registeredContexts.length - 1]
  return top?.provider() ?? EMPTY_DIAGNOSTICS
}

/**
 * Registers the active task surface's feedback context. Registration only
 * affects the next open request; it never mutates an already open dialog.
 */
function registerPaneDiagnostics(provider: PaneDiagnosticsProvider): () => void {
  const registration: PaneDiagnosticsRegistration = { provider }
  registeredContexts.push(registration)
  return () => {
    const index = registeredContexts.lastIndexOf(registration)
    if (index >= 0) registeredContexts.splice(index, 1)
  }
}

/**
 * Keeps the latest request in a ref and registers it while the owning surface
 * is active. The ref keeps the registration stable across task updates.
 */
export function useActivePaneDiagnostics(active: boolean, request: ActivePaneDiagnostics): void {
  const requestRef = useRef(request)

  useLayoutEffect(() => {
    if (!active) return
    requestRef.current = request
  }, [active, request])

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
