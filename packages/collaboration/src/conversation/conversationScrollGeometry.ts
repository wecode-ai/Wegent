import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import { createLastHistoryIndex } from '@wegent/chat-core/runtime-conversation-turns'
import { isAutomatedRuntimeUserMessage } from '@wegent/chat-core/runtime-user-input'

import {
  cacheConversationScrollSnapshot,
  getConversationScrollSnapshot,
  type ConversationScrollSnapshot,
  type ConversationViewportAnchor,
} from './conversationViewportCache'
import { getDistanceFromBottom } from './conversationViewportScroll'
import {
  CONVERSATION_SCROLL_WRITE_SOURCE,
  recordConversationScrollWrite,
} from './conversationScrollWrite'

import {
  SCROLLED_TO_BOTTOM_THRESHOLD,
  SCROLL_ANCHOR_SELECTOR,
  type UserViewportAnchor,
} from './scrollableMessageTypes'
export function scrollPositionKey(
  conversationKey: string | number | null | undefined
): string | null {
  return conversationKey == null ? null : String(conversationKey)
}

export function setConversationScrollSnapshot(key: string, snapshot: ConversationScrollSnapshot) {
  cacheConversationScrollSnapshot(key, snapshot)
}

export function getInitialDistanceFromBottomPx(key: string | null): number {
  if (key === null) return 0
  const distance = getConversationScrollSnapshot(key)?.distanceFromBottomPx
  return typeof distance === 'number' && Number.isFinite(distance) ? Math.max(0, distance) : 0
}

export function createUserViewportAnchor(
  scroller: HTMLElement,
  content: HTMLElement
): UserViewportAnchor | null {
  const scrollerRect = scroller.getBoundingClientRect()
  const visibleAnchor = Array.from(
    content.querySelectorAll<HTMLElement>(SCROLL_ANCHOR_SELECTOR)
  ).find(anchor => {
    const rect = anchor.getBoundingClientRect()
    return rect.bottom > scrollerRect.top && rect.top < scrollerRect.bottom
  })
  if (!visibleAnchor) return null

  const message = visibleAnchor.closest<HTMLElement>('[data-message-id]')
  const messageId = message?.dataset.messageId
  if (!message || !messageId) return null
  const item = visibleAnchor.closest<HTMLElement>(
    '[data-runtime-item-id], [data-processing-block-id]'
  )
  const itemId = item?.dataset.runtimeItemId ?? item?.dataset.processingBlockId ?? null
  const chunk = visibleAnchor.closest<HTMLElement>('[data-markdown-chunk-index]')
  const scope = chunk ?? item ?? message
  const anchorIndex = Array.from(
    scope.querySelectorAll<HTMLElement>(SCROLL_ANCHOR_SELECTOR)
  ).indexOf(visibleAnchor)
  if (anchorIndex < 0) return null
  const textPosition = getViewportTextPosition(visibleAnchor, scrollerRect)

  return {
    messageId,
    itemId,
    chunkIndex: chunk?.dataset.markdownChunkIndex ?? null,
    text: visibleAnchor.textContent ?? '',
    element: visibleAnchor,
    anchorIndex,
    offsetFromScrollerTop:
      (textPosition?.rect.top ?? visibleAnchor.getBoundingClientRect().top) - scrollerRect.top,
    textOffset: textPosition?.offset ?? null,
    scrollTopPx: scroller.scrollTop,
  }
}

export function findUserViewportAnchor(
  content: HTMLElement,
  anchor: UserViewportAnchor
): HTMLElement | null {
  // Windowed Markdown inserts and removes preceding semantic anchors as chunks render. An ordinal
  // can then identify another paragraph even though the reader's original node is still mounted.
  const element = anchor.element
  const message = element.closest<HTMLElement>('[data-message-id]')
  const currentItem = element.closest<HTMLElement>(
    '[data-runtime-item-id], [data-processing-block-id]'
  )
  const sameItem =
    (currentItem?.dataset.runtimeItemId ?? currentItem?.dataset.processingBlockId ?? null) ===
    anchor.itemId
  if (
    content.contains(element) &&
    message?.dataset.messageId === anchor.messageId &&
    element.matches(SCROLL_ANCHOR_SELECTOR) &&
    sameItem
  )
    return element
  if (anchor.itemId === null && anchor.chunkIndex === null) return null
  return findConversationViewportAnchor(content, anchor)
}

function findConversationAnchorScope(
  content: HTMLElement,
  anchor: ConversationViewportAnchor
): HTMLElement | null {
  const item = findMessageItem(content, anchor.messageId, anchor.itemId)
  if (anchor.chunkIndex === null) return item
  return findMarkdownChunk(item, anchor.chunkIndex)
}

export function isConversationAnchorChunk(
  chunk: HTMLElement,
  anchor: ConversationViewportAnchor
): boolean {
  const message = chunk.closest<HTMLElement>('[data-message-id]')
  if (
    anchor.chunkIndex === null ||
    chunk.dataset.markdownChunkIndex !== anchor.chunkIndex ||
    message?.dataset.messageId !== anchor.messageId
  )
    return false
  if (anchor.itemId === null) return findMarkdownChunk(message, anchor.chunkIndex) === chunk
  const item = chunk.closest<HTMLElement>('[data-runtime-item-id], [data-processing-block-id]')
  return (
    (item?.dataset.runtimeItemId ?? item?.dataset.processingBlockId) === anchor.itemId &&
    findMarkdownChunk(item, anchor.chunkIndex) === chunk
  )
}

function findMarkdownChunk(scope: HTMLElement | null, chunkIndex: string): HTMLElement | null {
  return (
    Array.from(scope?.querySelectorAll<HTMLElement>('[data-markdown-chunk-index]') ?? []).find(
      chunk => chunk.dataset.markdownChunkIndex === chunkIndex
    ) ?? null
  )
}

function findConversationViewportAnchor(
  content: HTMLElement,
  anchor: ConversationViewportAnchor,
  scope = findConversationAnchorScope(content, anchor)
): HTMLElement | null {
  const candidate = scope?.querySelectorAll<HTMLElement>(SCROLL_ANCHOR_SELECTOR)[anchor.anchorIndex]
  // Resolve only the same paragraph in the same item/chunk; a message-wide
  // ordinal can identify unrelated text after preceding Markdown chunks mount.
  // Appending streamed text preserves all previously sampled character positions.
  return candidate && matchesAnchorText(candidate, anchor.text) ? candidate : null
}

export function matchesAnchorText(element: HTMLElement, saved: string): boolean {
  const text = element.textContent ?? ''
  return text === saved || (saved.length > 0 && text.startsWith(saved))
}

function findMessageItem(
  content: HTMLElement,
  messageId: string,
  itemId: string | null
): HTMLElement | null {
  const message = Array.from(content.querySelectorAll<HTMLElement>('[data-message-id]')).find(
    element => element.dataset.messageId === messageId
  )
  if (!message || itemId === null) return message ?? null
  return (
    Array.from(
      message.querySelectorAll<HTMLElement>('[data-runtime-item-id], [data-processing-block-id]')
    ).find(
      element => (element.dataset.runtimeItemId ?? element.dataset.processingBlockId) === itemId
    ) ?? null
  )
}

export function getViewportTextPosition(
  element: HTMLElement,
  scrollerRect: DOMRect
): { offset: number; rect: DOMRect } | null {
  const elementRect = element.getBoundingClientRect()
  const y = Math.max(elementRect.top + 1, scrollerRect.top + 1)
  const left = Math.max(elementRect.left + 1, scrollerRect.left + 1)
  const right = Math.min(elementRect.right - 1, scrollerRect.right - 1)
  if (right < left) return null

  const documentWithCaretRange = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null
  }
  const xCandidates = [left, (left + right) / 2, right]
  for (const x of xCandidates) {
    const range = documentWithCaretRange.caretRangeFromPoint?.(x, y)
    if (!range || !element.contains(range.startContainer)) continue
    const offset = getTextOffset(element, range.startContainer, range.startOffset)
    if (offset === null) continue
    const rect = getTextOffsetRect(element, offset, y)
    if (rect) return { offset, rect }
  }
  return null
}

export function getTextOffset(
  root: HTMLElement,
  target: Node,
  targetOffset: number
): number | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let offset = 0
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node === target) {
      return offset + Math.min(targetOffset, node.textContent?.length ?? 0)
    }
    offset += node.textContent?.length ?? 0
  }
  return null
}

export function getTextOffsetRect(
  root: HTMLElement,
  textOffset: number,
  targetY?: number
): DOMRect | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let remainingOffset = textOffset
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const textLength = node.textContent?.length ?? 0
    if (remainingOffset > textLength) {
      remainingOffset -= textLength
      continue
    }
    if (textLength === 0) continue

    const startOffset = Math.min(remainingOffset, textLength - 1)
    const range = document.createRange()
    range.setStart(node, startOffset)
    range.setEnd(node, startOffset + 1)
    const rects = Array.from(range.getClientRects())
    if (rects.length === 0) return null
    if (targetY === undefined) return rects[0] ?? null
    return (
      rects.find(rect => rect.top <= targetY && rect.bottom >= targetY) ??
      rects.reduce((closest, rect) =>
        Math.abs(rect.top - targetY) < Math.abs(closest.top - targetY) ? rect : closest
      )
    )
  }
  return null
}

export function createScrollSnapshot(
  scroller: HTMLElement,
  sampledAnchor?: UserViewportAnchor
): ConversationScrollSnapshot {
  const distanceFromBottomPx = getDistanceFromBottom(scroller)
  const pinnedToBottom = distanceFromBottomPx <= SCROLLED_TO_BOTTOM_THRESHOLD
  const sample = pinnedToBottom
    ? null
    : (sampledAnchor ?? createUserViewportAnchor(scroller, scroller))
  const anchor = sample ? snapshotViewportAnchor(sample) : undefined
  return {
    distanceFromBottomPx,
    pinnedToBottom,
    ...(anchor ? { anchor } : {}),
  }
}

function snapshotViewportAnchor(anchor: UserViewportAnchor): ConversationViewportAnchor {
  return {
    messageId: anchor.messageId,
    itemId: anchor.itemId,
    chunkIndex: anchor.chunkIndex,
    anchorIndex: anchor.anchorIndex,
    text: anchor.text,
    textOffset: anchor.textOffset,
    offsetFromScrollerTop: anchor.offsetFromScrollerTop,
  }
}

export function restoreConversationAnchor(
  scroller: HTMLElement,
  snapshot: ConversationScrollSnapshot
): boolean {
  const anchor = snapshot.anchor
  if (!anchor || snapshot.pinnedToBottom) return false
  const scope = findConversationAnchorScope(scroller, anchor)
  const root = findConversationViewportAnchor(scroller, anchor, scope)
  // Estimated row heights can put the saved chunk outside the viewport on reopen.
  // Bring its placeholder into view so windowing can materialize the real text.
  const placeholder =
    !root && anchor.chunkIndex !== null && scope?.matches('[data-markdown-window-placeholder]')
  const rect = root
    ? anchor.textOffset === null
      ? root.getBoundingClientRect()
      : getTextOffsetRect(root, anchor.textOffset)
    : placeholder
      ? scope?.getBoundingClientRect()
      : null
  if (!rect) return false
  const correction =
    rect.top - scroller.getBoundingClientRect().top - (root ? anchor.offsetFromScrollerTop : 0)
  if (Math.abs(correction) < 0.5) return root !== null
  const target = scroller.scrollTop + correction
  recordConversationScrollWrite(
    scroller,
    CONVERSATION_SCROLL_WRITE_SOURCE.layoutAnchor,
    target,
    () => {
      scroller.scrollTop = target
    }
  )
  return root !== null
}

export const lastUserMessageIndex = createLastHistoryIndex<WorkbenchMessage>(
  message => message.role === 'user'
)
// A host notification can arrive in the same render as a manual send. Index
// human intent separately from the last user row used for editing.
export const lastHumanMessageIndex = createLastHistoryIndex<WorkbenchMessage>(
  message => message.role === 'user' && !isAutomatedRuntimeUserMessage(message)
)
export const lastHumanGuidanceIndex = createLastHistoryIndex<WorkbenchMessage>(
  message => message.runtimeGuidance === true && !isAutomatedRuntimeUserMessage(message)
)

export function getMaximumScrollOffset(element: HTMLElement): number {
  return Math.max(0, element.scrollHeight - element.clientHeight)
}
