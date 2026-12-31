import { splitCodexInlineVisualizations } from '@wegent/chat-core/codex-directives'
import type { RefObject } from 'react'
import { isHostActivityMessage } from './standInActivity'
import type { RuntimeTurnNavigationItem } from '@wegent/chat-core/runtime'
import { visibleRuntimeUserMessage } from '@wegent/chat-core/runtime-user-message'
import {
  USER_PREVIEW_LENGTH,
  RESPONSE_PREVIEW_LENGTH,
  SCROLL_OFFSET_PX,
  COLLAPSED_MARKER_WIDTH_PX,
  SECONDARY_MARKER_WIDTH_PX,
  NEARBY_MARKER_WIDTH_PX,
  EXPANDED_MARKER_WIDTH_PX,
  MARKER_ROW_HEIGHT_PX,
  MARKER_ROW_GAP_PX,
  MESSAGE_ANCHOR_SELECTOR,
} from './turnNavigationConstants'
import type {
  UserTurn,
  MessageTurnMarker,
  PendingScrollTarget,
  TurnVisibilityBounds,
  NavigationMessage,
} from './turnNavigationTypes'
import { getDistanceFromTop, getContentPositionForViewportY, getDistanceFromBottom } from './conversationViewportScroll'
export function buildUserTurnsForNavigation(
  messages: NavigationMessage[],
  navigation?: RuntimeTurnNavigationItem[]
): UserTurn[] {
  if (navigation === undefined) return buildUserTurns(messages)
  if (navigation.length === 0) return []

  const activityMessages = messages.filter(isHostActivityMessage)
  const activityIds = new Set(activityMessages.map(message => message.id))
  const activityTurns = new Set(activityMessages.map(message => message.turnId).filter(Boolean))
  const userTurns = new Set(
    messages
      .filter(message => message.role === 'user' && !isHostActivityMessage(message))
      .map(message => message.turnId)
  )
  return buildUserTurnsFromNavigation(
    navigation.filter(
      item =>
        !activityIds.has(item.userMessageId ?? item.id) &&
        !(
          item.userMessageId == null &&
          item.turnId &&
          activityTurns.has(item.turnId) &&
          !userTurns.has(item.turnId)
        )
    ),
    messages
  )
}

export function getUserTurnsSignature(turns: UserTurn[]) {
  return JSON.stringify(turns)
}

function buildUserTurns(messages: NavigationMessage[]): UserTurn[] {
  const turns: UserTurn[] = []
  const pendingResponsePreviewTurnIndexes: number[] = []
  messages.forEach((message, index) => {
    if (isHostActivityMessage(message)) return
    if (message.role !== 'user') {
      if (message.role === 'assistant' && pendingResponsePreviewTurnIndexes.length > 0) {
        const responsePreview = getAssistantPreview(message)
        pendingResponsePreviewTurnIndexes.forEach(turnIndex => {
          turns[turnIndex].responsePreview = responsePreview
        })
        pendingResponsePreviewTurnIndexes.length = 0
      }
      return
    }

    turns.push({
      id: message.id,
      runtimeGuidance: message.runtimeGuidance,
      turnId: message.turnId,
      turnIndex: turns.length,
      messageIndex:
        typeof message.runtimeMessageIndex === 'number' ? message.runtimeMessageIndex : index,
      promptPreview: getUserPromptPreview(message),
      responsePreview: '',
      cursor: null,
      loaded: true,
    })
    pendingResponsePreviewTurnIndexes.push(turns.length - 1)
  })

  return turns
}

function buildUserTurnsFromNavigation(
  navigation: RuntimeTurnNavigationItem[],
  messages: NavigationMessage[]
): UserTurn[] {
  const loadedTurns = buildUserTurns(messages)
  const loadedTurnsByIndex = new Map(loadedTurns.map(turn => [turn.messageIndex, turn]))
  const loadedTurnsById = new Map(loadedTurns.map(turn => [turn.id, turn]))
  const loadedTurnsByTurnId = new Map<string, UserTurn[]>()
  for (const turn of loadedTurns) {
    if (!turn.turnId) continue
    const users = loadedTurnsByTurnId.get(turn.turnId) ?? []
    users.push(turn)
    loadedTurnsByTurnId.set(turn.turnId, users)
  }
  const uniqueNavigation = deduplicateNavigationItems(navigation, loadedTurnsByIndex)
  // Native navigation indexes turns; transcript indexes are local to a page.
  // Keep guidance messages adjacent to their owning turn in navigation order.
  const positionByLoadedId = new Map<string, number>()
  for (const item of uniqueNavigation) {
    if (!item.turnId) continue
    const users = loadedTurnsByTurnId.get(item.turnId) ?? []
    const originalLoaded = item.userMessageId
      ? users.some(turn => turn.id === item.userMessageId)
      : users.some(turn => !turn.runtimeGuidance)
    const offset = originalLoaded ? 0 : 1
    users.forEach((turn, index) => {
      positionByLoadedId.set(
        turn.id,
        item.messageIndex + (index + offset) / (users.length + offset)
      )
    })
  }

  const navigationTurns = uniqueNavigation.map((item, index) => {
    const indexedTurn = loadedTurnsByIndex.get(item.messageIndex)
    const loadedTurn = item.userMessageId
      ? loadedTurnsById.get(item.userMessageId)
      : item.turnId
        ? (loadedTurnsByTurnId.get(item.turnId)?.find(turn => !turn.runtimeGuidance) ??
          (indexedTurn?.turnId || indexedTurn?.runtimeGuidance ? undefined : indexedTurn))
        : (loadedTurnsById.get(item.id) ?? loadedTurnsByIndex.get(item.messageIndex))
    const loadedMessageId =
      loadedTurn?.id ??
      (item.userMessageId === null
        ? findLoadedNavigationMessageId(messages, {
            navigationId: item.id,
            userMessageId: item.userMessageId,
            turnId: item.turnId,
            messageIndex: item.messageIndex,
          })
        : null)
    return {
      id: loadedMessageId ?? item.id,
      userMessageId: item.userMessageId,
      turnId: item.turnId ?? loadedTurn?.turnId,
      turnIndex: typeof item.turnIndex === 'number' ? item.turnIndex : index,
      messageIndex: item.turnId
        ? item.messageIndex
        : (loadedTurn?.messageIndex ?? item.messageIndex),
      promptPreview: loadedTurn?.promptPreview ?? item.promptPreview,
      responsePreview: loadedTurn ? loadedTurn.responsePreview : (item.responsePreview ?? ''),
      cursor: item.cursor ?? null,
      loaded: Boolean(loadedMessageId),
    }
  })
  const navigationMessageIds = new Set(navigationTurns.map(turn => turn.id))

  return [
    ...navigationTurns,
    ...loadedTurns
      .filter(turn => !navigationMessageIds.has(turn.id))
      .map(turn => ({
        ...turn,
        messageIndex: positionByLoadedId.get(turn.id) ?? turn.messageIndex,
      })),
  ]
    .sort((left, right) => left.messageIndex - right.messageIndex)
    .map((turn, turnIndex) => ({ ...turn, turnIndex }))
}

function deduplicateNavigationItems(
  navigation: RuntimeTurnNavigationItem[],
  loadedTurnsByIndex: ReadonlyMap<number, UserTurn>
): RuntimeTurnNavigationItem[] {
  const uniqueItems = new Map<string, RuntimeTurnNavigationItem>()

  navigation.forEach(item => {
    const current = uniqueItems.get(item.id)
    if (!current) {
      uniqueItems.set(item.id, item)
      return
    }

    const currentIsLoaded = loadedTurnsByIndex.has(current.messageIndex)
    const itemIsLoaded = loadedTurnsByIndex.has(item.messageIndex)
    if (!currentIsLoaded && itemIsLoaded) {
      uniqueItems.set(item.id, item)
    }
  })

  return Array.from(uniqueItems.values())
}

const userPromptPreviews = new WeakMap<NavigationMessage, string>()
const assistantPreviews = new WeakMap<NavigationMessage, string>()
const stablePreviewPrefixes = new WeakMap<Pick<NavigationMessage, 'content'>, string>()

function getUserPromptPreview(message: NavigationMessage) {
  const existing = userPromptPreviews.get(message)
  if (existing !== undefined) return existing
  const preview = truncatePreview(visibleRuntimeUserMessage(message.content), USER_PREVIEW_LENGTH)
  userPromptPreviews.set(message, preview)
  return preview
}

// A bounded unchanged prefix is enough once the preview is truncated. A partial
// visualization directive can still replace a whole line, so leave those to the parser.
export function hasStableAssistantPreview(before: Pick<NavigationMessage, 'content'>, after: string) {
  const prefix = before.content.slice(0, RESPONSE_PREVIEW_LENGTH * 2)
  if (!after.startsWith(prefix)) return false
  // The list keeps its row while the active reply grows. Check the exact
  // guarded prefix again in case a producer edited that row in place.
  if (stablePreviewPrefixes.get(before) === prefix) return true
  if (
    /(?:^|\n)\s*[:]/.test(prefix) ||
    normalizePreview(prefix).length <= RESPONSE_PREVIEW_LENGTH
  ) return false

  stablePreviewPrefixes.set(before, prefix)
  return true
}

function getAssistantPreview(message: NavigationMessage) {
  const existing = assistantPreviews.get(message)
  if (existing !== undefined) return existing
  const previewSource = message.content.trim() || getFirstTextBlockContent(message)
  const prose = splitCodexInlineVisualizations(previewSource)
    .map(part => part.kind === 'markdown' ? part.content : (part.title ?? ''))
    .join('\n')
  const preview = truncatePreview(prose, RESPONSE_PREVIEW_LENGTH)
  assistantPreviews.set(message, preview)
  return preview
}

function getFirstTextBlockContent(message: NavigationMessage) {
  for (const block of message.blocks ?? []) {
    if (block.type !== 'text' || !('content' in block) || typeof block.content !== 'string') {
      continue
    }

    if (block.content.trim()) {
      return block.content
    }
  }

  return ''
}

function normalizePreview(text: string) {
  return text.replace(/\s+/g, ' ').trim()
}

function truncatePreview(text: string, maxLength: number) {
  const normalizedText = normalizePreview(text)
  if (normalizedText.length <= maxLength) return normalizedText

  return `${normalizedText.slice(0, maxLength)}...`
}

export function getNavigationHeight(markerCount: number) {
  if (markerCount <= 1) return MARKER_ROW_HEIGHT_PX

  return MARKER_ROW_HEIGHT_PX + (markerCount - 1) * (MARKER_ROW_HEIGHT_PX + MARKER_ROW_GAP_PX)
}

export function getMarkerTopPx(index: number) {
  return MARKER_ROW_HEIGHT_PX / 2 + index * (MARKER_ROW_HEIGHT_PX + MARKER_ROW_GAP_PX)
}

export function getMarkerWidthPx(hoverDistance: number | null, loading = false) {
  if (loading) return EXPANDED_MARKER_WIDTH_PX
  if (hoverDistance === 0) return EXPANDED_MARKER_WIDTH_PX
  if (hoverDistance === 1) return NEARBY_MARKER_WIDTH_PX
  if (hoverDistance === 2) return SECONDARY_MARKER_WIDTH_PX

  return COLLAPSED_MARKER_WIDTH_PX
}

export function findUnloadedMarkerBetween(
  markers: MessageTurnMarker[],
  activeMarkerId: string | null,
  targetMarkerId: string
): MessageTurnMarker | null {
  if (!activeMarkerId || activeMarkerId === targetMarkerId) return null

  const activeIndex = markers.findIndex(marker => marker.id === activeMarkerId)
  const targetIndex = markers.findIndex(marker => marker.id === targetMarkerId)
  if (activeIndex === -1 || targetIndex === -1) return null

  const start = Math.min(activeIndex, targetIndex) + 1
  const end = Math.max(activeIndex, targetIndex)
  const candidates = markers.slice(start, end).filter(marker => !marker.loaded)
  if (candidates.length === 0) return null

  return targetIndex > activeIndex ? candidates[0] : candidates[candidates.length - 1]
}

export function getMarkerToneClass(
  isActive: boolean,
  hoverDistance: number | null,
  loaded: boolean,
  loading = false
) {
  if (loading) return 'animate-pulse bg-primary opacity-100'
  if (hoverDistance === 0) return 'bg-text-primary opacity-100'
  if (hoverDistance === 1) return 'bg-text-primary/70 opacity-90'
  if (hoverDistance === 2) return 'bg-text-muted/75 opacity-80'
  if (hoverDistance !== null) return 'bg-text-muted/55 opacity-70'
  if (isActive) return 'bg-text-primary opacity-100'
  if (!loaded) return 'bg-text-muted/35 opacity-60'

  return 'bg-text-muted/55 opacity-70'
}

export function findMessageAnchor(
  contentRef: RefObject<HTMLDivElement | null>,
  messageId: string
): HTMLElement | null {
  const content = contentRef.current
  return content ? (getMessageAnchorById(content).get(messageId) ?? null) : null
}

export function findLoadedNavigationMessageId(
  messages: NavigationMessage[],
  target: PendingScrollTarget
): string | null {
  const exact = messages.find(
    message => message.role === 'user' && message.id === target.navigationId
  )
  if (exact) return exact.id
  if (target.userMessageId) {
    return (
      messages.find(message => message.role === 'user' && message.id === target.userMessageId)
        ?.id ?? null
    )
  }
  if (target.turnId) {
    const turnMessage = messages.find(
      message =>
        message.role === 'user' && !message.runtimeGuidance && message.turnId === target.turnId
    )
    if (turnMessage) return turnMessage.id
    // A native summary explicitly reports null when a turn has no user item.
    // Failed turns still project an assistant error row that can be navigated to.
    if (target.userMessageId === null) {
      const assistant = messages.find(
        message => message.role === 'assistant' && message.turnId === target.turnId
      )
      if (assistant) return assistant.id
    }
  }

  const indexedMessage = messages.find(
    message =>
      message.role === 'user' &&
      !message.runtimeGuidance &&
      (!target.turnId || !message.turnId) &&
      message.runtimeMessageIndex === target.messageIndex
  )
  if (indexedMessage) return indexedMessage.id

  return messages.some(message => message.id === target.navigationId) ? target.navigationId : null
}

export function getMessageAnchorTargetTop(scroller: HTMLDivElement, anchor: HTMLElement) {
  const anchorRect = anchor.getBoundingClientRect()
  return Math.max(
    0,
    Math.min(
      Math.max(0, scroller.scrollHeight - scroller.clientHeight),
      getContentPositionForViewportY(scroller, anchorRect.top) - SCROLL_OFFSET_PX
    )
  )
}

export function getScrollMetrics(scroller: HTMLElement, anchor?: HTMLElement | null) {
  const scrollerRect = scroller.getBoundingClientRect()
  const anchorRect = anchor?.getBoundingClientRect()
  return {
    scrollTop: scroller.scrollTop,
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
    distanceFromBottom: getDistanceFromBottom(scroller),
    scrollerTop: scrollerRect.top,
    anchorTop: anchorRect?.top ?? null,
    anchorHeight: anchorRect?.height ?? null,
    anchorOffsetFromScroller: anchorRect ? anchorRect.top - scrollerRect.top : null,
  }
}

export function logTurnNavigation(event: string, details: Record<string, unknown>) {
  console.warn(`[Wework] Message turn navigation ${event}`, JSON.stringify(details))
}

export function getMessageAnchorById(content: HTMLElement) {
  const anchors = new Map<string, HTMLElement>()
  content.querySelectorAll<HTMLElement>(MESSAGE_ANCHOR_SELECTOR).forEach(anchor => {
    const messageId = anchor.dataset.messageId
    if (messageId) {
      anchors.set(messageId, anchor)
    }
  })
  return anchors
}

// A geometry source retains only its latest immutable conversation snapshot.
export function createTurnLookup(turns: UserTurn[], messages: NavigationMessage[]) {
  let positions: Map<string, number> | undefined
  let boundaries: number[] | undefined
  const turnById = new Map(turns.map(turn => [turn.turnId, turn]))
  const hasTurnIds = turns.some(turn => turn.turnId)
  const turnByMessageId = new Map(turns.map(turn => [turn.id, turn]))
  const ownerByMessageId = new Map<string, UserTurn | null | undefined>()
  let owner: UserTurn | undefined
  for (const message of messages) {
    if (message.role === 'user') owner = turnByMessageId.get(message.id)
    const messageOwner =
      owner && (!message.turnId || owner.turnId === message.turnId)
        ? owner
        : message.turnId
          ? turnById.get(message.turnId)
          : undefined
    // Keep the last resolved owner for duplicate IDs. Only unbound rows
    // need positional interpolation, and only once they have a DOM anchor.
    if (messageOwner || !ownerByMessageId.get(message.id)) {
      ownerByMessageId.set(message.id, messageOwner ?? (message.turnId && hasTurnIds ? null : undefined))
    }
  }

  return {
    turns,
    messages,
    hasTarget: (id: string) => turnByMessageId.has(id),
    resolve(messageId: string) {
      const known = ownerByMessageId.get(messageId)
      if (known !== undefined || !ownerByMessageId.has(messageId)) return known
      positions ??= buildMessageTimelinePositions(messages)
      boundaries ??= turnBoundaries(turns)
      const index = findTurnForMessagePosition(boundaries, positions.get(messageId)!)
      const resolved = turns[index] ?? null
      ownerByMessageId.set(messageId, resolved)
      return resolved
    },
  }
}

export function getTurnVisibilityBounds(
  lookup: ReturnType<typeof createTurnLookup>,
  anchors: ReadonlyMap<string, HTMLElement>,
  scroller: HTMLDivElement
) {
  const boundsByTurnId = new Map<string, TurnVisibilityBounds>()
  const targets = new Map<string, TurnVisibilityBounds>()
  const scrollTop = getDistanceFromTop(scroller)
  const viewportTop = scroller.getBoundingClientRect().top
  const position = (y: number) => Math.max(0, scrollTop + y - viewportTop)
  anchors.forEach((anchor, messageId) => {
    const turn = lookup.resolve(messageId)
    const target = lookup.hasTarget(messageId)
    if (!turn && !target) return
    const rect = anchor.getBoundingClientRect()
    const top = position(rect.top)
    const bottom = position(rect.bottom)
    if (target) targets.set(messageId, { top, bottom })
    if (!turn) return
    const current = boundsByTurnId.get(turn.id)
    boundsByTurnId.set(turn.id, {
      top: current ? Math.min(current.top, top) : top,
      bottom: current ? Math.max(current.bottom, bottom) : bottom,
    })
  })

  return { boundsByTurnId, targets }
}

function buildMessageTimelinePositions(messages: NavigationMessage[]): Map<string, number> {
  const positions = messages.map(message =>
    Number.isFinite(message.runtimeMessageIndex) ? (message.runtimeMessageIndex as number) : null
  )
  if (positions.every(position => position === null)) {
    return new Map(messages.map((message, index) => [message.id, index]))
  }

  let segmentStart = 0
  while (segmentStart < positions.length) {
    if (positions[segmentStart] !== null) {
      segmentStart += 1
      continue
    }

    let segmentEnd = segmentStart + 1
    while (segmentEnd < positions.length && positions[segmentEnd] === null) {
      segmentEnd += 1
    }
    const previousPosition = segmentStart > 0 ? positions[segmentStart - 1] : null
    const nextPosition = segmentEnd < positions.length ? positions[segmentEnd] : null
    const segmentLength = segmentEnd - segmentStart

    for (let offset = 0; offset < segmentLength; offset += 1) {
      if (previousPosition !== null && nextPosition !== null) {
        positions[segmentStart + offset] =
          previousPosition +
          ((nextPosition - previousPosition) * (offset + 1)) / (segmentLength + 1)
      } else if (previousPosition !== null) {
        positions[segmentStart + offset] = previousPosition + (offset + 1) / (segmentLength + 1)
      } else if (nextPosition !== null) {
        positions[segmentStart + offset] =
          nextPosition - (segmentLength - offset) / (segmentLength + 1)
      }
    }
    segmentStart = segmentEnd
  }

  const byId = new Map<string, number>()
  messages.forEach((message, index) => {
    const position = positions[index]
    if (position !== null) byId.set(message.id, position)
  })
  return byId
}

// The first turn beyond the row ends the search even for out-of-order history.
function turnBoundaries(turns: UserTurn[]) {
  let maximum = -Infinity
  return turns.map(turn => {
    if (turn.messageIndex > maximum) maximum = turn.messageIndex
    return maximum
  })
}

function findTurnForMessagePosition(boundaries: number[], position: number) {
  let low = 0
  let high = boundaries.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (boundaries[mid] > position) high = mid
    else low = mid + 1
  }
  return low - 1
}

export function equalStringArrays(left: string[], right: string[]) {
  return left.length === right.length && left.every((value, index) => value === right[index])
}
