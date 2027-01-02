import { EmptyBTree, type default as BTree } from 'sorted-btree'
import { eventBase, eventResult } from '../../../packages/chat-core/src/response-api-decoder'
import { isCancelledAssistantMessage } from '../../../packages/chat-core/src/runtime-turn-projection'
import type { ChatMessage, RuntimeTaskAddress } from '@/types/runtime'
import type { RuntimeStreamEvent } from './chatReducer'
import { runtimeAddressThreadId } from './conversationActions'
import { activeMessage } from './messageActivity'

export function parseRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>
  if (typeof value !== 'string' || !value.trim()) return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function idValue(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function eventThread(source: Record<string, unknown>) {
  const camel = idValue(source.threadId)
  const snake = idValue(source.thread_id)
  if (camel && snake && camel !== snake) return null
  return camel ?? snake
}

// Codex sends the admitted task on start and settlement. A colliding turn
// ID is not proof that a receipt belongs to the conversation being read.
export function transcriptEventIdentity(
  { name, payload }: RuntimeStreamEvent,
  data = eventResult(payload)
) {
  const base = eventBase(payload, data)
  if (data.taskId != null && idValue(data.taskId) !== base.taskId) return
  const thread = eventThread(payload)
  const inner = eventThread(data)
  if (thread === null || inner === null || (thread && inner && thread !== inner)) return
  let threadId = thread ?? inner
  let previousThreadId: string | undefined
  if (data.task != null) {
    const task = record(data.task)
    if (name === 'response.completed' && task.executionState != null) {
      const native = record(task.executionState)
      if (
        !base.subtaskId ||
        native.latestTurnId !== base.subtaskId ||
        native.outcome !== 'succeeded'
      )
        return
    }
    const owner = idValue(task.taskId) ?? idValue(task.task_id)
    const nested = eventThread(task)
    if (nested === null || (owner && owner !== base.taskId)) return
    if (nested) {
      if (!owner || (threadId && threadId !== nested)) return
      threadId = nested
      // bind_thread appends the closed native segment before publishing
      // the admitted task. Only its immediate successor can advance a live view.
      const handle = record(task.runtimeHandle)
      const sessions = handle.conversationSessions
      if (eventThread(handle) === nested && Array.isArray(sessions))
        previousThreadId = idValue(record(sessions.at(-1)).threadId)
    }
  }
  return { ...base, threadId, previousThreadId }
}

export interface TranscriptEventScope {
  threadId?: string | null
  supersededTurnIds: ReadonlySet<string>
  segmentReplacements?: ReadonlySet<string>
}

export function transcriptEventRoute(
  identity: ReturnType<typeof transcriptEventIdentity>,
  address: RuntimeTaskAddress,
  scope?: TranscriptEventScope
) {
  if (!identity || (identity.taskId && identity.taskId !== address.taskId)) return 'discard'
  const current = scope?.threadId ?? runtimeAddressThreadId(address)
  const changing = identity.threadId && current && identity.threadId !== current
  if (changing && identity.previousThreadId !== current) return 'other-thread'
  if (identity.subtaskId && scope?.supersededTurnIds.has(identity.subtaskId)) return 'discard'
  if (!changing && identity.subtaskId && scope?.segmentReplacements?.has(identity.subtaskId))
    return 'discard'
  return 'current'
}

export function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

// A native character position is scoped to its item. Never apply it to a
// synthesized ID or mix it with the response-wide offset.
export function textDeltaTarget(
  payload: Record<string, unknown>,
  data: Record<string, unknown>,
  subtaskId: string
) {
  const id = idValue(data.itemId) ?? idValue(data.item_id)
  const position = finiteNumber(data.item_offset_chars)
  if (id && position !== undefined && Number.isSafeInteger(position) && position >= 0)
    return { itemId: id, offset: position, mode: 'positioned' as const }
  const offset =
    finiteNumber(data.block_offset) ?? finiteNumber(payload.offset) ?? finiteNumber(data.offset)
  return { itemId: id ?? `text-${subtaskId}`, offset, mode: 'delta' as const }
}

type TextSnapshot = { content: string }
type PairIndex = BTree<number, number>
const textIndexes = new WeakMap<TextSnapshot, PairIndex>()

// Each surrogate pair adds one UTF-16 unit. Store its code-point position
// and cumulative count, sharing all untouched branches across snapshots.
function indexPairs(previous: PairIndex, position: number, text: string) {
  let pairs = previous
  for (const point of text) {
    if (point.length === 2) {
      if (pairs === previous) pairs = previous.clone()
      pairs.set(position, pairs.size + 1)
    }
    position++
  }
  return pairs
}

function pairsOf(item: TextSnapshot) {
  let pairs = textIndexes.get(item)
  if (!pairs) {
    pairs = indexPairs(EmptyBTree, 0, item.content)
    textIndexes.set(item, pairs)
  }
  return pairs
}

// A subscription can start past the end of the page being read. Keep the
// suffix visible without pretending its first character adjoins the page.
// Only interrupted items need this index. Each node covers a power-of-two
// range of native code points. Filled ranges collapse into a single string.
interface TextRange extends TextSnapshot {
  count: number
  left?: TextRange
  right?: TextRange
}
interface InterruptedText {
  prefix: string
  start: number
  end: number
  width: number
  tail?: TextRange
}
const interrupted = new WeakMap<TextSnapshot, InterruptedText>()

// A timing/status change creates a new block, but keeps the same native text positions.
export function withTextMetadata<T extends TextSnapshot>(
  item: T,
  fields: Partial<Omit<T, 'content'>>
): T {
  const next = { ...item, ...fields }
  const gap = interrupted.get(item)
  const pairs = textIndexes.get(item)
  if (gap) interrupted.set(next, gap)
  if (pairs) textIndexes.set(next, pairs)
  return next
}

function fillRange(
  range: TextRange | undefined,
  width: number,
  offset: number,
  points: string[]
): TextRange | undefined {
  // Native positions are append-only until the item is replaced or completed.
  if (range?.count === width || offset >= width || offset + points.length <= 0) return range
  if (!range && offset <= 0 && offset + points.length >= width)
    return { content: points.slice(-offset, width - offset).join(''), count: width }
  const half = width / 2
  const left = fillRange(range?.left, half, offset, points)
  const right = fillRange(range?.right, half, offset - half, points)
  if (range?.left === left && range?.right === right) return range
  const content = (left?.content ?? '') + (right?.content ?? '')
  const count = (left?.count ?? 0) + (right?.count ?? 0)
  return count === width ? { content, count } : { content, count, left, right }
}

function fillInterrupted<T extends TextSnapshot>(
  item: T,
  state: InterruptedText,
  offset: number,
  delta: string
): T {
  const points = Array.from(delta)
  const end = Math.max(state.end, offset + points.length)
  let { width, tail } = state
  while (width < end - state.start) {
    if (tail) tail = { content: tail.content, count: tail.count, left: tail }
    width *= 2
  }
  tail = fillRange(tail, width, offset - state.start, points)
  if (!tail || tail === state.tail) return item
  const next = { ...item, content: state.prefix + tail.content }
  interrupted.set(next, { ...state, width, tail, end })
  return next
}

function unfinishedRange(item: TextSnapshot) {
  const state = interrupted.get(item)
  return state && state.tail?.count !== state.end - state.start ? state : undefined
}

export function hasTextGap(item: TextSnapshot) {
  return unfinishedRange(item) !== undefined
}

// A second read can close only part of a gap. Keep native positions beyond
// the page only if all overlapping text still belongs to the same revision.
export function recoverInterruptedText<T extends TextSnapshot>(
  previous: TextSnapshot,
  page: T
): T | undefined {
  const state = unfinishedRange(previous)
  if (!state) return undefined
  if (state.prefix.startsWith(page.content)) {
    const restored = { ...page, content: previous.content }
    interrupted.set(restored, state)
    return restored
  }
  if (!page.content.startsWith(state.prefix)) return page
  const points = Array.from(page.content.slice(state.prefix.length))
  if (points.length >= state.end - state.start) return page
  const tail = fillRange(state.tail, state.width, 0, points)
  if (!tail) return page
  const content = state.prefix + tail.content
  if (!content.startsWith(page.content)) return page
  const restored = { ...page, content }
  interrupted.set(restored, { ...state, tail })
  return restored
}

// A scalar length does not need the positional index used for text edits.
export function codePointLength(value: string) {
  return /[\uD800-\uDBFF]/.test(value) ? Array.from(value).length : value.length
}

export function streamTextLength(item: TextSnapshot) {
  return interrupted.get(item)?.end ?? item.content.length - pairsOf(item).size
}

// The executor sends only the tail of an oversized narrative. Its native
// character count can exceed the visible UTF-16 length even before decoding.
export function hasTextOrigin(item: TextSnapshot & { contentOriginalChars?: number }) {
  const count = item.contentOriginalChars
  return count === undefined || (count <= item.content.length && count === streamTextLength(item))
}

export function appendTextDelta<T extends TextSnapshot>(
  item: T,
  delta: string,
  offset?: number,
  mode: 'delta' | 'positioned' = 'delta'
): T {
  if (!delta) return item
  if (
    mode === 'positioned' &&
    offset !== undefined &&
    (!Number.isSafeInteger(offset) || offset < 0)
  )
    return item
  const state = interrupted.get(item)
  // Hydration can supply the observed cursor for an unpositioned continuation.
  if (state && (mode === 'positioned' || offset === undefined || offset === state.end))
    return fillInterrupted(item, state, offset ?? state.end, delta)
  let prefix = item.content
  let pairs = pairsOf(item)
  let length = prefix.length - pairs.size
  if (mode === 'positioned' && offset !== undefined && offset > length)
    return fillInterrupted(item, { prefix, start: length, end: length, width: 1 }, offset, delta)
  if (offset !== undefined && offset >= 0 && offset < length) {
    const start = Math.trunc(offset)
    const extra = pairs.nextLowerPair(start)?.[1] ?? 0
    const index = start + extra
    if (prefix.startsWith(delta, index)) return item
    prefix = prefix.slice(0, index)
    if (extra !== pairs.size) pairs = extra ? pairs.withoutRange(start, length, false) : EmptyBTree
    length = start
  }
  const next = { ...item, content: prefix + delta }
  textIndexes.set(next, indexPairs(pairs, length, delta))
  return next
}

export function optionalTimestamp(value: string | number | null | undefined) {
  return finiteNumber(typeof value === 'string' ? Date.parse(value) : value)
}

export function timestamp(value: string | number | null | undefined, fallback = Date.now()) {
  return optionalTimestamp(value) ?? fallback
}

export function isCompletedAssistantReply(message: ChatMessage) {
  return (
    message.role === 'assistant' &&
    message.status === 'completed' &&
    !message.runtimeGuidanceSplitBefore &&
    !message.stoppedNotice &&
    !isCancelledAssistantMessage(message) &&
    message.runtimeStatus !== 'failed'
  )
}

export type CompletionTiming = Pick<ChatMessage, 'completedAt' | 'durationMs'>

// Only read native timing after transcriptEventIdentity admits the completion.
export function streamCompletionTiming(
  data: Record<string, unknown>,
  message?: ChatMessage
): CompletionTiming {
  const previous = message && isCompletedAssistantReply(message) ? message.completedAt : undefined
  const completedAt =
    finiteNumber(data.completedAt) ??
    finiteNumber(record(record(data.task).executionState).completedAt)
  const durationMs = finiteNumber(data.durationMs) ?? finiteNumber(data.duration_ms)
  return {
    // Only a live transition can use receipt time. A replay cannot date an untimed reply.
    completedAt: completedAt ?? previous ?? (activeMessage(message) ? Date.now() : undefined),
    ...(durationMs !== undefined && { durationMs }),
  }
}
