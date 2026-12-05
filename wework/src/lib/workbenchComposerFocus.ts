export const WORKBENCH_NEW_CHAT_FOCUS_EVENT = 'wework:focus-new-chat-composer'
export const WORKBENCH_NEW_CHAT_STARTED_EVENT = 'wework:new-chat-started'
export const WORKBENCH_NEW_CHAT_REQUEST_EVENT = 'wework:request-new-chat'
export const WORKBENCH_COMPOSER_FOCUS_EVENT = 'wework:focus-composer'

export interface WorkbenchComposerFocusDetail {
  scopeKey: string
}

export interface NewWorkbenchChatOptions {
  initialInput?: string
  localDeviceId?: string
}

interface PendingWorkbenchComposerFocus {
  scopeKey: string
  consumers: Set<symbol>
  expiresAt: number | null
}

const WORKBENCH_COMPOSER_FOCUS_TTL_MS = 2_000
const WORKBENCH_COMPOSER_FOCUS_RETRY_MS = 16
let pendingWorkbenchComposerFocus: PendingWorkbenchComposerFocus | null = null
const pendingNewChatScopes = new Set<string>()
let pendingWorkbenchNewChat: NewWorkbenchChatOptions | null = null

export function requestWorkbenchNewChat(options: NewWorkbenchChatOptions = {}) {
  pendingWorkbenchNewChat = options
  window.dispatchEvent(new Event(WORKBENCH_NEW_CHAT_REQUEST_EVENT))
}

export function consumeWorkbenchNewChatRequest() {
  const pending = pendingWorkbenchNewChat
  pendingWorkbenchNewChat = null
  return pending
}

export function focusComposerAtEnd(element: HTMLElement | null | undefined) {
  if (!element) return
  element.focus()
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    element.setSelectionRange(element.value.length, element.value.length)
    return
  }
  if (!element.isContentEditable) return
  const selection = window.getSelection()
  if (!selection) return
  const range = document.createRange()
  range.selectNodeContents(element)
  range.collapse(false)
  selection.removeAllRanges()
  selection.addRange(range)
}

export function focusTerminalUnlessComposerFocusRequested(
  terminalInput: Pick<HTMLElement, 'focus'> | null | undefined
) {
  if (getPendingWorkbenchComposerFocus()) return
  const activeElement = document.activeElement
  if (
    activeElement instanceof HTMLElement &&
    activeElement.closest('[data-testid="chat-message-input"]')
  ) {
    return
  }
  terminalInput?.focus({ preventScroll: true })
}

export function consumeNewChatComposerRequest(workspaceTabId?: string) {
  return pendingNewChatScopes.delete(workspaceTabId ?? 'main')
}

export function requestNewChatComposerFocus(workspaceTabId?: string) {
  pendingNewChatScopes.add(workspaceTabId ?? 'main')
  window.dispatchEvent(new Event(WORKBENCH_NEW_CHAT_STARTED_EVENT))
  window.requestAnimationFrame(() => {
    window.dispatchEvent(new Event(WORKBENCH_NEW_CHAT_FOCUS_EVENT))
  })
}

export function requestWorkbenchComposerFocus(
  scopeKey: string,
  { retryUntilMounted = true }: { retryUntilMounted?: boolean } = {}
) {
  const previous = getPendingWorkbenchComposerFocus()
  if (!retryUntilMounted && previous?.scopeKey === scopeKey) {
    dispatchPendingWorkbenchComposerFocusRequest()
    return
  }
  const pending: PendingWorkbenchComposerFocus = {
    scopeKey,
    consumers: new Set<symbol>(),
    expiresAt: Date.now() + WORKBENCH_COMPOSER_FOCUS_TTL_MS,
  }
  pendingWorkbenchComposerFocus = pending
  if (retryUntilMounted) {
    dispatchUntilWorkbenchComposerFocusConsumed(pending)
  } else {
    dispatchPendingWorkbenchComposerFocusRequest()
    if (pendingWorkbenchComposerFocus === pending) pendingWorkbenchComposerFocus = previous
  }
}

export function dispatchPendingWorkbenchComposerFocusRequest() {
  const pending = getPendingWorkbenchComposerFocus()
  if (!pending) return
  window.dispatchEvent(
    new CustomEvent<WorkbenchComposerFocusDetail>(WORKBENCH_COMPOSER_FOCUS_EVENT, {
      detail: { scopeKey: pending.scopeKey },
    })
  )
}

export function consumeWorkbenchComposerFocusRequest(scopeKey: string, consumerId: symbol) {
  const pending = getPendingWorkbenchComposerFocus()
  if (!pending || pending.scopeKey !== scopeKey) return false
  if (pending.consumers.has(consumerId)) return false
  pending.consumers.add(consumerId)
  if (pending.consumers.size > 1) {
    pendingWorkbenchComposerFocus = null
  }
  return true
}

export function hasWorkbenchComposerFocusRequest(scopeKey: string, consumerId: symbol) {
  const pending = getPendingWorkbenchComposerFocus()
  if (!pending || pending.scopeKey !== scopeKey) return false
  return !pending.consumers.has(consumerId)
}

function getPendingWorkbenchComposerFocus() {
  const pending = pendingWorkbenchComposerFocus
  if (!pending) return null
  if (pending.expiresAt !== null && pending.expiresAt < Date.now()) {
    pendingWorkbenchComposerFocus = null
    return null
  }
  return pending
}

function dispatchUntilWorkbenchComposerFocusConsumed(pending: PendingWorkbenchComposerFocus) {
  if (typeof window === 'undefined') return
  window.requestAnimationFrame(() => {
    if (getPendingWorkbenchComposerFocus() !== pending || pending.consumers.size > 0) return
    dispatchPendingWorkbenchComposerFocusRequest()
    window.setTimeout(
      () => dispatchUntilWorkbenchComposerFocusConsumed(pending),
      WORKBENCH_COMPOSER_FOCUS_RETRY_MS
    )
  })
}
