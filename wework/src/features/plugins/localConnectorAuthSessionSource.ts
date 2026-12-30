import { formatOperationError } from '@/lib/operation-error'
import type { TFunction } from 'i18next'
import { beginOperation } from '@/telemetry/operationBus'
import { pluginTelemetryIdentityFromParts } from '@/telemetry/pluginIdentity'
import {
  isLocalConnectorAuthBusy,
  type LocalConnectorAuthResult,
  type LocalConnectorAuthTarget,
  type LocalConnectorAuthTransport,
} from '@/api/local/localConnectorAuth'

function isBrowserAuthStatus(status: LocalConnectorAuthResult): boolean {
  // Native browser flows own a sessionId as soon as preparation starts. QR flows use sid.
  return (
    Boolean(status.sessionId) ||
    status.status === 'waiting_browser' ||
    status.status === 'verifying'
  )
}

// Only a poll for the same outstanding challenge may omit and reuse its image.
function visibleAuthStatus(
  next: LocalConnectorAuthResult,
  previous: LocalConnectorAuthResult | null
) {
  if (
    next.status !== 'waiting_scan' &&
    next.status !== 'need_scan' &&
    next.status !== 'need_login'
  ) {
    return next.qrImage || next.qrPath ? { ...next, qrImage: null, qrPath: null } : next
  }
  if (
    next.qrImage ||
    !previous?.qrImage ||
    (next.sid && next.sid !== previous.sid) ||
    (next.qrPath && next.qrPath !== previous.qrPath)
  )
    return next
  return {
    ...next,
    sid: next.sid ?? previous.sid,
    qrImage: previous.qrImage,
    qrPath: previous.qrPath,
  }
}

interface SessionSnapshot {
  status: LocalConnectorAuthResult | null
  error: string | null
  busy: boolean
  usesBrowser: boolean
}
interface SessionObserver {
  t: TFunction
  onSuccess(result: LocalConnectorAuthResult): void
}

/** One exact native target owns authorization attempts, polling and cancellation. */
export function createLocalConnectorAuthSessionSource(
  target: LocalConnectorAuthTarget,
  transport: LocalConnectorAuthTransport,
  browserMode: boolean,
  intervalMs: number
) {
  const listeners = new Set<() => void>()
  let snapshot: SessionSnapshot = {
    status: null,
    error: null,
    busy: false,
    usesBrowser: browserMode,
  }
  let observer: SessionObserver | null = null
  let disposeAttempt: (() => void) | null = null
  let cancelAttempt: (() => void) | null = null
  let revision = 0
  const publish = (patch: Partial<SessionSnapshot>) => {
    snapshot = { ...snapshot, ...patch }
    listeners.forEach(listener => listener())
  }
  const cancelSession = (id: string) => {
    void transport.cancel(target, id).catch(() => undefined)
  }
  function begin() {
    if (!listeners.size) return
    const owner = ++revision
    let usesBrowser = browserMode
    const attempt = beginOperation('plugin.authorize', {
      properties: pluginTelemetryIdentityFromParts({
        marketplace: 'local',
        pluginKey: target.pluginKey,
      }),
    })
    let pollTimer: ReturnType<typeof setTimeout> | undefined
    let sessionId: string | null = null
    let authenticated = false
    let disposed = false
    const isCurrent = () => !disposed && revision === owner && listeners.size > 0
    const busyMessage = (error: unknown) =>
      isLocalConnectorAuthBusy(error) ? observer!.t('workbench.plugins_local_auth_busy') : null
    const terminalError = (result: LocalConnectorAuthResult) => {
      if (result.status === 'cancelled') attempt.cancel()
      else attempt.fail('confirm')
      if (result.retryable && result.actionScope === 'managed') {
        return observer!.t(
          'workbench.plugins_managed_login_pending_retry',
          '云端连接尚未就绪。请重试连接。'
        )
      }
      const hint = busyMessage(result.errorCode ?? result.hint) || result.hint
      if (hint) return hint
      if (result.status === 'cancelled')
        return observer!.t('workbench.plugins_local_auth_cancelled')
      if (usesBrowser) return observer!.t('workbench.plugins_local_browser_failed')
      return result.status === 'expired'
        ? observer!.t('workbench.plugins_local_qr_expired')
        : observer!.t('workbench.plugins_local_qr_failed')
    }
    const receive = (result: LocalConnectorAuthResult) => {
      usesBrowser ||= isBrowserAuthStatus(result)
      const terminal =
        result.status === 'error' || result.status === 'expired' || result.status === 'cancelled'
      if (terminal && usesBrowser) sessionId = null
      authenticated = result.status === 'ok'
      const status = visibleAuthStatus(result, snapshot.status)
      const error = terminal ? terminalError(result) : null
      publish({ status, error, busy: false, usesBrowser })
      if (!isCurrent() || terminal) return
      if (authenticated) {
        attempt.succeed()
        observer?.onSuccess(result)
        return
      }
      pollTimer = setTimeout(() => void request('poll'), intervalMs)
    }
    const request = async (action: 'start' | 'poll') => {
      if (!isCurrent()) return
      try {
        const result =
          action === 'start'
            ? await transport.start(target)
            : await transport.poll(target, sessionId)
        if (!isCurrent()) {
          if (action === 'start' && result.sessionId && result.status !== 'ok')
            cancelSession(result.sessionId)
          return
        }
        if (action === 'start') sessionId = result.sessionId ?? null
        receive(result)
      } catch (error) {
        if (!isCurrent()) return
        attempt.fail('request')
        const fallback =
          action === 'poll'
            ? observer!.t('workbench.plugins_local_auth_poll_failed')
            : usesBrowser
              ? observer!.t('workbench.plugins_local_browser_start_failed')
              : observer!.t('workbench.plugins_local_qr_start_failed')
        publish({
          busy: false,
          status: null,
          error: busyMessage(error) || formatOperationError(error, fallback),
        })
      }
    }
    const dispose = () => {
      if (disposed) return
      disposed = true
      revision++
      clearTimeout(startTimer)
      clearTimeout(pollTimer)
      attempt.cancel()
      if (sessionId && !authenticated) cancelSession(sessionId)
    }
    disposeAttempt = dispose
    cancelAttempt = () => {
      dispose()
      publish({ busy: false, status: null, error: null })
    }
    // A discarded first subscription creates no native authorization window.
    const startTimer = setTimeout(() => void request('start'), 0)
    publish({ busy: true, error: null, status: null, usesBrowser })
  }
  return {
    getSnapshot: () => snapshot,
    retry() {
      disposeAttempt?.()
      disposeAttempt = null
      cancelAttempt = null
      begin()
    },
    cancelActiveSession() {
      cancelAttempt?.()
    },
    observe(next: SessionObserver) {
      return {
        subscribe(listener: () => void) {
          observer = next
          listeners.add(listener)
          if (!disposeAttempt) begin()
          return () => {
            listeners.delete(listener)
            // Metadata handoff retains the same native attempt; true detach cancels it.
            queueMicrotask(() => {
              if (listeners.size) return
              disposeAttempt?.()
              disposeAttempt = null
              cancelAttempt = null
              observer = null
            })
          }
        },
      }
    },
  }
}
