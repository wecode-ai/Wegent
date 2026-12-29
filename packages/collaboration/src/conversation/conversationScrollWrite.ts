import {
  getConversationDiagnosticContext,
  isConversationDiagnosticsEnabled,
  recordConversationDiagnostic,
} from './conversationDiagnostics'

export const SCROLLBAR_DRAG_POSITION_EVENT = 'ui-sdk:scrollbar-drag-position'

// Numeric sources keep exported diagnostics free of application strings and identify each owner.
// 1: virtualizer; 3: shared bottom-distance writer;
// 4: shared content-position writer; 5: controller bottom follow;
// 6: layout/reader anchor restoration.
export const CONVERSATION_SCROLL_WRITE_SOURCE = {
  virtualizerOffset: 1,
  distanceFromBottom: 3,
  contentPosition: 4,
  controllerBottom: 5,
  layoutAnchor: 6,
} as const

export type ConversationScrollWriteSource =
  (typeof CONVERSATION_SCROLL_WRITE_SOURCE)[keyof typeof CONVERSATION_SCROLL_WRITE_SOURCE]

export interface ConversationScrollWriteEvent {
  offset: number
  source: ConversationScrollWriteSource
  instant: boolean
}

export function isLayoutRestoreScrollWriteSource(source: ConversationScrollWriteSource): boolean {
  return (
    source === CONVERSATION_SCROLL_WRITE_SOURCE.distanceFromBottom ||
    source === CONVERSATION_SCROLL_WRITE_SOURCE.layoutAnchor
  )
}

const offsetObservers = new WeakMap<HTMLElement, (event: ConversationScrollWriteEvent) => void>()
const intentResetObservers = new WeakMap<HTMLElement, () => void>()

export function observeConversationScrollWrites(
  element: HTMLElement,
  onWrite: (event: ConversationScrollWriteEvent) => void
): () => void {
  offsetObservers.set(element, onWrite)
  return () => {
    if (offsetObservers.get(element) === onWrite) offsetObservers.delete(element)
  }
}

export function observeConversationScrollIntentReset(
  element: HTMLElement,
  onReset: () => void
): () => void {
  intentResetObservers.set(element, onReset)
  return () => {
    if (intentResetObservers.get(element) === onReset) intentResetObservers.delete(element)
  }
}

export function notifyConversationScrollIntentReset(element: HTMLElement | null | undefined): void {
  if (!element) return
  intentResetObservers.get(element)?.()
}

export function recordConversationScrollWrite<T>(
  element: HTMLElement,
  writeSource: ConversationScrollWriteSource,
  targetScrollTop: number | null,
  write: () => T,
  behavior: ScrollBehavior = 'instant'
): T {
  const instant = behavior !== 'smooth'
  const diagnosticsEnabled = isConversationDiagnosticsEnabled()
  const fromVirtualizer =
    instant && writeSource === CONVERSATION_SCROLL_WRITE_SOURCE.virtualizerOffset
  if (!diagnosticsEnabled && fromVirtualizer) return write()
  const previousScrollTop = diagnosticsEnabled ? element.scrollTop : 0
  try {
    return write()
  } finally {
    const observer = fromVirtualizer ? undefined : offsetObservers.get(element)
    const scrollTop = observer || diagnosticsEnabled ? element.scrollTop : 0
    // Notify the virtualizer of programmatic writes even if the browser does not
    // deliver a native scroll event. The observer can coalesce writes in a commit.
    observer?.({ offset: scrollTop, source: writeSource, instant })
    if (diagnosticsEnabled) {
      const clientHeight = element.clientHeight
      recordConversationDiagnostic('scroll-write', {
        ...getConversationDiagnosticContext(element),
        writeSource,
        previousScrollTop,
        targetScrollTop,
        appliedCorrection: scrollTop - previousScrollTop,
        scrollTop,
        scrollHeight: element.scrollHeight,
        clientHeight,
        clientWidth: element.clientWidth,
        rootHeight: clientHeight,
        smooth: !instant,
      })
    }
  }
}
