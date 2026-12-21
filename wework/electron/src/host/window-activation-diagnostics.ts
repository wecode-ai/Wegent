import { mainProcessLog } from './main-process-log.js'

/**
 * Opt-in, persisted window-activation diagnostics for the Electron main process.
 *
 * This is a general facility for attributing "which path presented or activated
 * a window", not a one-off trace for a single bug. Internal presentation
 * requests are recorded with a bounded correlation id before the window is
 * shown/focused; app activation events reported by the application handlers
 * are recorded alongside. An activation with no matching attributed request is
 * recorded as uncorrelated — it means no instrumented presentation request was
 * pending, which is consistent with (but not proof of) an external or system
 * trigger. When disabled the facility records nothing and owns no listeners;
 * activation observation stays with the existing application handlers.
 */

const LOG_PREFIX = '[window-activation]'
const MAX_PENDING_REQUESTS = 50
const PENDING_REQUEST_TTL_MS = 10_000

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
  pending?: boolean
  expired?: boolean
  superseded?: boolean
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
  /** Enable recording. No-op when already enabled. */
  enable: () => void
  /** Disable recording and clear correlation state. */
  disable: () => void
  /** Record an internal presentation request; returns its correlation id, or null when disabled. */
  recordPresentRequest: (source: string, windowLabel?: string | null) => number | null
  /** Record an app 'activate' observation. */
  recordAppActivate: () => void
  /** Record an app 'did-become-active' observation, consuming an eligible pending request. */
  recordDidBecomeActive: () => void
  /** Record that the presentation path focused the window. */
  recordWindowFocus: (windowLabel?: string | null) => void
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
    isAppActive?: () => boolean
    isDockVisible?: () => boolean
    now?: () => number
  } = {}
): WindowActivationDiagnostics {
  let enabled = false
  let nextRequestId = 0
  const pending: PendingRequest[] = []
  const isAppActive = options.isAppActive ?? (() => false)
  const isDockVisible = options.isDockVisible ?? (() => false)
  // Monotonic clock: a backward wall-clock step must not make a stale
  // request's age negative (which would keep it eligible past the TTL).
  const now = options.now ?? (() => performance.now())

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
      appActive: isAppActive(),
      dockVisible: isDockVisible(),
      ...(label !== null ? { windowLabel: label } : {}),
    }))
  }

  function recordPresentRequest(source: string, windowLabel: string | null = null): number | null {
    if (!enabled) return null
    nextRequestId += 1
    const id = nextRequestId
    // Presenting while the app is already active cannot be explained by a
    // later activation transition; keep such requests out of the correlation
    // queue so a future activation is not misattributed to them.
    const alreadyActive = safeSnapshot(() => ({ active: isAppActive() })).active === true
    const queueForCorrelation = !alreadyActive
    if (queueForCorrelation) {
      if (pending.length >= MAX_PENDING_REQUESTS) pending.shift()
      pending.push({ id, source, windowLabel, at: now() })
    }
    write({
      event: 'present-request',
      requestId: id,
      source,
      pending: queueForCorrelation,
      ...snapshotTarget(windowLabel),
    })
    return id
  }

  function recordAppActivate(): void {
    write({ event: 'app-activate', ...snapshotTarget(null) })
  }

  function recordDidBecomeActive(): void {
    // Drop requests too old to plausibly explain this activation.
    for (
      let oldest = pending[0];
      oldest !== undefined && now() - oldest.at > PENDING_REQUEST_TTL_MS;
      oldest = pending[0]
    ) {
      const expired = pending.shift()
      if (expired === undefined) break
      write({
        event: 'present-request',
        requestId: expired.id,
        source: expired.source,
        ...(expired.windowLabel !== null ? { windowLabel: expired.windowLabel } : {}),
        expired: true,
      })
    }
    const request = pending.shift()
    // One activation explains at most one presentation request; any other
    // requests queued before this activation cannot be attributed to a later
    // one either, so supersede them instead of leaving them for a future
    // activation to misattribute.
    while (pending.length > 0) {
      const superseded = pending.shift()
      if (superseded === undefined) break
      write({
        event: 'present-request',
        requestId: superseded.id,
        source: superseded.source,
        ...(superseded.windowLabel !== null ? { windowLabel: superseded.windowLabel } : {}),
        superseded: true,
      })
    }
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

  return {
    get enabled() {
      return enabled
    },
    enable() {
      enabled = true
    },
    disable() {
      if (!enabled) return
      enabled = false
      pending.length = 0
    },
    recordPresentRequest,
    recordAppActivate,
    recordDidBecomeActive,
    recordWindowFocus,
  }
}
