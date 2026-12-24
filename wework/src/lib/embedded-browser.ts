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
  activity?: 'temporary' | 'handoff' | 'deliverable' | 'suspended'
  documentId?: string
  media?: { audible: boolean; muted: boolean; camera: boolean; microphone: boolean }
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

export type EmbeddedBrowserOpenSource = 'user' | 'agent' | 'popup' | 'restore'

export interface EmbeddedBrowserRequestContext {
  source?: EmbeddedBrowserOpenSource
  agentAttributed?: boolean
}

export interface EmbeddedBrowserOpenRequest {
  id: string
  url: string
  /** @deprecated Use baseLabel for routing. */
  label?: string
  baseLabel: string
  source: EmbeddedBrowserOpenSource
  agentAttributed?: boolean
  disposition: 'new-tab' | 'current-tab' | 'restore-tab' | 'select-tab' | 'hide-panel'
  background?: boolean
  expiresAt?: number
  targetLabel?: string
  parentLabel?: string
  browserSessionId?: string
}

export interface EmbeddedBrowserCloseRequest {
  removeTab?: boolean
  label: string
  nativeLabel: string
}

export type EmbeddedBrowserDataKind =
  | 'cookies'
  | 'cache'
  | 'storage'
  | 'history'
  | 'downloads'
  | 'permissions'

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
  handoff?: 'waiting' | 'cancelled' | 'site_changed'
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
  agentAttributed?: boolean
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
    | 'draft-image'
    | 'annotation-request'
    | 'close-request'
    | 'download'
    | 'find-request'
    | 'local-file-preview'
    | 'open-request'
    | 'resize-request'
    | 'page-state'
    | 'popup'
    | 'browser-shortcut-request'
    | BrowserPanelShortcut
  payload: Record<string, unknown>
}

export type EmbeddedBrowserShortcutAction =
  | 'focus-address'
  | 'new-tab'
  | 'reopen-tab'
  | 'bookmark'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-reset'
  | 'select-tab-1'
  | 'select-tab-2'
  | 'select-tab-3'
  | 'select-tab-4'
  | 'select-tab-5'
  | 'select-tab-6'
  | 'select-tab-7'
  | 'select-tab-8'
  | 'select-tab-last'

export interface EmbeddedBrowserShortcutRequest {
  label: string
  nativeLabel: string
  action: EmbeddedBrowserShortcutAction
}

type ElectronBrowserEventHandler = (event: Record<string, unknown>) => void
type BrowserEventType = ElectronBrowserHostEvent['type'] | 'browser.annotation-state'
interface ElectronBrowserEventRoute {
  all: Set<ElectronBrowserEventHandler>
  byLabel: Map<string, Set<ElectronBrowserEventHandler>>
}
const electronBrowserEventRoutes = new Map<BrowserEventType, ElectronBrowserEventRoute>()
type BrowserPanelShortcut = 'toggle-panel-request' | 'close-panel-tab-request'
type BrowserPanelTarget = { label: string; nativeLabel: string }
type BrowserPanelShortcutHandler = (
  request: BrowserPanelTarget,
  shortcut: BrowserPanelShortcut
) => void
const browserPanelShortcutHandlers = new Map<string, BrowserPanelShortcutHandler>()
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

export function listenEmbeddedBrowserShortcuts(
  handler: (request: EmbeddedBrowserShortcutRequest) => void,
  label?: string
): Promise<UnlistenFn> | null {
  if (!canUseEmbeddedBrowser()) return null
  return listenElectronBrowserEvents('browser-shortcut-request', handler, label)
}

export interface BrowserDraftImageRequest {
  id: string
  label: string
  nativeLabel: string
  documentId: string
}

export async function readBrowserDraftImage(request: BrowserDraftImageRequest) {
  const { name, dataUrl } = await invokeDesktopHost<{ name: string; dataUrl: string }>(
    'browser.takeDraftImage',
    { label: request.label, id: request.id }
  )
  if (!dataUrl.startsWith('data:image/png;base64,')) throw new Error('Unexpected draft image')
  const bytes = await (await fetch(dataUrl)).blob()
  return new File([bytes], name, { type: bytes.type })
}

export function listenEmbeddedBrowserFindRequests(
  label: string,
  handler: (request: EmbeddedBrowserFindRequest) => void
): UnlistenFn | null {
  if (!canUseEmbeddedBrowser()) return null
  return listenKeyedBrowserEvent('find-request', label, handler)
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
  label = DEFAULT_EMBEDDED_BROWSER_LABEL,
  cancelHandoff = false
): Promise<void> {
  await invokeDesktopHost<void>('browser.setAgentControlPaused', {
    label,
    paused,
    ...(cancelHandoff ? { cancelHandoff } : {}),
  })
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

export interface EmbeddedBrowserTabEventHandlers {
  agentCursor?: (event: EmbeddedBrowserAgentCursorEvent) => void
  annotationRequest?: (request: EmbeddedBrowserAnnotationRequest) => void
  annotationState?: (state: BrowserAnnotationState) => void
  closeRequest?: (event: EmbeddedBrowserCloseRequest) => void
  draftImage?: (request: BrowserDraftImageRequest) => void
  localFilePreview?: (event: EmbeddedBrowserLocalFilePreviewEvent) => void
  pageState?: (event: EmbeddedBrowserPageState) => void
  resizeRequest?: (request: BrowserViewportResizeRequest) => void
  shortcut?: (request: EmbeddedBrowserShortcutRequest) => void
}

export interface EmbeddedBrowserTabEventSubscription {
  stop: () => void
  setLabel: (label: string) => void
}

function browserEventRoute(type: BrowserEventType): ElectronBrowserEventRoute {
  let route = electronBrowserEventRoutes.get(type)
  if (!route) {
    route = { all: new Set(), byLabel: new Map() }
    electronBrowserEventRoutes.set(type, route)
  }
  return route
}

function addKeyedBrowserEventHandler(
  type: BrowserEventType,
  label: string,
  handler: ElectronBrowserEventHandler
): void {
  const route = browserEventRoute(type)
  let bucket = route.byLabel.get(label)
  if (!bucket) {
    bucket = new Set()
    route.byLabel.set(label, bucket)
  }
  bucket.add(handler)
  startElectronBrowserEventListening()
}

function removeKeyedBrowserEventHandler(
  type: BrowserEventType,
  label: string,
  handler: ElectronBrowserEventHandler
): void {
  const route = electronBrowserEventRoutes.get(type)
  if (!route) return
  const bucket = route.byLabel.get(label)
  bucket?.delete(handler)
  if (bucket?.size === 0) route.byLabel.delete(label)
  if (route.all.size === 0 && route.byLabel.size === 0) electronBrowserEventRoutes.delete(type)
  stopElectronBrowserEventListeningIfUnused()
}

/** One native browser tab owns its event handlers; dispatch only visits that tab's label bucket. */
export function listenEmbeddedBrowserTabEvents(
  initialLabel: string,
  handlers: EmbeddedBrowserTabEventHandlers
): EmbeddedBrowserTabEventSubscription | null {
  if (!canUseEmbeddedBrowser()) return null
  let label = initialLabel
  let stopped = false
  const bindings: Array<{ type: BrowserEventType; handler: ElectronBrowserEventHandler }> = []
  const bind = <EventPayload>(
    type: BrowserEventType,
    handler: ((event: EventPayload) => void) | undefined
  ) => {
    if (!handler) return
    const wrapped: ElectronBrowserEventHandler = event => handler(event as EventPayload)
    addKeyedBrowserEventHandler(type, label, wrapped)
    bindings.push({ type, handler: wrapped })
  }
  bind('agent-cursor', handlers.agentCursor)
  bind('annotation-request', handlers.annotationRequest)
  bind('close-request', handlers.closeRequest)
  bind('draft-image', handlers.draftImage)
  bind('local-file-preview', handlers.localFilePreview)
  bind('page-state', handlers.pageState)
  bind('resize-request', handlers.resizeRequest)
  bind('browser-shortcut-request', handlers.shortcut)
  bind('browser.annotation-state', handlers.annotationState)

  return {
    setLabel(nextLabel: string) {
      if (stopped || nextLabel === label) return
      for (const binding of bindings) {
        addKeyedBrowserEventHandler(binding.type, nextLabel, binding.handler)
        removeKeyedBrowserEventHandler(binding.type, label, binding.handler)
      }
      label = nextLabel
    },
    stop() {
      if (stopped) return
      stopped = true
      for (const binding of bindings) {
        removeKeyedBrowserEventHandler(binding.type, label, binding.handler)
      }
      bindings.length = 0
    },
  }
}

function listenKeyedBrowserEvent<EventPayload>(
  type: BrowserEventType,
  label: string,
  handler: (event: EventPayload) => void
): UnlistenFn {
  const wrapped: ElectronBrowserEventHandler = event => handler(event as EventPayload)
  addKeyedBrowserEventHandler(type, label, wrapped)
  return () => removeKeyedBrowserEventHandler(type, label, wrapped)
}

function listenElectronBrowserEvents<EventPayload>(
  type: BrowserEventType,
  handler: (event: EventPayload) => void,
  label?: string
): Promise<UnlistenFn> {
  if (label !== undefined) {
    return Promise.resolve(listenKeyedBrowserEvent(type, label, handler))
  }
  const wrappedHandler: ElectronBrowserEventHandler = event => handler(event as EventPayload)
  const route = browserEventRoute(type)
  route.all.add(wrappedHandler)
  startElectronBrowserEventListening()
  return Promise.resolve(() => {
    const currentRoute = electronBrowserEventRoutes.get(type)
    currentRoute?.all.delete(wrappedHandler)
    if (currentRoute && currentRoute.all.size === 0 && currentRoute.byLabel.size === 0) {
      electronBrowserEventRoutes.delete(type)
    }
    stopElectronBrowserEventListeningIfUnused()
  })
}

function stopElectronBrowserEventListeningIfUnused(): void {
  if (electronBrowserEventRoutes.size || browserPanelShortcutHandlers.size) return
  electronBrowserEventUnlisten?.()
  electronBrowserEventUnlisten = null
}

function startElectronBrowserEventListening(): void {
  if (electronBrowserEventUnlisten !== null) return
  const stopFrameDiagnostics = observeBrowserLongFrames()
  const stopEvents = subscribeDesktopHostEvents(event => {
    if (event.type === 'browser.annotation-state') {
      const state = event.payload
      if (typeof state?.label === 'string') {
        electronBrowserEventRoutes
          .get(event.type)
          ?.byLabel.get(state.label)
          ?.forEach(handler => handler(state))
      }
      return
    }
    if (event.type !== 'browser.event') return
    const browserEvent = event.payload as unknown as ElectronBrowserHostEvent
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
      const route = electronBrowserEventRoutes.get(browserEvent.type)
      const label = typeof cursor.label === 'string' ? cursor.label : undefined
      logRuntimeTaskCreateStage('browser-cursor-received', {
        eventSequence: event.sequence,
        label: cursor.label,
        moveSequence: cursor.moveSequence,
        visible: cursor.visible,
        listenerCount:
          (route?.all.size ?? 0) + (label ? (route?.byLabel.get(label)?.size ?? 0) : 0),
      })
    }
    const route = electronBrowserEventRoutes.get(browserEvent.type)
    if (!route) return
    const payload = browserEvent.payload
    route.all.forEach(handler => handler(payload))
    const label = typeof payload.label === 'string' ? payload.label : undefined
    if (label !== undefined) route.byLabel.get(label)?.forEach(handler => handler(payload))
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
  handler: (event: EmbeddedBrowserCloseRequest) => void,
  label?: string
): Promise<UnlistenFn> | null {
  if (!canUseEmbeddedBrowser()) return null
  return listenElectronBrowserEvents('close-request', handler, label)
}

export function listenEmbeddedBrowserAgentState(
  handler: (event: EmbeddedBrowserAgentStateEvent) => void
): Promise<UnlistenFn> | null {
  if (!canUseEmbeddedBrowser()) return null
  return listenElectronBrowserEvents<
    | EmbeddedBrowserAgentStateEvent
    | (Omit<EmbeddedBrowserAgentStateEvent, 'label'> & { labels: string[]; status: 'closed' })
  >('agent-state', event => {
    if (!('labels' in event)) return handler(event)
    const { labels, ...state } = event
    for (const label of labels) handler({ ...state, label })
  })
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
  ownerLabel?: string,
  context?: EmbeddedBrowserRequestContext,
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
    ownerLabel,
    ...(context?.source && { source: context.source }),
    ...(context?.agentAttributed && { agentAttributed: true }),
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

export async function setEmbeddedBrowserViewportObservers(
  targets: Array<{ label: string; observerId: string }>,
  observed: boolean
): Promise<void> {
  await invokeDesktopHost<void>('browser.setViewportObservers', {
    targets,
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
  label = DEFAULT_EMBEDDED_BROWSER_LABEL,
  allPages = false
): Promise<void> {
  await invokeDesktopHost<void>('browser.annotation.clear', { label, allPages })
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
  label = DEFAULT_EMBEDDED_BROWSER_LABEL,
  context?: EmbeddedBrowserRequestContext
): Promise<void> {
  await invokeDesktopHost<void>('browser.navigate', {
    label,
    url,
    ...(context?.source && { source: context.source }),
    ...(context?.agentAttributed && { agentAttributed: true }),
  })
}

export async function reloadEmbeddedBrowser(
  label = DEFAULT_EMBEDDED_BROWSER_LABEL,
  options?: { ignoreCache?: boolean } & EmbeddedBrowserRequestContext
): Promise<void> {
  await invokeDesktopHost<void>('browser.reload', {
    label,
    ...(options?.ignoreCache ? { ignoreCache: true } : {}),
    ...(options?.source && { source: options.source }),
    ...(options?.agentAttributed && { agentAttributed: true }),
  })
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
  toLabel = DEFAULT_EMBEDDED_BROWSER_LABEL,
  ownerLabel?: string
): Promise<void> {
  await invokeDesktopHost<void>('browser.relabel', { fromLabel, toLabel, ownerLabel })
}

export async function migrateEmbeddedBrowserLabel(
  fromLabel: string,
  toLabel: string,
  options: { waitForSource: boolean; signal?: AbortSignal; ownerLabel?: string }
): Promise<void> {
  const deadline = Date.now() + EMBEDDED_BROWSER_RELABEL_WAIT_TIMEOUT_MS
  while (!options.signal?.aborted) {
    try {
      await relabelEmbeddedBrowser(fromLabel, toLabel, options.ownerLabel)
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
    ownerLabel?: string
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
      ownerLabel: mapping.ownerLabel,
      signal: options.signal,
    })
    if (options.signal?.aborted) return
    options.onMigrated(mapping)
  }
}

export async function setEmbeddedBrowserActiveTab(
  baseLabel: string,
  activeTabLabel: string | null,
  foreground = false
): Promise<void> {
  await invokeDesktopHost<void>('browser.setActiveTab', { baseLabel, activeTabLabel, foreground })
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

export async function closeEmbeddedBrowsers(
  browsers: Iterable<{ label: string; nativeLabel?: string | null }>
): Promise<void> {
  const targets: { label: string; nativeLabel: string }[] = []
  for (const { label, nativeLabel } of browsers) {
    // Unmount releases an unattached view. A logical label alone can refer to a replacement.
    if (label && nativeLabel) targets.push({ label, nativeLabel })
  }
  if (targets.length) await invokeDesktopHost<void>('browser.closeMany', { targets })
}

export async function clearEmbeddedBrowserData(
  kinds?: EmbeddedBrowserDataKind[],
  range?: import('../../electron/src/shared/browser-profile').BrowserDataRange
): Promise<number> {
  return invokeDesktopHost<number>('browser.clearData', {
    dataKinds: kinds ?? null,
    ...(range && { range }),
  })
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
