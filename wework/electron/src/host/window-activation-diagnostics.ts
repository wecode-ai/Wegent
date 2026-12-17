import { app } from 'electron'

import { mainProcessLog } from './main-process-log.js'

/**
 * Opt-in, persisted window-activation diagnostics for the Electron main process.
 *
 * This is a general facility for attributing "which path presented or activated
 * a window", not a one-off trace for a single bug. Internal presentation
 * requests are recorded with a bounded correlation id before the window is
 * shown/focused; observed app activation/focus events are recorded alongside.
 * An activation with no pending request is itself evidence of an external or
 * system trigger. When disabled the facility attaches no listeners, registers
 * no correlation state, and writes no records.
 */

const LOG_PREFIX = '[window-activation]'
const MAX_PENDING_REQUESTS = 50

export type WindowActivationEvent =
  | 'present-request'
  | 'app-activate'
  | 'app-did-become-active'
  | 'window-focus'

export interface WindowActivationRecord {
  event: WindowActivationEvent
  requestId?: number
  source?: string
  windowLabel?: string
  appActive?: boolean
  dockVisible?: boolean
  targetVisible?: boolean
  targetFocused?: boolean
  targetMinimized?: boolean
  correlated?: boolean
}

interface PendingRequest {
  id: number
  source: string
  windowLabel: string | null
  at: number
}

export interface WindowActivationDiagnostics {
  readonly enabled: boolean
  /** Enable: attach listeners and start recording. No-op when already enabled. */
  enable: () => void
  /** Disable: detach listeners, clear correlation state, and stop recording. */
  disable: () => void
  /** Record an internal presentation request; returns its correlation id, or null when disabled. */
  recordPresentRequest: (source: string, windowLabel?: string | null) => number | null
  /** Record an app 'activate' observation. */
  recordAppActivate: () => void
  /** Record an app 'did-become-active' observation, consuming any pending request. */
  recordDidBecomeActive: () => void
  /** Record a window focus observation. */
  recordWindowFocus: (windowLabel?: string | null) => void
}

interface ActivationApp {
  on(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown
}

function safeSnapshot(run: () => Record<string, unknown>): Record<string, unknown> {
  try {
    return run()
  } catch {
    return {}
  }
}

function formatRecord(record: WindowActivationRecord): string {
  const fields = Object.entries(record)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(
      ([key, value]) =>
        `${key}=${typeof value === 'string' ? JSON.stringify(value) : String(value)}`
    )
    .join(' ')
  return `${LOG_PREFIX} ${fields}`.trimEnd()
}

export function createWindowActivationDiagnostics(
  options: {
    application?: ActivationApp
    isDockVisible?: () => boolean
  } = {}
): WindowActivationDiagnostics {
  let enabled = false
  let nextRequestId = 0
  let appActive = false
  const pending: PendingRequest[] = []
  const application = options.application ?? (app as unknown as ActivationApp)
  const isDockVisible = options.isDockVisible ?? (() => false)

  function write(record: WindowActivationRecord): void {
    if (!enabled) return
    try {
      void mainProcessLog.write('stdout', formatRecord(record))
    } catch {
      // Diagnostics must never block the presentation they describe.
    }
  }

  function snapshotTarget(label: string | null): Record<string, unknown> {
    return safeSnapshot(() => ({
      appActive,
      dockVisible: isDockVisible(),
      ...(label !== null ? { windowLabel: label } : {}),
    }))
  }

  function recordPresentRequest(source: string, windowLabel: string | null = null): number | null {
    if (!enabled) return null
    nextRequestId += 1
    const id = nextRequestId
    if (pending.length >= MAX_PENDING_REQUESTS) pending.shift()
    pending.push({ id, source, windowLabel, at: Date.now() })
    write({
      event: 'present-request',
      requestId: id,
      source,
      ...snapshotTarget(windowLabel),
    })
    return id
  }

  function recordAppActivate(): void {
    write({ event: 'app-activate', ...snapshotTarget(null) })
  }

  function recordDidBecomeActive(): void {
    const request = pending.shift()
    appActive = true
    write({
      event: 'app-did-become-active',
      correlated: request !== undefined,
      ...(request
        ? {
            requestId: request.id,
            source: request.source,
            ...(request.windowLabel !== null ? { windowLabel: request.windowLabel } : {}),
          }
        : {}),
      ...snapshotTarget(request?.windowLabel ?? null),
    })
  }

  function recordWindowFocus(windowLabel: string | null = null): void {
    write({ event: 'window-focus', ...snapshotTarget(windowLabel) })
  }

  const onActivate = () => recordAppActivate()
  const onDidBecomeActive = () => recordDidBecomeActive()

  return {
    get enabled() {
      return enabled
    },
    enable() {
      if (enabled) return
      enabled = true
      try {
        application.on('activate', onActivate)
        application.on('did-become-active', onDidBecomeActive)
      } catch {
        // If listeners cannot be attached the facility simply records nothing.
      }
    },
    disable() {
      if (!enabled) return
      enabled = false
      pending.length = 0
      try {
        application.removeListener('activate', onActivate)
        application.removeListener('did-become-active', onDidBecomeActive)
      } catch {
        // Ignore teardown failures.
      }
    },
    recordPresentRequest,
    recordAppActivate,
    recordDidBecomeActive,
    recordWindowFocus,
  }
}
