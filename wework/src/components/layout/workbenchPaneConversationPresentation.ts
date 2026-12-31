import type { getRuntimeConversationSnapshot } from '@/features/workbench/runtimeConversationCache'
import { latestConnectorAuthMessage } from '@/features/plugins/localConnectorAuthGate'
import type {
  ProcessingBlock,
  RuntimeConversationItem,
  RuntimeConversationTurn,
} from '@/types/workbench'
import { commandExecutionPayload } from '@wegent/chat-core/command-execution'
import {
  MAX_VISIBLE_RUNTIME_PROCESSING_BLOCKS,
  isKnownTextAppend,
  projectRuntimeConversationTurns,
  runtimeTurnTailRevisionKey,
  sameTurnsBeforeLast,
} from '@wegent/chat-core/runtime-conversation-turns'

type Conversation = ReturnType<typeof getRuntimeConversationSnapshot>

export interface PaneTranscript {
  getSnapshot: () => Conversation
  readDisplaySnapshot: (atDeadline?: boolean) => Conversation
  getTerminalMessages: () => Conversation['messages']
  subscribe: (listener: (textOnly?: boolean) => void) => () => void
}

// Tool output and authorization can change without a new conversation snapshot.
export function hasPlainTextTail(snapshot: Conversation) {
  const tail = snapshot.messages.at(-1)
  return !tail?.blocks?.length && !tail?.error && !tail?.connectorAuth
}

export function equalExcept<T extends object>(before: T, after: T, ...omitted: (keyof T)[]) {
  if (before === after) return true
  for (const key of Object.keys(before) as (keyof T)[]) {
    if (!omitted.includes(key) && !Object.is(before[key], after[key])) return false
  }
  for (const key of Object.keys(after) as (keyof T)[]) {
    if (
      !Object.hasOwn(before, key) &&
      !omitted.includes(key) &&
      !Object.is(before[key], after[key])
    )
      return false
  }
  return true
}

function grows(before: string, after: string) {
  return after.length > before.length && after.startsWith(before)
}

function hasStructuredOutput(block: ProcessingBlock) {
  return 'toolOutput' in block && block.toolOutput != null && typeof block.toolOutput !== 'string'
}

function isForegroundCommand(block: ProcessingBlock) {
  return !block.parentToolUseId && commandExecutionPayload(block) !== null
}

/** Active commands are displayed by the transcript. Settlement and background terminals need the pane. */
export function isTranscriptOnlyCommandUpdate(previous: Conversation, current: Conversation) {
  const before = previous.messages.at(-1)
  const after = current.messages.at(-1)
  if (
    before?.role !== 'assistant' ||
    before.status !== 'streaming' ||
    !before.blocks?.length ||
    !after?.blocks ||
    after.blocks.length < before.blocks.length ||
    // Bound the comparison even when older transcript pages have been loaded.
    after.blocks.length > MAX_VISIBLE_RUNTIME_PROCESSING_BLOCKS ||
    current.messages.length > MAX_VISIBLE_RUNTIME_PROCESSING_BLOCKS ||
    previous.messages.length !== current.messages.length ||
    !equalExcept(before, after, 'blocks', 'runtimeDisplayItems', 'streamingThinkingContent') ||
    previous.messages.some(
      (message, index) =>
        index < previous.messages.length - 1 && message !== current.messages[index]
    )
  )
    return false

  let changed = false
  for (let index = 0; index < after.blocks.length; index++) {
    const block = after.blocks[index]
    const prior = before.blocks[index]
    // Connector output objects can be mutable and unbounded. Leave them to the pane.
    if (hasStructuredOutput(block)) return false
    if (prior === block) continue
    if (
      !isForegroundCommand(block) ||
      (prior &&
        (prior.id !== block.id || hasStructuredOutput(prior) || !isForegroundCommand(prior)))
    )
      return false
    changed = true
  }
  return (
    changed &&
    !latestConnectorAuthMessage(previous.messages) &&
    !latestConnectorAuthMessage(current.messages)
  )
}

function isReasoningUpdate(
  item: RuntimeConversationItem | undefined,
  next: RuntimeConversationItem | undefined
) {
  return (
    item === next ||
    (item?.type === 'block' &&
      next?.type === 'block' &&
      item.block.type === 'thinking' &&
      next.block.type === 'thinking' &&
      item.block.status === 'streaming' &&
      equalExcept(item, next, 'block') &&
      equalExcept(item.block, next.block, 'content', 'contentOriginalChars', 'contentTruncated'))
  )
}

function hasConnectorAuth(previous: Conversation, current: Conversation) {
  return (
    latestConnectorAuthMessage(previous.messages) || latestConnectorAuthMessage(current.messages)
  )
}

function isFirstReplyText(
  previous: Conversation,
  current: Conversation,
  before: RuntimeConversationTurn,
  after: RuntimeConversationTurn
) {
  // The empty streaming row already established the turn and its controls.
  // Only its first prose item can arrive without changing the pane structure.
  const row = previous.messages.at(-1)
  const reply = current.messages.at(-1)
  const text = after.items.at(-1)
  return (
    before.items.length <= 1 &&
    after.items.length === before.items.length + 1 &&
    before.items.every((item, i) => item.type === 'user_message' && item === after.items[i]) &&
    text?.type === 'assistant_text' &&
    !!text.content &&
    row?.role === 'assistant' &&
    row.status === 'streaming' &&
    !row.content &&
    reply?.content === text.content &&
    previous.messages.length === current.messages.length &&
    equalExcept(row, reply, 'content', 'runtimeDisplayItems', 'createdAt')
  )
}

/** Updates to an established reply's text or reasoning can leave the pane chrome untouched. */
export function isTranscriptOnlyStreamingUpdate(
  previous: Conversation,
  current: Conversation,
  source: 'stream' | 'deadline' | 'notification' = 'stream'
) {
  const before = previous.turns.at(-1)
  const after = current.turns.at(-1)
  if (
    !before ||
    !after ||
    before.status !== 'streaming' ||
    !sameTurnsBeforeLast(previous.turns, current.turns, source === 'notification')
  ) {
    return false
  }
  if (before.items.length !== after.items.length) {
    return (
      isFirstReplyText(previous, current, before, after) &&
      equalExcept(before, after, 'items') &&
      !hasConnectorAuth(previous, current)
    )
  }
  const first = before.items.at(-1)
  const next = after.items.at(-1)
  const appended = first && next && isKnownTextAppend(first, next)
  // An opportunistic paint must not rescan a whole answer to prove prefix identity.
  if (source !== 'stream' && !appended) return false
  // The turn reducer shares this key only when all items before the tail are unchanged.
  const sharedPrefix = runtimeTurnTailRevisionKey(before) === runtimeTurnTailRevisionKey(after)
  // Tail revisions preserve turn metadata except thinking content. Recorded appends
  // preserve item metadata except the stream offset, even across buffered updates.
  if (sharedPrefix && appended) {
    return (
      before.streamingThinkingContent === after.streamingThinkingContent &&
      !hasConnectorAuth(previous, current)
    )
  }
  if (source === 'notification' || !equalExcept(before, after, 'items', 'streamingThinkingContent'))
    return false
  if (isReasoningUpdate(first, next)) {
    return (
      sharedPrefix ||
      before.items.every((item, index) => isReasoningUpdate(item, after.items[index]))
    )
  }
  if (
    before.streamingThinkingContent !== after.streamingThinkingContent ||
    (!sharedPrefix &&
      before.items.some(
        (item, index) => index < before.items.length - 1 && item !== after.items[index]
      ))
  )
    return false
  // Authorization is derived from the tail message, including its live text.
  if (hasConnectorAuth(previous, current)) return false
  if (first?.type === 'assistant_text' && next?.type === 'assistant_text') {
    return (
      equalExcept(first, next, 'content', 'streamTextOffset') &&
      (appended || grows(first.content, next.content))
    )
  }
  if (
    first?.type === 'block' &&
    next?.type === 'block' &&
    first.block.type === 'text' &&
    next.block.type === 'text'
  ) {
    return (
      equalExcept(first, next, 'block') &&
      equalExcept(first.block, next.block, 'content') &&
      grows(first.block.content, next.block.content)
    )
  }
  return false
}

function deferTurnText(
  turn: RuntimeConversationTurn,
  previous: RuntimeConversationTurn | undefined
): RuntimeConversationTurn {
  if (turn === previous || (turn.status !== 'pending' && turn.status !== 'streaming')) return turn

  const previousItems = new Map(previous?.items.map(item => [item.id, item]))
  const items = turn.items.map((item): RuntimeConversationItem => {
    const lastItem = previousItems.get(item.id)
    if (lastItem === item) return item
    if (item.type === 'assistant_text') {
      const content = lastItem?.type === 'assistant_text' ? lastItem.content : ''
      return content === item.content ? item : { ...item, content }
    }
    if (item.type !== 'block') return item

    const { block } = item
    if (
      (block.type !== 'text' && block.type !== 'thinking') ||
      block.status === 'done' ||
      block.status === 'error'
    )
      return item
    const content =
      lastItem?.type === 'block' && lastItem.block.type === block.type ? lastItem.block.content : ''
    return content === block.content ? item : { ...item, block: { ...block, content } }
  })
  const streamingThinkingContent = turn.streamingThinkingContent
    ? previous?.streamingThinkingContent
    : turn.streamingThinkingContent
  if (
    streamingThinkingContent === turn.streamingThinkingContent &&
    items.every((item, index) => item === turn.items[index])
  )
    return turn
  return { ...turn, items, streamingThinkingContent }
}

export function deferHiddenConversationText(current: Conversation, previous: Conversation) {
  const previousTurns = new Map(previous.turns.filter(turn => turn.id).map(turn => [turn.id, turn]))
  const turns = current.turns.map(turn => deferTurnText(turn, previousTurns.get(turn.id)))
  if (turns.every((turn, index) => turn === current.turns[index])) return current
  // Both turn and message consumers must see the same deferred text.
  return { turns, messages: projectRuntimeConversationTurns(turns) }
}
