import { getScrollViewportElement } from './scrollViewportElement'
import {
  createConversationSearchPerformanceCapture,
  sanitizeSearchScriptDetail,
} from './conversationSearchPerformance'
export { setConversationFrameProbeEnabled } from './conversationFrameProbe'

// Capture only the layout window around reader input; idle rendering does no diagnostic DOM reads.
const CAPTURE_WINDOW_MS = 10_000
const MAX_EVENTS = 400
// These keys must carry only measurements or flags, never user text.
const SAFE_DETAIL_KEYS = new Set([
  'scrollerId',
  'rowIndex',
  'chunkIndex',
  'contentLength',
  'lineCount',
  'eager',
  'nearViewport',
  'rendered',
  'reservedHeight',
  'retainedHeight',
  'height',
  'previousHeight',
  'heightDelta',
  'width',
  'previousWidth',
  'virtualizerEnabled',
  'pendingResize',
  'intersection',
  'elapsedMs',
  'rootHeight',
  'intersectionHeight',
  'targetTop',
  'scrollerTop',
  'scrollerHeight',
  'previousSize',
  'measuredSize',
  'sizeDelta',
  'totalSize',
  'rowStart',
  'rowEnd',
  'rangeStart',
  'rangeEnd',
  'renderedCount',
  'scrollTop',
  'scrollHeight',
  'clientHeight',
  'clientWidth',
  'scrolling',
  'estimatedSize',
  'deltaY',
  'paused',
  'hasAnchor',
  'anchorIndex',
  'anchorOffset',
  'previousAnchorOffset',
  'readerScrollTop',
  'correction',
  'appliedCorrection',
  'layoutChanged',
  'sampled',
  'streaming',
  'frameTimeMs',
  'connected',
  'anchorNodeId',
  'textOffset',
  'textRectFound',
  'anchorTop',
  'anchorHeight',
  'sampledAnchorOffset',
  'sampledScrollTop',
  'selfScrollOffset',
  'rangeClampOffset',
  'expectedAnchorOffset',
  'frameShift',
  'trackedNodeId',
  'trackedTextOffset',
  'trackedConnected',
  'trackedTextRectFound',
  'trackedRowIndex',
  'samePoint',
  'trackedAnchorOffset',
  'previousFrameAnchorOffset',
  'frameScrollTopDelta',
  'frameLayoutShift',
  'writeSource',
  'previousScrollTop',
  'targetScrollTop',
  'lastWheelDeltaY',
  'lastWheelAgeMs',
  'reportedOffset',
  'virtualOffset',
  'rawScrollOffset',
  'virtualScrollOffset',
  'virtualMaximumOffset',
  'nativeMaximumOffset',
  'queryLength',
  'inputSequence',
  'eventDelayMs',
  'messageCount',
  'matchCount',
  'targetChanged',
  'queryPending',
  'historyLoading',
  'historyIncomplete',
  'historyPending',
  'historyFailed',
  'requestFailed',
  'locationFailed',
  'loading',
  'loadingMoreBefore',
  'startTime',
  'blockingDuration',
  'renderTailMs',
  'styleLayoutTailMs',
  'scriptDuration',
  'scriptCount',
  'forcedStyleAndLayoutDuration',
  'frameStartTime',
  'executionStart',
  'sourceCharPosition',
  'diagramContentId',
  'diagramInstanceId',
  'diagramRenderId',
  'mermaid',
  'darkTheme',
  'fullscreen',
  'failed',
  'timedOut',
  'cacheHit',
  'layoutIsolated',
  'phase',
  'smooth',
  'pendingRowCount',
  'frameRestoreCount',
  'measurementProgressVersion',
  'yielded',
  'yieldReason',
  'batchWaitMs',
  'renderCount',
  'presentationActiveRenderCount',
  'presentationInactiveRenderCount',
])

// Keep the first calls per component so a busy child cannot crowd out its parent.
const MAX_RENDER_OFFSETS = 64
const COMPONENT_RENDER_LABELS = [
  'desktop-workbench-pane-model',
  'buffered-chat-input',
  'chat-input',
  'model-selector',
  'desktop-sidebar-content',
  'sidebar-task-row',
  'sidebar-task-row-content',
  'sidebar-runtime-task-status',
  'workbench-context-providers',
  'workbench-reminder-provider',
  'message-list',
  'assistant-row',
  'assistant-message',
  'reply-markdown',
  'markdown-block',
  'assistant-message-content',
  'tool-blocks-display',
  'live-processing-preview',
  'live-processing-preview-row',
] as const
const COMPONENT_RENDER_PHASES = [
  'idle',
  'single-task',
  'concurrent-conversation',
  'concurrent-pending',
] as const
type ComponentRenderLabel = (typeof COMPONENT_RENDER_LABELS)[number]
type ComponentRenderPhase = (typeof COMPONENT_RENDER_PHASES)[number]
interface ComponentRenderCounts {
  renderCount: number
  presentationActiveRenderCount: number
  presentationInactiveRenderCount: number
}
interface ComponentRenderPhaseSnapshot {
  phase: ComponentRenderPhase
  startedAtMs: number
  endedAtMs: number | null
  components: Record<ComponentRenderLabel, ComponentRenderCounts>
  renderOffsetsMs?: Partial<Record<ComponentRenderLabel, number[]>>
}
let componentRenderCapture: {
  startedAtUnixMs: number
  current: ComponentRenderPhaseSnapshot | null
  phases: Partial<Record<ComponentRenderPhase, ComponentRenderPhaseSnapshot>>
} | null = null

/** Opt in only from the isolated renderer capture, independently of reader-input diagnostics. */
export function startComponentRenderDiagnosticCapture(): void {
  componentRenderCapture = { startedAtUnixMs: Date.now(), current: null, phases: {} }
}

export function setComponentRenderDiagnosticPhase(marker: string): void {
  const capture = componentRenderCapture
  if (!capture) return
  for (const phase of COMPONENT_RENDER_PHASES) {
    if (marker === `${phase}-end`) {
      if (capture.current?.phase === phase) {
        capture.current.endedAtMs = performance.now()
        capture.current = null
      }
      return
    }
    if (marker !== `${phase}-start`) continue
    if (capture.phases[phase]) return
    const components = Object.fromEntries(
      COMPONENT_RENDER_LABELS.map(label => [
        label,
        { renderCount: 0, presentationActiveRenderCount: 0, presentationInactiveRenderCount: 0 },
      ])
    ) as Record<ComponentRenderLabel, ComponentRenderCounts>
    capture.current = { phase, startedAtMs: performance.now(), endedAtMs: null, components }
    if (phase === 'single-task') capture.current.renderOffsetsMs = {}
    capture.phases[phase] = capture.current
    return
  }
}

/** Count function-body calls, including React retries; these are not commits or CPU costs. */
export function recordComponentRenderDiagnostic(
  label: ComponentRenderLabel,
  presentationActive?: boolean
): void {
  const phase = componentRenderCapture?.current
  if (!phase || !Object.prototype.hasOwnProperty.call(phase.components, label)) return
  const counts = phase.components[label]
  if (phase.renderOffsetsMs && counts.renderCount < MAX_RENDER_OFFSETS) {
    const offsets = (phase.renderOffsetsMs[label] ??= [])
    offsets.push(performance.now() - phase.startedAtMs)
  }
  counts.renderCount++
  if (presentationActive === true) counts.presentationActiveRenderCount++
  if (presentationActive === false) counts.presentationInactiveRenderCount++
}

export function stopComponentRenderDiagnosticCapture() {
  const capture = componentRenderCapture
  componentRenderCapture = null
  if (!capture) return null
  const phases = COMPONENT_RENDER_PHASES.flatMap(phase => {
    const snapshot = capture.phases[phase]
    return snapshot
      ? [
          {
            phase,
            startedAtMs: snapshot.startedAtMs,
            endedAtMs: snapshot.endedAtMs,
            ...(snapshot.renderOffsetsMs && { renderOffsetsMs: snapshot.renderOffsetsMs }),
            components: Object.fromEntries(
              COMPONENT_RENDER_LABELS.map(label => [
                label,
                sanitizeDiagnosticDetails(snapshot.components[label]),
              ])
            ),
          },
        ]
      : []
  })
  return {
    schemaVersion: 1,
    startedAtUnixMs: capture.startedAtUnixMs,
    stoppedAtUnixMs: Date.now(),
    timeOriginMs: performance.timeOrigin,
    complete:
      phases.length === COMPONENT_RENDER_PHASES.length &&
      phases.every(phase => phase.endedAtMs !== null),
    phases,
  }
}

export type ConversationDiagnosticEventName =
  | 'search-navigation-phase'
  | 'scroll-input'
  | 'scroll-position'
  | 'anchor-sample'
  | 'anchor-lost'
  | 'anchor-correction'
  | 'anchor-frame'
  | 'scroll-write'
  | 'layout-change'
  | 'virtual-measurement'
  | 'virtual-measurement-batch'
  | 'virtual-range'
  | 'virtual-scroll-deferred'
  | 'virtual-scroll-yield'
  | 'markdown-intersection'
  | 'markdown-layout'
  | 'markdown-unmounted'
  | 'search-delete'
  | 'search-input'
  | 'search-debounce'
  | 'search-transcript-request'
  | 'search-hydration-request'
  | 'search-commit'
  | 'search-frame'
  | 'search-index'
  | 'search-match'
  | 'search-target-commit'
  | 'search-target-effect'
  | 'search-highlights'
  | 'search-layout'
  | 'search-scroll-render'
  | 'search-virtual-render'
  | 'search-navigation-cancel'
  | 'search-long-task'
  | 'search-long-frame'
  | 'search-slow-script'
  | 'search-diagram-activate'
  | 'search-diagram-mount'
  | 'search-diagram-unmount'
  | 'search-diagram-viewer-start'
  | 'search-diagram-viewer-result'
  | 'search-diagram-viewer-stop'

export interface ConversationDiagnosticEvent {
  sequence: number
  timestampUnixMs: number
  elapsedMs: number
  name: ConversationDiagnosticEventName
  details: Record<string, number | boolean | string | null>
}

const events: ConversationDiagnosticEvent[] = []
let captureUntil = 0
let nextSequence = 1
let nextEventIndex = 0
let droppedEventCount = 0
let startedAt = performance.now()
let startedAtUnixMs = Date.now()
let scrollerIds = new WeakMap<Element, number>()
let nextScrollerId = 1
let wheelInputs = new WeakMap<HTMLElement, { deltaY: number; timeMs: number }>()
const searchPerformanceCapture = createConversationSearchPerformanceCapture(
  recordConversationDiagnostic,
  CAPTURE_WINDOW_MS
)

export function startConversationDiagnosticCapture(): void {
  captureUntil = performance.now() + CAPTURE_WINDOW_MS
}

export function isConversationDiagnosticsEnabled(): boolean {
  return performance.now() < captureUntil
}

export const getConversationDiagnosticScroller = getScrollViewportElement

export function getConversationDiagnosticWheelInput(scroller: HTMLElement): {
  lastWheelDeltaY: number | null
  lastWheelAgeMs: number | null
} {
  const input = wheelInputs.get(scroller)
  return {
    lastWheelDeltaY: input?.deltaY ?? null,
    lastWheelAgeMs: input ? performance.now() - input.timeMs : null,
  }
}

export function getConversationDiagnosticContext(element: Element | null): {
  scrollerId: number
  rowIndex: number
} {
  const scroller = getConversationDiagnosticScroller(element)
  let scrollerId = scroller ? scrollerIds.get(scroller) : 0
  if (scroller && scrollerId === undefined) {
    scrollerId = nextScrollerId++
    scrollerIds.set(scroller, scrollerId)
  }
  const index = element?.closest<HTMLElement>('[data-index]')?.dataset.index
  const rowIndex = index === undefined ? -1 : Number(index)
  return {
    scrollerId: scrollerId ?? 0,
    rowIndex: Number.isInteger(rowIndex) ? rowIndex : -1,
  }
}

export function recordConversationDiagnostic(
  name: ConversationDiagnosticEventName,
  details: Record<string, unknown> = {}
): void {
  if (!isConversationDiagnosticsEnabled()) return
  if (name === 'search-input' || name === 'search-delete') searchPerformanceCapture.capture()
  const sanitized = sanitizeDiagnosticDetails(details, name === 'search-slow-script')
  const event = {
    sequence: nextSequence++,
    timestampUnixMs: Date.now(),
    elapsedMs: round(performance.now() - startedAt),
    name,
    details: sanitized,
  }
  if (events.length < MAX_EVENTS) {
    events.push(event)
  } else {
    events[nextEventIndex] = event
    nextEventIndex = (nextEventIndex + 1) % MAX_EVENTS
    droppedEventCount++
  }
  if (name.startsWith('search-')) {
    // The Electron host persists only this sanitized diagnostic prefix.
    console.info(`[Wework] Conversation search diagnostic ${JSON.stringify(event)}`)
  }
}

function sanitizeDiagnosticDetails(details: object, scriptDetails = false) {
  const sanitized: ConversationDiagnosticEvent['details'] = {}
  for (const [key, value] of Object.entries(details)) {
    if (scriptDetails && typeof value === 'string') {
      const safeValue = sanitizeSearchScriptDetail(key, value)
      if (safeValue !== undefined) sanitized[key] = safeValue
      continue
    }
    if (!SAFE_DETAIL_KEYS.has(key)) continue
    if (value === null || typeof value === 'boolean') sanitized[key] = value
    if (typeof value === 'number' && Number.isFinite(value)) sanitized[key] = round(value)
  }
  return sanitized
}

export function getConversationDiagnosticsSnapshot() {
  if (events.length === 0) return null
  const ordered =
    nextEventIndex === 0
      ? events
      : [...events.slice(nextEventIndex), ...events.slice(0, nextEventIndex)]
  return {
    schemaVersion: 1 as const,
    capturedAtUnixMs: Date.now(),
    sessionStartedAtUnixMs: startedAtUnixMs,
    captureWindowMs: CAPTURE_WINDOW_MS,
    droppedEventCount,
    events: ordered.map(event => ({
      ...event,
      details: { ...event.details },
    })),
  }
}

export function recordConversationScrollDiagnostic(
  name: ConversationDiagnosticEventName,
  scroller: HTMLElement | null,
  details: Record<string, unknown>
): void {
  if (!scroller || !isConversationDiagnosticsEnabled()) return
  if (
    name === 'scroll-input' &&
    typeof details.deltaY === 'number' &&
    Number.isFinite(details.deltaY)
  ) {
    // Both the pane and its external viewport can receive the same wheel event. Keep only the
    // latest direction, rather than accumulating deltas that would count such input twice.
    wheelInputs.set(scroller, {
      deltaY: details.deltaY,
      timeMs: performance.now(),
    })
  }
  recordConversationDiagnostic(name, {
    ...getConversationDiagnosticContext(scroller),
    scrollTop: scroller.scrollTop,
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
    clientWidth: scroller.clientWidth,
    ...details,
  })
}

export function resetConversationDiagnosticsForTest(): void {
  searchPerformanceCapture.stop()
  events.splice(0)
  captureUntil = 0
  nextSequence = 1
  nextEventIndex = 0
  droppedEventCount = 0
  startedAt = performance.now()
  startedAtUnixMs = Date.now()
  scrollerIds = new WeakMap()
  nextScrollerId = 1
  wheelInputs = new WeakMap()
  componentRenderCapture = null
}

function round(value: number): number {
  return Math.round(value * 100) / 100
}
