import { dshRpcTimeoutMs, scheduleDshRequest, executorRequestPriority } from './backgroundRequests'
import { createRequestId } from '@/lib/request-id'
import { getRuntimeConfig } from '@/config/runtime'
import { deliverRuntimeTransport, gateRuntimeResponse } from '@/e2e/runtime-transport-gates'

export interface DesktopHostErrorPayload {
  code: string
  message: string
  details?: Record<string, unknown>
}

export class DesktopHostError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'DesktopHostError'
    this.code = code
    this.details = details
  }
}

export class DesktopHostTransportError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'DesktopHostTransportError'
  }
}

export interface DesktopHostEvent {
  sequence: number
  type: string
  payload: Record<string, unknown>
}

interface DesktopHostEventBatch {
  events: DesktopHostEvent[]
  latestSequence: number
  historyLost: boolean
}

type DesktopHostEventHandler = (event: DesktopHostEvent) => void
interface DesktopHostEventSubscriptionOptions {
  readonly replay?: (event: DesktopHostEvent) => boolean
}

const desktopHostEventHandlers = new Set<DesktopHostEventHandler>()
const desktopHostEventHistory: DesktopHostEvent[] = []
const MAX_DESKTOP_HOST_EVENT_HISTORY = 1024
const DESKTOP_HOST_EVENT_CURSOR_KEY = 'wework.desktopHostEventCursor'
const ATTACHMENT_REQUEST_TIMEOUT_MS = 15_000
// Leave time for the Electron host's 15-minute preparation deadline to return an error.
const HOST_PREPARATION_TIMEOUT_MS = 15 * 60_000 + 10_000
const HOST_PREPARATION_CAPABILITIES = new Set([
  'smartApps.start',
  'smartApps.verify',
  'runtime.installCoreDshPlugin',
  'runtime.updateCoreDshPlugin',
  'runtime.setCoreDshPluginEnabled',
  'runtime.uninstallCoreDshPlugin',
])
let desktopHostEventAfter: number | null = null
let desktopHostBaselinePromise: Promise<number> | null = null
let disconnectDesktopHostEvents: (() => void) | null = null
const desktopHostBaselineReadyListeners = new Set<() => void>()

const SHORT_BACKGROUND_HOST_CAPABILITIES = new Set([
  'discovery.updateHistory',
  'tray.setState',
  'computerUse.status',
  'diagnostics.modelLoading',
  'workspace.getDefaultFileOpenerIcon',
])
const BACKGROUND_HOST_CAPABILITIES = new Set([
  ...SHORT_BACKGROUND_HOST_CAPABILITIES,
  'maintenance.getSystemPressure',
  'browser.readProjectTable',
  'browser.projectPage',
  'workspace.listOpeners',
])

export function invokeDesktopHost<Result>(
  capability: string,
  params: Record<string, unknown> = {},
  signal?: AbortSignal
): Promise<Result> {
  const requestId = createRequestId('wework-host')
  const priority =
    capability === 'modelConfiguration.requestRuntime'
      ? executorRequestPriority(String(params.method), {})
      : BACKGROUND_HOST_CAPABILITIES.has(capability) &&
          !(capability === 'browser.projectPage' && params.close === true)
        ? 'background'
        : 'foreground'
  return scheduleDshRequest(
    priority,
    () =>
      performDesktopHostRequest<Result>(
        capability,
        params,
        requestId,
        priority === 'background',
        signal
      ),
    signal,
    undefined,
    { requestId, method: capability }
  )
}

async function performDesktopHostRequest<Result>(
  capability: string,
  params: Record<string, unknown>,
  requestId: string,
  background: boolean,
  cancel?: AbortSignal
): Promise<Result> {
  const startedAt = performance.now()
  const e2e = import.meta.env.MODE === 'e2e' || import.meta.env.VITE_WEWORK_E2E === 'true'
  const diagnostic = (phase: string, details: Record<string, number | boolean> = {}) => {
    console.debug(
      '[Wework] Electron host diagnostic ' +
        JSON.stringify({
          capability,
          phase,
          elapsedMs: Math.round(performance.now() - startedAt),
          ...details,
        })
    )
  }
  const pendingDiagnostic = e2e ? setTimeout(() => diagnostic('pending'), 1_000) : undefined
  const timeoutMs = capability.startsWith('attachment.')
    ? ATTACHMENT_REQUEST_TIMEOUT_MS
    : capability === 'modelConfiguration.requestRuntime'
      ? dshRpcTimeoutMs(String(params.method))
      : HOST_PREPARATION_CAPABILITIES.has(capability)
        ? HOST_PREPARATION_TIMEOUT_MS
        : SHORT_BACKGROUND_HOST_CAPABILITIES.has(capability)
          ? 30_000
          : 125_000
  const deadline = new AbortController()
  const requestTimeout = setTimeout(() => deadline.abort(), timeoutMs)
  const signal = cancel ? AbortSignal.any([deadline.signal, cancel]) : deadline.signal
  try {
    let response: Response
    try {
      if (e2e && capability === 'preferences.get' && params.requireReadable === true)
        await new Promise<void>(resolve =>
          deliverRuntimeTransport('request', capability, { params }, resolve)
        )
      response = await fetch('/wework/electron-host/v1/invoke', {
        method: 'POST',
        ...(background ? { priority: 'low' as const } : {}),
        headers: { 'content-type': 'application/json', 'x-request-id': requestId },
        body: JSON.stringify({ capability, params }),
        signal,
      })
    } catch (error) {
      throw new DesktopHostTransportError(
        error instanceof Error ? error.message : 'Electron host request failed',
        { cause: error }
      )
    }
    let body: {
      ok?: boolean
      result?: Result
      error?: DesktopHostErrorPayload
    }
    try {
      body = (await response.json()) as typeof body
    } catch (error) {
      throw new DesktopHostTransportError(
        error instanceof Error ? error.message : 'Electron host response was interrupted',
        { cause: error }
      )
    }
    if (e2e && (capability.startsWith('attachment.') || performance.now() - startedAt >= 1_000)) {
      diagnostic('completed', {
        status: response.status,
        ok: response.ok && body.ok === true,
        ...(capability === 'attachment.append' && typeof params.offset === 'number'
          ? { offset: params.offset }
          : {}),
      })
    }
    if (!response.ok || body.ok !== true) {
      throw new DesktopHostError(
        body.error?.code ?? `http_${response.status}`,
        body.error?.message ?? `Electron host request failed with HTTP ${response.status}`,
        body.error?.details
      )
    }
    const result = body.result as Result
    // E2E barriers delay delivery only after the real Electron operation completes.
    return e2e
      ? gateRuntimeResponse(
          capability,
          params,
          result,
          () => new DesktopHostTransportError('Electron host response was interrupted')
        )
      : result
  } catch (error) {
    if (deadline.signal.aborted) {
      console.warn(
        '[Wework] Executor transport diagnostic ' +
          JSON.stringify({ requestId, method: capability, stage: 'deadline_exceeded', timeoutMs })
      )
    }
    throw error
  } finally {
    if (pendingDiagnostic !== undefined) clearTimeout(pendingDiagnostic)
    clearTimeout(requestTimeout)
  }
}

export function subscribeDesktopHostEvents(
  handler: DesktopHostEventHandler,
  options: DesktopHostEventSubscriptionOptions = {}
): () => void {
  desktopHostEventHandlers.add(handler)
  if (options.replay) {
    for (const event of desktopHostEventHistory) {
      if (options.replay(event)) dispatchDesktopHostEvent(handler, event)
    }
  }
  disconnectDesktopHostEvents ??= connectDesktopHostEvents()
  return () => {
    desktopHostEventHandlers.delete(handler)
    if (desktopHostEventHandlers.size === 0) {
      disconnectDesktopHostEvents?.()
      disconnectDesktopHostEvents = null
    }
  }
}

export function readDesktopHostEventCursor(): number {
  return desktopHostEventCursor()
}

function desktopHostEventCursor(): number {
  if (desktopHostEventAfter !== null) return desktopHostEventAfter
  return readStoredDesktopHostEventCursor() ?? 0
}

export function desktopHostEventBaselineRequired(): boolean {
  if (desktopHostEventAfter !== null) return false
  if (readStoredDesktopHostEventCursor() !== null) return false
  const runtime = getRuntimeConfig()
  return runtime.desktopHost === 'electron' && runtime.desktopWindowLabel === 'isolated-surface'
}

/**
 * Return the shared, side-effect-free host sequence baseline. A fresh isolated
 * guest starts from this sequence instead of replaying retained main-window
 * history. Every caller awaits the same promise so snapshot reads cannot start
 * before the baseline is fixed.
 */
export function waitForDesktopHostEventBaseline(): Promise<number | null> {
  if (desktopHostEventAfter !== null) return Promise.resolve(desktopHostEventAfter)
  if (!desktopHostEventBaselineRequired()) return Promise.resolve(null)
  return desktopHostEventBaseline()
}

/**
 * Notify subscribers whenever the isolated guest baseline becomes available,
 * including after the event transport retries a failed baseline request.
 */
export function onDesktopHostEventBaselineReady(listener: () => void): () => void {
  desktopHostBaselineReadyListeners.add(listener)
  return () => {
    desktopHostBaselineReadyListeners.delete(listener)
  }
}

function notifyDesktopHostEventBaselineReady(): void {
  desktopHostBaselineReadyListeners.forEach(listener => {
    try {
      listener()
    } catch (error) {
      console.error('[Wework] Desktop host baseline listener failed', error)
    }
  })
}

function desktopHostEventBaseline(): Promise<number> {
  if (desktopHostEventAfter !== null) return Promise.resolve(desktopHostEventAfter)
  desktopHostBaselinePromise ??= invokeDesktopHost<{ latestSequence: unknown }>('desktop.events', {
    baseline: true,
  })
    .then(baseline => {
      const sequence = baseline?.latestSequence
      if (!Number.isSafeInteger(sequence) || (sequence as number) < 0) {
        throw new Error('Invalid desktop host event baseline')
      }
      desktopHostEventAfter = sequence as number
      return desktopHostEventAfter
    })
    .catch(error => {
      desktopHostBaselinePromise = null
      throw error
    })
  return desktopHostBaselinePromise
}

function connectDesktopHostEvents(): () => void {
  let closed = false
  let socket: WebSocket | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let retryMs = 500
  const scheduleRetry = () => {
    timer = setTimeout(connect, retryMs)
    retryMs = Math.min(retryMs * 2, 10_000)
  }
  const openSocket = (after: number) => {
    if (closed) return
    const url = new URL('/wework/electron-host/v1/events', window.location.href)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('after', String(after))
    const next = new WebSocket(url)
    socket = next
    next.onmessage = message => {
      if (closed || socket !== next) return
      try {
        const batch = JSON.parse(String(message.data)) as DesktopHostEventBatch
        if (!Array.isArray(batch.events) || !Number.isSafeInteger(batch.latestSequence))
          throw new Error('Invalid desktop host event batch')
        if (batch.historyLost) {
          recoverFromDesktopHostEventHistoryLoss(batch.latestSequence)
          return
        }
        retryMs = 500
        desktopHostEventAfter = batch.latestSequence
        for (const event of coalesceDesktopHostEvents(batch.events)) {
          desktopHostEventHistory.push(event)
          if (desktopHostEventHistory.length > MAX_DESKTOP_HOST_EVENT_HISTORY)
            desktopHostEventHistory.shift()
          desktopHostEventHandlers.forEach(handler => dispatchDesktopHostEvent(handler, event))
        }
        saveDesktopHostEventCursor(desktopHostEventAfter)
      } catch (error) {
        console.error('[Wework] Invalid Electron host event stream', error)
        next.close()
      }
    }
    next.onerror = () => next.close()
    next.onclose = () => {
      if (closed || socket !== next) return
      socket = null
      scheduleRetry()
    }
  }
  // A fresh isolated guest has an empty sessionStorage, so after=0 would replay
  // retained main-window history (or trigger a reload once the host buffer wraps).
  // Read the side-effect-free baseline first and cache it before connecting so a
  // disconnect before the first batch reconnects from the same sequence.
  const connectWithBaseline = () => {
    void desktopHostEventBaseline()
      .then(sequence => {
        if (closed) return
        retryMs = 500
        openSocket(sequence)
        notifyDesktopHostEventBaselineReady()
      })
      .catch(error => {
        if (closed) return
        console.error('[Wework] Failed to read the desktop host event baseline', error)
        scheduleRetry()
      })
  }
  const connect = () => {
    if (closed) return
    if (desktopHostEventBaselineRequired()) {
      connectWithBaseline()
      return
    }
    openSocket(desktopHostEventCursor())
  }
  connect()
  return () => {
    closed = true
    clearTimeout(timer)
    socket?.close()
  }
}

function dispatchDesktopHostEvent(handler: DesktopHostEventHandler, event: DesktopHostEvent): void {
  try {
    handler(event)
  } catch (error) {
    console.error('[Wework] Desktop host event handler failed', error)
  }
}

function recoverFromDesktopHostEventHistoryLoss(latestSequence: number): void {
  console.error('[Wework] Desktop host event history was lost; reloading to resynchronize')
  desktopHostEventAfter = latestSequence
  saveDesktopHostEventCursor(desktopHostEventAfter)
  window.location.reload()
}

function coalesceDesktopHostEvents(events: DesktopHostEvent[]): DesktopHostEvent[] {
  const coalescingKeys = new Set<string>()
  const coalescedEvents: DesktopHostEvent[] = []
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    const key = desktopHostEventCoalescingKey(event)
    if (key && coalescingKeys.has(key)) continue
    if (key) coalescingKeys.add(key)
    coalescedEvents.push(event)
  }
  return coalescedEvents.reverse()
}

function desktopHostEventCoalescingKey(event: DesktopHostEvent): string | null {
  if (event.type !== 'browser.event') return null
  const browserEvent = event.payload as {
    type?: unknown
    payload?: { label?: unknown; nativeLabel?: unknown }
  }
  if (browserEvent.type !== 'page-state') return null
  const label =
    typeof browserEvent.payload?.label === 'string'
      ? browserEvent.payload.label
      : browserEvent.payload?.nativeLabel
  return typeof label === 'string' ? `browser.page-state:${label}` : null
}

function readStoredDesktopHostEventCursor(): number | null {
  if (typeof window === 'undefined') return null
  const stored = window.sessionStorage.getItem(DESKTOP_HOST_EVENT_CURSOR_KEY)
  if (stored === null) return null
  const parsed = Number(stored)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

function saveDesktopHostEventCursor(cursor: number): void {
  if (typeof window === 'undefined') return
  window.sessionStorage.setItem(DESKTOP_HOST_EVENT_CURSOR_KEY, String(cursor))
}
