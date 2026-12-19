import type {
  BrowserDownloadChange,
  BrowserDownloadEvent,
  BrowserDownloadList,
  BrowserDownloadRecord,
} from '../../electron/src/shared/browser-download'
import { invokeDesktopHost, subscribeDesktopHostEvents } from '@/api/dsh/desktopHost'
import { normalizeBrowserUrl } from './browser-url'
import { getDesktopWindowLabel, isElectronRuntime } from './runtime-environment'
import { logRuntimeTaskCreateStage } from './runtime-create-diagnostics'
import type { BrowserAnnotationState } from '@/types/browser-annotation'
import type { BrowserViewportResizeRequest } from '../../electron/src/shared/browser-viewport'
import type { BrowserFindAction } from '../../electron/src/shared/workbench-shortcut-keys'

type UnlistenFn = () => void

export const DEFAULT_EMBEDDED_BROWSER_LABEL = 'workspace-browser'
const EMBEDDED_BROWSER_RELABEL_WAIT_INTERVAL_MS = 50
const EMBEDDED_BROWSER_RELABEL_WAIT_TIMEOUT_MS = 6_000
const transferredBrowserLabels = new Set<string>()
const embeddedBrowserOpenRequestHandlers = new Set<(request: EmbeddedBrowserOpenRequest) => void>()
let embeddedBrowserOpenRequestSequence = 0
export const EMBEDDED_BROWSER_OPEN_REQUEST_EVENT = 'wework:embedded-browser-open-request'
export const EMBEDDED_BROWSER_DOWNLOAD_EVENT = 'wework:embedded-browser-download'
export const EMBEDDED_BROWSER_LOCAL_FILE_PREVIEW_EVENT =
  'wework:embedded-browser-local-file-preview'
export const EMBEDDED_BROWSER_PAGE_STATE_CHANGE_EVENT = 'wework:embedded-browser-page-state-change'
export const EMBEDDED_BROWSER_CLOSE_EVENT = 'wework:embedded-browser-close'
export const EMBEDDED_BROWSER_INVALID_TLS_CERTIFICATE_EVENT =
  'wework:embedded-browser-invalid-tls-certificate'
export const EMBEDDED_BROWSER_DEBUG_PANEL_VISIBILITY_EVENT = 'wework:debug-panel-visibility-change'
export const EMBEDDED_BROWSER_OCCLUSION_EVENT = 'wework:embedded-browser-occlusion-change'
export const EMBEDDED_BROWSER_AGENT_STATE_EVENT = 'wework:embedded-browser-agent-state'
export const EMBEDDED_BROWSER_AGENT_CURSOR_EVENT = 'wework:embedded-browser-agent-cursor'
export const EMBEDDED_BROWSER_POPUP_EVENT = 'wework:embedded-browser-popup'
export const EMBEDDED_BROWSER_ANNOTATION_STATE_EVENT = 'wework:embedded-browser-annotation-state'
export const EMBEDDED_BROWSER_FIND_OPENED_EVENT = 'wework:embedded-browser-find-opened'
export const CONVERSATION_FIND_OPENED_EVENT = 'wework:conversation-find-opened'

export function browserDiagnosticUrl(value: string): string {
  try {
    const url = new URL(value)
    return `${url.protocol}//${url.host}${url.pathname}`
  } catch {
    return '<invalid-url>'
  }
}

export interface EmbeddedBrowserOcclusionChange {
  id: string
  occluded: boolean
}

export interface EmbeddedBrowserBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface EmbeddedBrowserPageState {
  label?: string
  nativeLabel: string
  title: string | null
  url: string | null
  isLoading: boolean
  canGoBack?: boolean
  canGoForward?: boolean
  navigationError?: EmbeddedBrowserNavigationError | null
  invalidTlsCertificate?: EmbeddedBrowserInvalidTlsCertificateEvent | null
}

export interface EmbeddedBrowserNavigationError {
  code: number
  message: string
  url: string | null
}

export interface EmbeddedBrowserOpenRequest {
  id: string
  url: string
  /** @deprecated Use baseLabel for routing. */
  label?: string
  baseLabel: string
  source: 'user' | 'agent' | 'popup' | 'restore'
  disposition: 'new-tab' | 'current-tab' | 'restore-tab'
  targetLabel?: string
  parentLabel?: string
  browserSessionId?: string
}

export interface EmbeddedBrowserCloseRequest {
  label: string
  nativeLabel: string
}

export type EmbeddedBrowserDataKind = 'cookies' | 'cache' | 'storage' | 'history'

export type EmbeddedBrowserDownloadEvent = BrowserDownloadEvent
export type EmbeddedBrowserDownloadChange = BrowserDownloadChange
export {
  BROWSER_DOWNLOAD_SNAPSHOT_SIZE,
  browserDownloadSnapshot,
  isLiveDownload,
} from '../../electron/src/shared/browser-download'
export type EmbeddedBrowserDownloadRecord = BrowserDownloadRecord

export interface EmbeddedBrowserLocalFilePreviewEvent {
  label: string
  nativeLabel: string
  url: string
}

export interface EmbeddedBrowserAgentStateEvent {
  label: string
  status: 'idle' | 'running' | 'paused' | 'needs_user' | 'error' | 'closed'
  action: string | null
  target: string | null
  message: string | null
  errorCode: string | null
  approval: EmbeddedBrowserAgentApproval | null
  createdAtUnixMs: number
  // Original target of a newly dispatched operation, excluding approved continuations.
  startedOperation?: { action: string; target: string | null }
}

export interface EmbeddedBrowserAgentCursorEvent {
  label: string
  visible: boolean
  x: number
  y: number
  animateMovement: boolean
  moveSequence: number
  createdAtUnixMs: number
}

export interface EmbeddedBrowserAgentApproval {
  approvalId: string
  risk: string
  actionKind: string
  reason: string
  target: unknown | null
  pageUrl?: string | null
  pageTitle?: string | null
  expiresAtUnixMs: number
}

export interface EmbeddedBrowserPopupRequest {
  popupId: string
  parentLabel: string
  parentNativeLabel: string
  url: string
  origin: string
  kind: string
  strategy: string
  status: string
  createdAtUnixMs: number
  warning: string | null
}

export interface EmbeddedBrowserAnnotationRequest {
  label: string
  nativeLabel: string
  mode: 'quick' | 'batch'
  x: number
  y: number
}

export interface EmbeddedBrowserInvalidTlsCertificateEvent {
  nativeLabel: string
  url: string
  host: string
  port: number
}

export interface EmbeddedBrowserFindRequest {
  label: string
  nativeLabel: string
  action: BrowserFindAction
}

interface ElectronBrowserHostEvent {
  sequence: number
  type:
    | 'agent-cursor'
    | 'agent-state'
    | 'annotation-request'
    | 'close-request'
    | 'download'
    | 'find-request'
    | 'local-file-preview'
    | 'open-request'
    | 'resize-request'
    | 'page-state'
    | 'popup'
    | BrowserPanelShortcut
  payload: Record<string, unknown>
}

type ElectronBrowserEventHandler = (event: Record<string, unknown>) => void
const electronBrowserEventHandlers = new Map<
  ElectronBrowserHostEvent['type'],
  Set<ElectronBrowserEventHandler>
>()
type BrowserPanelShortcut = 'toggle-panel-request' | 'close-panel-tab-request'
type BrowserPanelTarget = { label: string; nativeLabel: string }
type BrowserPanelShortcutHandler = (
  request: BrowserPanelTarget,
  shortcut: BrowserPanelShortcut
) => void
const browserPanelShortcutHandlers = new Map<string, BrowserPanelShortcutHandler>()
type BrowserHandlersByLabel<T> = Map<string, Set<(payload: T) => void>>
const browserFindHandlers: BrowserHandlersByLabel<EmbeddedBrowserFindRequest> = new Map()
const annotationStateHandlers: BrowserHandlersByLabel<BrowserAnnotationState> = new Map()
let electronBrowserEventUnlisten: UnlistenFn | null = null

export function listenEmbeddedBrowserInvalidTlsCertificates(
  handler: (event: EmbeddedBrowserInvalidTlsCertificateEvent) => void
): Promise<UnlistenFn> | null {
  if (!canUseEmbeddedBrowser()) return null
  void handler
  return Promise.resolve(() => {})
}

export function listenEmbeddedBrowserPopupRequests(
  handler: (request: EmbeddedBrowserPopupRequest) => void
): Promise<UnlistenFn> | null {
  if (!canUseEmbeddedBrowser()) return null
  return listenElectronBrowserEvents('popup', handler)
}

export function listenEmbeddedBrowserPanelShortcuts(
  label: string,
  handler: BrowserPanelShortcutHandler
): UnlistenFn | null {
  if (!canUseEmbeddedBrowser()) return null
  browserPanelShortcutHandlers.set(label, handler)
  startElectronBrowserEventListening()
  return () => {
    if (browserPanelShortcutHandlers.get(label) === handler)
      browserPanelShortcutHandlers.delete(label)
    stopElectronBrowserEventListeningIfUnused()
  }
}

export function listenEmbeddedBrowserAnnotationRequests(
  handler: (request: EmbeddedBrowserAnnotationRequest) => void
): Promise<UnlistenFn> | null {
  if (!canUseEmbeddedBrowser()) return null
  return listenElectronBrowserEvents('annotation-request', handler)
}

function listenByBrowserLabel<T>(
  byLabel: BrowserHandlersByLabel<T>,
  label: string,
  handler: (payload: T) => void
): UnlistenFn | null {
  if (!canUseEmbeddedBrowser()) return null
  const handlers = byLabel.get(label) ?? new Set<(payload: T) => void>()
  handlers.add(handler)
  byLabel.set(label, handlers)
  startElectronBrowserEventListening()
  return () => {
    if (handlers.delete(handler) && !handlers.size) byLabel.delete(label)
    stopElectronBrowserEventListeningIfUnused()
  }
}

export function listenEmbeddedBrowserFindRequests(
  label: string,
  handler: (request: EmbeddedBrowserFindRequest) => void
): UnlistenFn | null {
  return listenByBrowserLabel(browserFindHandlers, label, handler)
}

export function listenEmbeddedBrowserAnnotationState(
  label: string,
  handler: (state: BrowserAnnotationState) => void
): UnlistenFn | null {
  return listenByBrowserLabel(annotationStateHandlers, label, handler)
}

export function listEmbeddedBrowserDownloads() {
  return invokeDesktopHost<BrowserDownloadList>('browser.listDownloads')
}

export function removeEmbeddedBrowserDownloadRecord(id: string): Promise<void> {
  return invokeDesktopHost<void>('browser.removeDownloadRecord', { id })
}

export function openEmbeddedBrowserDownload(id: string): Promise<void> {
  return invokeDesktopHost<void>('browser.openDownload', { id })
}

export function revealEmbeddedBrowserDownload(id: string): Promise<void> {
  return invokeDesktopHost<void>('browser.revealDownload', { id })
}

export function openEmbeddedBrowserDownloadsFolder(): Promise<void> {
  return invokeDesktopHost<void>('browser.openDownloadsFolder')
}

export async function pauseEmbeddedBrowserDownload(id: string): Promise<void> {
  await invokeDesktopHost<void>('browser.pauseDownload', { id })
}

export async function resumeEmbeddedBrowserDownload(id: string): Promise<void> {
  await invokeDesktopHost<void>('browser.resumeDownload', { id })
}

export async function deleteEmbeddedBrowserDownload(id: string): Promise<void> {
  await invokeDesktopHost<void>('browser.deleteDownload', { id })
}

export async function setEmbeddedBrowserAgentControlPaused(
  paused: boolean,
  label = DEFAULT_EMBEDDED_BROWSER_LABEL
): Promise<void> {
  await invokeDesktopHost<void>('browser.setAgentControlPaused', { label, paused })
}

export async function notifyEmbeddedBrowserAgentCursorArrived(
  label: string,
  moveSequence: number
): Promise<void> {
  await invokeDesktopHost<void>('browser.notifyAgentCursorArrived', {
    label,
    moveSequence,
  })
}

export async function resolveEmbeddedBrowserAgentApproval(
  approvalId: string,
  approved: boolean,
  label = DEFAULT_EMBEDDED_BROWSER_LABEL
): Promise<void> {
  await invokeDesktopHost<void>('browser.resolveAgentApproval', {
    label,
    approvalId,
    approved,
  })
}

export function getEmbeddedBrowserAgentApprovalStates(): Promise<EmbeddedBrowserAgentStateEvent[]> {
  return invokeDesktopHost('browser.agentApprovalStates')
}

export function listenEmbeddedBrowserDownloads(
  handler: (event: EmbeddedBrowserDownloadChange) => void
): Promise<UnlistenFn> | null {
  if (!canUseEmbeddedBrowser()) return null
  return listenElectronBrowserEvents('download', handler)
}

export function listenEmbeddedBrowserLocalFilePreview(
  handler: (event: EmbeddedBrowserLocalFilePreviewEvent) => void
): Promise<UnlistenFn> | null {
  if (!canUseEmbeddedBrowser()) return null
  return listenElectronBrowserEvents('local-file-preview', handler)
}

export function listenEmbeddedBrowserPageStateChanges(
  handler: (event: EmbeddedBrowserPageState) => void
): Promise<UnlistenFn> | null {
  if (!canUseEmbeddedBrowser()) return null
  return listenElectronBrowserEvents('page-state', handler)
}

function listenElectronBrowserEvents<EventPayload>(
  type: ElectronBrowserHostEvent['type'],
  handler: (event: EventPayload) => void
): Promise<UnlistenFn> {
  const wrappedHandler: ElectronBrowserEventHandler = event => handler(event as EventPayload)
  const handlers = electronBrowserEventHandlers.get(type) ?? new Set<ElectronBrowserEventHandler>()
  handlers.add(wrappedHandler)
  electronBrowserEventHandlers.set(type, handlers)
  startElectronBrowserEventListening()

  return Promise.resolve(() => {
    const currentHandlers = electronBrowserEventHandlers.get(type)
    currentHandlers?.delete(wrappedHandler)
    if (currentHandlers?.size === 0) electronBrowserEventHandlers.delete(type)
    stopElectronBrowserEventListeningIfUnused()
  })
}

function stopElectronBrowserEventListeningIfUnused(): void {
  if (
    electronBrowserEventHandlers.size ||
    browserPanelShortcutHandlers.size ||
    browserFindHandlers.size ||
    annotationStateHandlers.size
  )
    return
  electronBrowserEventUnlisten?.()
  electronBrowserEventUnlisten = null
}

function startElectronBrowserEventListening(): void {
  if (electronBrowserEventUnlisten !== null) return
  const stopFrameDiagnostics = observeBrowserLongFrames()
  const stopEvents = subscribeDesktopHostEvents(event => {
    if (event.type === 'browser.annotation-state') {
      const state = event.payload as unknown as BrowserAnnotationState
      annotationStateHandlers.get(state.label)?.forEach(handler => handler(state))
      return
    }
    if (event.type !== 'browser.event') return
    const browserEvent = event.payload as unknown as ElectronBrowserHostEvent
    if (browserEvent.type === 'find-request') {
      const request = browserEvent.payload as unknown as EmbeddedBrowserFindRequest
      browserFindHandlers.get(request.label)?.forEach(handler => handler(request))
      return
    }
    if (
      browserEvent.type === 'toggle-panel-request' ||
      browserEvent.type === 'close-panel-tab-request'
    ) {
      const request = browserEvent.payload as BrowserPanelTarget
      browserPanelShortcutHandlers.get(request.label)?.(request, browserEvent.type)
      return
    }
    if (browserEvent.type === 'agent-cursor' && import.meta.env.VITE_WEWORK_E2E === 'true') {
      const cursor = browserEvent.payload
      logRuntimeTaskCreateStage('browser-cursor-received', {
        eventSequence: event.sequence,
        label: cursor.label,
        moveSequence: cursor.moveSequence,
        visible: cursor.visible,
        listenerCount: electronBrowserEventHandlers.get(browserEvent.type)?.size ?? 0,
      })
    }
    electronBrowserEventHandlers
      .get(browserEvent.type)
      ?.forEach(handler => handler(browserEvent.payload))
  })
  electronBrowserEventUnlisten = () => {
    stopEvents()
    stopFrameDiagnostics()
  }
}

function observeBrowserLongFrames(): () => void {
  if (
    import.meta.env.VITE_WEWORK_E2E !== 'true' ||
    typeof PerformanceObserver === 'undefined' ||
    !PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')
  )
    return () => {}
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      if (entry.duration < 250) continue
      const frame = entry as PerformanceEntry & {
        blockingDuration?: number
        scripts?: Array<{
          duration: number
          sourceURL?: string
          sourceFunctionName?: string
          sourceCharPosition?: number
        }>
      }
      logRuntimeTaskCreateStage('browser-long-frame', {
        startTime: frame.startTime,
        startedAtUnixMs: performance.timeOrigin + frame.startTime,
        duration: frame.duration,
        blockingDuration: frame.blockingDuration,
        scriptCount: frame.scripts?.length ?? 0,
        // Keep the serialized frame below the runtime log's per-line limit.
        scripts: (frame.scripts ?? []).slice(0, 8).map(script => ({
          duration: script.duration,
          source: script.sourceURL?.split(/[?#]/)[0].split('/').at(-1)?.slice(0, 64),
          functionName: script.sourceFunctionName?.slice(0, 64),
          position: script.sourceCharPosition,
        })),
      })
    }
  })
  observer.observe({ type: 'long-animation-frame' })
  return () => observer.disconnect()
}

export function listenEmbeddedBrowserCloseRequests(
  handler: (event: EmbeddedBrowserCloseRequest) => void
): Promise<UnlistenFn> | null {
  if (!canUseEmbeddedBrowser()) return null
  return listenElectronBrowserEvents('close-request', handler)
}

export function listenEmbeddedBrowserResizeRequests(
  handler: (request: BrowserViewportResizeRequest) => void
): Promise<UnlistenFn> | null {
  if (!canUseEmbeddedBrowser()) return null
  return listenElectronBrowserEvents('resize-request', handler)
}

export function listenEmbeddedBrowserAgentState(
  handler: (event: EmbeddedBrowserAgentStateEvent) => void
): Promise<UnlistenFn> | null {
  if (!canUseEmbeddedBrowser()) return null
  return listenElectronBrowserEvents('agent-state', handler)
}

export function listenEmbeddedBrowserAgentCursor(
  handler: (event: EmbeddedBrowserAgentCursorEvent) => void
): Promise<UnlistenFn> | null {
  if (!canUseEmbeddedBrowser()) return null
  return listenElectronBrowserEvents('agent-cursor', handler)
}

export function canUseEmbeddedBrowser(): boolean {
  return isElectronRuntime()
}

export function setEmbeddedBrowserOcclusion(id: string, occluded: boolean): void {
  window.dispatchEvent(
    new CustomEvent<EmbeddedBrowserOcclusionChange>(EMBEDDED_BROWSER_OCCLUSION_EVENT, {
      detail: { id, occluded },
    })
  )
}

export function markEmbeddedBrowserLabelTransferred(label = DEFAULT_EMBEDDED_BROWSER_LABEL): void {
  transferredBrowserLabels.add(label)
}

export function isEmbeddedBrowserLabelTransferred(label = DEFAULT_EMBEDDED_BROWSER_LABEL): boolean {
  return transferredBrowserLabels.has(label)
}

export function consumeEmbeddedBrowserLabelTransfer(
  label = DEFAULT_EMBEDDED_BROWSER_LABEL
): boolean {
  if (!transferredBrowserLabels.has(label)) return false
  transferredBrowserLabels.delete(label)
  return true
}

export async function openEmbeddedBrowser(
  url: string,
  bounds: EmbeddedBrowserBounds,
  label = DEFAULT_EMBEDDED_BROWSER_LABEL,
  visible = true,
  readyWhenHidden = true,
  navigateExisting = true,
  viewportObserverId?: string,
  rightWorkspacePanel = false,
  pageFindEnabled = false
): Promise<EmbeddedBrowserPageState> {
  return invokeDesktopHost<EmbeddedBrowserPageState>('browser.open', {
    label,
    url,
    bounds,
    visible,
    readyWhenHidden,
    navigateExisting,
    rightWorkspacePanel,
    pageFindEnabled,
    ...(viewportObserverId && {
      viewportObserver: { id: viewportObserverId, windowLabel: getDesktopWindowLabel() },
    }),
  })
}

export async function setEmbeddedBrowserBounds(
  bounds: EmbeddedBrowserBounds,
  visible: boolean,
  label = DEFAULT_EMBEDDED_BROWSER_LABEL,
  readyWhenHidden = false
): Promise<void> {
  await invokeDesktopHost<void>('browser.setBounds', {
    label,
    bounds,
    visible,
    readyWhenHidden,
  })
}

export async function setEmbeddedBrowserFindOpen(
  open: boolean,
  label: string,
  enabled: boolean
): Promise<void> {
  await invokeDesktopHost<void>('browser.setFindOpen', { label, open, enabled })
}

export async function setEmbeddedBrowserDeviceMetrics(
  metrics: { width: number; height: number; scale: number } | null,
  label = DEFAULT_EMBEDDED_BROWSER_LABEL
): Promise<void> {
  await invokeDesktopHost<void>('browser.setDeviceMetrics', {
    label,
    width: metrics?.width ?? null,
    height: metrics?.height ?? null,
    scale: metrics?.scale ?? null,
  })
}

export async function completeEmbeddedBrowserViewportResize(
  request: BrowserViewportResizeRequest,
  error?: string
): Promise<void> {
  await invokeDesktopHost<void>('browser.completeViewportResize', {
    label: request.label,
    id: request.id,
    error,
  })
}

export async function setEmbeddedBrowserViewportObserver(
  label: string,
  observerId: string,
  observed: boolean
): Promise<void> {
  await invokeDesktopHost<void>('browser.setViewportObserver', {
    label,
    observerId,
    windowLabel: getDesktopWindowLabel(),
    observed,
  })
}

export async function captureEmbeddedBrowserSnapshot(
  label = DEFAULT_EMBEDDED_BROWSER_LABEL
): Promise<string> {
  return invokeDesktopHost<string>('browser.capture', { label })
}

export async function startEmbeddedBrowserAnnotation(
  mode: 'quick' | 'batch',
  label = DEFAULT_EMBEDDED_BROWSER_LABEL,
  point?: { x: number; y: number }
): Promise<void> {
  await invokeDesktopHost<void>('browser.annotation.start', {
    label,
    mode,
    x: point?.x ?? null,
    y: point?.y ?? null,
  })
}

export async function stopEmbeddedBrowserAnnotation(
  label = DEFAULT_EMBEDDED_BROWSER_LABEL
): Promise<void> {
  await invokeDesktopHost<void>('browser.annotation.stop', { label })
}

export async function clearEmbeddedBrowserAnnotations(
  label = DEFAULT_EMBEDDED_BROWSER_LABEL
): Promise<void> {
  await invokeDesktopHost<void>('browser.annotation.clear', { label })
}

export async function readEmbeddedBrowserAnnotationState(
  label = DEFAULT_EMBEDDED_BROWSER_LABEL
): Promise<BrowserAnnotationState> {
  return invokeDesktopHost<BrowserAnnotationState>('browser.annotation.state', { label })
}

export async function setEmbeddedBrowserAnnotationOriginalView(
  enabled: boolean,
  label = DEFAULT_EMBEDDED_BROWSER_LABEL
): Promise<void> {
  await invokeDesktopHost<void>('browser.annotation.setOriginalView', { label, enabled })
}

export async function navigateEmbeddedBrowser(
  url: string,
  label = DEFAULT_EMBEDDED_BROWSER_LABEL
): Promise<void> {
  await invokeDesktopHost<void>('browser.navigate', { label, url })
}

export async function reloadEmbeddedBrowser(label = DEFAULT_EMBEDDED_BROWSER_LABEL): Promise<void> {
  await invokeDesktopHost<void>('browser.reload', { label })
}

export async function goBackEmbeddedBrowser(label = DEFAULT_EMBEDDED_BROWSER_LABEL): Promise<void> {
  await invokeDesktopHost<void>('browser.goBack', { label })
}

export async function goForwardEmbeddedBrowser(
  label = DEFAULT_EMBEDDED_BROWSER_LABEL
): Promise<void> {
  await invokeDesktopHost<void>('browser.goForward', { label })
}

export async function setEmbeddedBrowserZoom(
  scaleFactor: number,
  label = DEFAULT_EMBEDDED_BROWSER_LABEL
): Promise<void> {
  await invokeDesktopHost<void>('browser.setZoom', { label, scaleFactor })
}

export async function evalEmbeddedBrowser(
  script: string,
  label = DEFAULT_EMBEDDED_BROWSER_LABEL
): Promise<void> {
  await invokeDesktopHost<void>('browser.evaluate', { label, expression: script })
}

export async function evalEmbeddedBrowserJson<T = unknown>(
  expression: string,
  label = DEFAULT_EMBEDDED_BROWSER_LABEL
): Promise<T> {
  return invokeDesktopHost<T>('browser.evaluate', { label, expression })
}

export async function readEmbeddedBrowserPageState(
  label = DEFAULT_EMBEDDED_BROWSER_LABEL
): Promise<EmbeddedBrowserPageState> {
  return invokeDesktopHost<EmbeddedBrowserPageState>('browser.pageState', { label })
}

export async function relabelEmbeddedBrowser(
  fromLabel: string,
  toLabel = DEFAULT_EMBEDDED_BROWSER_LABEL
): Promise<void> {
  await invokeDesktopHost<void>('browser.relabel', { fromLabel, toLabel })
}

export async function migrateEmbeddedBrowserLabel(
  fromLabel: string,
  toLabel: string,
  options: { waitForSource: boolean; signal?: AbortSignal }
): Promise<void> {
  const deadline = Date.now() + EMBEDDED_BROWSER_RELABEL_WAIT_TIMEOUT_MS
  while (!options.signal?.aborted) {
    try {
      await relabelEmbeddedBrowser(fromLabel, toLabel)
      return
    } catch (error) {
      if (!isEmbeddedBrowserUnavailableError(error, fromLabel)) throw error
      if (!options.waitForSource) return
      if (Date.now() >= deadline) throw error
      await new Promise(resolve => setTimeout(resolve, EMBEDDED_BROWSER_RELABEL_WAIT_INTERVAL_MS))
    }
  }
}

export async function migrateEmbeddedBrowserLabelSequence<
  T extends {
    fromLabel: string
    toLabel: string
    waitForSource: boolean
  },
>(
  mappings: readonly T[],
  options: {
    onMigrated: (mapping: T) => void
    signal?: AbortSignal
  }
): Promise<void> {
  for (const mapping of mappings) {
    if (mapping.fromLabel === mapping.toLabel) continue
    await migrateEmbeddedBrowserLabel(mapping.fromLabel, mapping.toLabel, {
      waitForSource: mapping.waitForSource,
      signal: options.signal,
    })
    if (options.signal?.aborted) return
    options.onMigrated(mapping)
  }
}

export async function setEmbeddedBrowserActiveTab(
  baseLabel: string,
  activeTabLabel: string
): Promise<void> {
  await invokeDesktopHost<void>('browser.setActiveTab', { baseLabel, activeTabLabel })
}

export async function closeEmbeddedBrowser(
  label = DEFAULT_EMBEDDED_BROWSER_LABEL,
  expectedNativeLabel?: string
): Promise<void> {
  await invokeDesktopHost<void>('browser.close', {
    label,
    ...(expectedNativeLabel !== undefined ? { expectedNativeLabel } : {}),
  })
}

export async function closeEmbeddedBrowsers(labels: string[]): Promise<void> {
  if (labels.length === 0) return
  await invokeDesktopHost<void>('browser.closeMany', { labels })
}

export async function clearEmbeddedBrowserData(kinds?: EmbeddedBrowserDataKind[]): Promise<number> {
  return invokeDesktopHost<number>('browser.clearData', { dataKinds: kinds ?? null })
}

function isEmbeddedBrowserUnavailableError(error: unknown, label: string): boolean {
  return error instanceof Error && error.message === `Embedded browser is unavailable: ${label}`
}

export function requestEmbeddedBrowserOpen(
  url: string,
  label = DEFAULT_EMBEDDED_BROWSER_LABEL
): boolean {
  if (!canUseEmbeddedBrowser() || embeddedBrowserOpenRequestHandlers.size === 0) {
    return false
  }

  const normalizedUrl = normalizeBrowserUrl(url)
  if (!normalizedUrl) return false

  const request = createUserBrowserOpenRequest(normalizedUrl, label)
  embeddedBrowserOpenRequestHandlers.forEach(handler => handler(request))
  return true
}

export function createUserBrowserOpenRequest(
  url: string,
  label: string
): EmbeddedBrowserOpenRequest {
  const requestId =
    globalThis.crypto?.randomUUID?.() ?? `user-${++embeddedBrowserOpenRequestSequence}`

  return {
    id: requestId,
    url,
    label,
    baseLabel: label,
    source: 'user',
    disposition: 'new-tab',
  }
}

export function listenEmbeddedBrowserOpenRequests(
  handler: (request: EmbeddedBrowserOpenRequest) => void
): Promise<UnlistenFn> | null {
  if (!canUseEmbeddedBrowser()) return null
  embeddedBrowserOpenRequestHandlers.add(handler)
  return listenElectronBrowserEvents<EmbeddedBrowserOpenRequest>('open-request', handler).then(
    unlisten => () => {
      embeddedBrowserOpenRequestHandlers.delete(handler)
      unlisten()
    }
  )
}
