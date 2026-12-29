import type {
  ChatMessage,
  ChatNarrativeBlock,
  ChatProcessingBlock,
  ChatToolBlock,
} from '@/types/runtime'
import { PLUGIN_WORKSPACE_RESULT_MARKER as marker } from '../../../packages/chat-core/src/plugin-workspace-result'
import {
  runtimeProsePart,
  type RuntimeDisplayOrder,
  type RuntimeDisplayTimeline,
} from '../../../packages/chat-core/src/runtime-turn-projection'
import {
  appendHistory,
  historyPrefix,
  replaceHistoryRow,
} from '../../../packages/chat-core/src/runtime-history-pages'
import { AppendablePositions, createIndexedEditor, indexedView } from './transcriptRows'

type Items = NonNullable<ChatMessage['runtimeDisplayItems']>
export type DisplayItem = Items[number]
interface Position {
  first: number
  text?: number
  block?: boolean
  repeated?: boolean
}
interface Order extends RuntimeDisplayOrder<ChatProcessingBlock> {
  positions: AppendablePositions<Position>
  appended?: { to: AppendablePositions<Position>; id: string }
  shiftedReply?: boolean
  prose?: Prose
  previous?: {
    prose: Prose
    timelines: Order['timelines']
    trimmed?: Prose
    draftPrefix?: Prose
  }
}
type BaseTimeline = RuntimeDisplayTimeline<ChatProcessingBlock>
type Span = NonNullable<ReturnType<BaseTimeline['spans']['get']>>
type Timeline = BaseTimeline & { editedSpans?: AppendablePositions<Span, number> }
type MarkerEdge = string | { depth: number; quoted: boolean; escaped: boolean } | null
interface ProseTail {
  completed: string
  visible: string
  line: string
  edge: MarkerEdge
  hidden: boolean
  cr: boolean
}
type Prose = ReturnType<typeof runtimeProsePart> & {
  first: number
  last: number
  itemId?: string
  tail?: ProseTail
  left?: Prose
  right?: Prose
}
const orders = new WeakMap<Items, Order>()
// New child blocks can move an immutable paragraph without changing its text.
const paragraphs = new WeakMap<DisplayItem, ReturnType<typeof projectProse>>()
const edit = createIndexedEditor<DisplayItem>()
const editSegment = createIndexedEditor<Timeline['segments'][number]>({ stablePositions: true })

function joinVisible(left: string, right: string) {
  return left && right ? left + '\n\n' + right : left || right
}

// Locate the first possible end of a marker object without reparsing every
// closing brace inside strings or nested fields. The shared parser validates it.
function markerEdge(edge: MarkerEdge, part: string): MarkerEdge {
  if (edge === null) return null
  if (typeof edge === 'string') {
    const boundary = edge + part
    const index = boundary.indexOf(marker)
    if (index < 0) return boundary.slice(1 - marker.length)
    part = boundary.slice(index + marker.length)
    edge = { depth: 0, quoted: false, escaped: false }
  }
  let { depth, quoted, escaped } = edge
  for (const char of part) {
    if (quoted) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quoted = false
    } else if (char === '{') depth++
    else if (!depth && char.trim()) return null
    else if (char === '"') quoted = true
    else if (char === '}' && --depth === 0) return null
  }
  return { depth, quoted, escaped }
}

// A delta can complete a CRLF or turn the current line into a plugin result.
// Keep completed lines immutable and check only the marker-sized boundary.
function projectProse(raw: string, previous?: Prose, appended?: string) {
  const old = appended === undefined ? undefined : previous?.tail
  const input = old && appended !== undefined ? (old.cr ? '\r' + appended : appended) : raw
  const cr = input.endsWith('\r')
  const lines = (cr ? input.slice(0, -1) : input).split(/\r?\n/)
  let { completed, visible, line, edge, hidden } = old ?? {
    completed: '',
    visible: '',
    line: '',
    edge: '',
    hidden: false,
  }
  let display = old ? previous!.display : ''
  for (const [index, part] of lines.entries()) {
    if (index) {
      if (!hidden) completed += line + '\n'
      visible = display
      line = edge = ''
      hidden = false
    }
    const nextEdge = markerEdge(edge, part)
    const text = part.trimEnd()
    if (text) {
      hidden =
        edge !== null &&
        nextEdge === null &&
        text.endsWith('}') &&
        !runtimeProsePart(line + text).display
      display = hidden ? visible : completed + line + text
    }
    edge = nextEdge
    line += part
  }
  const prefix = completed + (hidden ? '\n' : line + '\n\n')
  return {
    raw,
    prefix,
    display,
    ordered: display,
    tail: { completed, visible, line, edge, hidden, cr },
  }
}

// Share untouched paragraph ranges across snapshots, including a batch of
// edits to different positions before the next render.
function indexProse(
  items: Items,
  indices: number[],
  start: number,
  end: number,
  previous?: Prose,
  changed = -1,
  appended?: string
): Prose {
  const first = indices[start]
  const last = indices[end - 1]
  if (previous && (changed < previous.first || changed > previous.last)) {
    if (previous.first === first && previous.last === last) return previous
    if (previous.first === first && previous.left?.last === last) return previous.left
  }
  if (first === last) {
    const item = items[first]
    if (item.type !== 'assistant_text') throw new Error('Invalid assistant text position')
    let paragraph = paragraphs.get(item)
    if (!paragraph) {
      paragraph = projectProse(item.content, previous, appended)
      paragraphs.set(item, paragraph)
    }
    return { first, last, itemId: item.id, ...paragraph }
  }
  // Split at powers of two so adding or withdrawing a final draft only
  // changes the right edge. Crossing a power of two reuses the old root.
  const mid = start + 2 ** Math.floor(Math.log2(end - start - 1))
  const grow = previous?.last === indices[mid - 1]
  const left = indexProse(
    items,
    indices,
    start,
    mid,
    grow ? previous : previous?.left,
    changed,
    appended
  )
  const right = indexProse(
    items,
    indices,
    mid,
    end,
    grow ? undefined : previous?.right,
    changed,
    appended
  )
  return {
    first,
    last,
    left,
    right,
    raw: left.raw + '\n\n' + right.raw,
    prefix: left.prefix + right.prefix,
    display: right.display ? left.prefix + right.display : left.display,
    ordered: joinVisible(left.ordered, right.ordered),
  }
}

function regionContent(prose: Prose, first: number, last: number): string {
  if (first <= prose.first && prose.last <= last) return prose.ordered
  return joinVisible(
    first <= prose.left!.last ? regionContent(prose.left!, first, last) : '',
    last >= prose.right!.first ? regionContent(prose.right!, first, last) : ''
  )
}

// Adjacent visible paragraphs share one segment. Only its first position
// needs to track the current end when a later paragraph changes visibility.
function paragraphSpan(timeline: Timeline, index: number) {
  const positions = timeline.editedSpans ?? timeline.spans
  const span = positions.get(index)
  return span && positions.get(span.first)
}

function precedingParagraph(prose: Prose, index: number): number | undefined {
  if (!prose.ordered || prose.first >= index) return
  if (!prose.right) return prose.first
  return precedingParagraph(prose.right, index) ?? precedingParagraph(prose.left!, index)
}

function removeDraftSegment(timeline: Timeline, index: number, prefix: Prose) {
  const span = paragraphSpan(timeline, index)
  if (!span) return timeline
  if (span.last !== index || span.segment !== timeline.segments.length - 1) return
  const positions = timeline.editedSpans ?? new AppendablePositions(timeline.spans)
  let editedSpans = positions.without(index)
  if (span.first === index)
    return { ...timeline, segments: editSegment.dropLast(timeline.segments), editedSpans }
  const last = precedingParagraph(prefix, index)
  const previous = timeline.segments[span.segment]
  if (last === undefined || last < span.first || previous.kind !== 'content') return
  const content = regionContent(prefix, span.first, last)
  const segments = editSegment(timeline.segments, span.segment, { ...previous, content })
  editedSpans = editedSpans.without(span.first).append(span.first, { ...span, last })
  return { ...timeline, segments, editedSpans }
}

function updateTimeline(
  timeline: Timeline,
  before: Prose,
  after: Prose,
  lastBlock: number,
  root = after
): Timeline | undefined {
  if (before === after) return timeline
  if (before.left && before.right) {
    const left = updateTimeline(timeline, before.left, after.left!, lastBlock, root)
    return left && updateTimeline(left, before.right, after.right!, lastBlock, root)
  }
  if (before.display === after.display) return timeline
  // Only a change in the middle can split or merge two processing groups.
  if (Boolean(before.display) !== Boolean(after.display)) {
    if (after.last !== root.last || lastBlock > after.last) return
    return after.display
      ? appendDraftSegment(timeline, root)
      : removeDraftSegment(timeline, after.last, root)
  }
  const span = paragraphSpan(timeline, after.first)
  if (!span) return timeline
  const previous = timeline.segments[span.segment]
  if (previous.kind !== 'content') throw new Error('Invalid assistant text segment')
  const content =
    span.first === span.last ? after.display : regionContent(root, span.first, span.last)
  const segments = editSegment(timeline.segments, span.segment, { ...previous, content })
  return { ...timeline, segments }
}

// A retry can withdraw a paragraph, append its replacement and deliver more
// deltas before the next render. Preserve the already projected tool groups.
function reviseTimeline(
  timeline: Timeline,
  previous: NonNullable<Order['previous']>,
  order: Order
) {
  const { trimmed, draftPrefix } = previous
  const prefix = trimmed ? removeDraftSegment(timeline, previous.prose.last, trimmed) : timeline
  return (
    prefix &&
    updateTimeline(
      prefix,
      trimmed ?? previous.prose,
      draftPrefix ?? order.prose!,
      order.lastBlockIndex
    )
  )
}

function appendDraftSegment(updated: Timeline, prose: Prose) {
  let last = prose
  while (last.right) last = last.right
  if (!last.display) return updated
  const segment = updated.segments.length
  const positions = updated.editedSpans ?? new AppendablePositions(updated.spans)
  const previous = updated.segments.at(-1)
  if (previous?.kind === 'content') {
    const index = precedingParagraph(prose, last.first)
    const span = index === undefined ? undefined : paragraphSpan(updated, index)
    if (!span || span.segment !== segment - 1) return
    const extended = { ...span, last: last.first }
    const editedSpans = positions
      .without(span.first)
      .append(span.first, extended)
      .append(last.first, extended)
    const content = joinVisible(previous.content, last.display)
    const segments = editSegment(updated.segments, span.segment, { ...previous, content })
    return { ...updated, segments, editedSpans }
  }
  if (!previous) return
  return {
    ...updated,
    segments: editSegment(updated.segments, segment, {
      id: last.itemId!,
      kind: 'content',
      content: last.display,
      sources: [],
    }),
    editedSpans: positions.append(last.first, { first: last.first, last: last.first, segment }),
  }
}

function priorTimeline(order: Order, blocks: ChatProcessingBlock[]) {
  const previous = order.previous
  if (!previous) return order.timelines.get(blocks)
  order.previous = undefined
  const timeline = previous.timelines.get(blocks)
  return timeline && reviseTimeline(timeline, previous, order)
}

export function retainProcessingEdits(
  before: ChatProcessingBlock[],
  after: ChatProcessingBlock[],
  edits: (ChatNarrativeBlock | ChatToolBlock)[],
  editBlock: (
    blocks: ChatProcessingBlock[],
    index: number,
    block: ChatNarrativeBlock | ChatToolBlock
  ) => ChatProcessingBlock[],
  items: Items | undefined
) {
  if (!items) return
  const order = displayOrder(items)
  let draft = order.previous?.draftPrefix
  let timeline = priorTimeline(order, before)
  if (!timeline) return
  // A reclassified note can itself be discarded. Keep the shorter layout
  // available under the immutable block prefix used before the append.
  if (!draft) order.timelines.set(before, timeline)
  let { segments } = timeline
  let locations =
    timeline.locations instanceof AppendablePositions
      ? timeline.locations
      : new AppendablePositions(timeline.locations)
  for (const block of edits) {
    for (const { segment, index } of timeline.locations.get(block.id) ?? []) {
      const previous = segments[segment]
      if (previous.kind !== 'processing') throw new Error('Invalid processing segment')
      const blocks = editBlock(previous.blocks, index, block)
      segments = editSegment(segments, segment, { ...previous, blocks })
    }
  }
  // A single render can cover new commands on both sides of a draft.
  for (let i = before.length; i <= after.length; i++) {
    const block = after[i]
    if (draft && (!block || (order.positions.get(block.id)?.first ?? -1) > order.prose!.last)) {
      timeline = appendDraftSegment({ ...timeline, segments }, order.prose!)
      if (!timeline) return
      segments = timeline.segments
      draft = undefined
    }
    if (!block) break
    if (block.type !== 'tool' && block.type !== 'text' && block.type !== 'thinking') return
    const last = segments.at(-1)
    const index = last?.kind === 'processing' ? last.blocks.length : 0
    if (last?.kind === 'processing') {
      const blocks = editBlock(last.blocks, last.blocks.length, block)
      segments = editSegment(segments, segments.length - 1, { ...last, blocks })
    } else {
      segments = editSegment(segments, segments.length, {
        id: block.id,
        kind: 'processing',
        blocks: [block],
      })
    }
    locations = locations.append(block.id, [{ segment: segments.length - 1, index }])
  }
  order.timelines.set(after, {
    ...timeline,
    segments,
    locations,
    processingAfterText:
      timeline.processingAfterText || (after.length > before.length && timeline.spans.size > 0),
  })
}

// Only prose can change without replacing the presentation order. The
// reducer, turn ownership and timeline all use this same immutable layout.
export function displayOrder(items: Items, blocks?: ChatProcessingBlock[]) {
  const known = orders.get(items)
  if (known) {
    if (blocks && known.previous) {
      const draft = known.previous.draftPrefix
      const timeline = priorTimeline(known, blocks)
      const updated = timeline && draft ? appendDraftSegment(timeline, known.prose!) : timeline
      if (updated) known.timelines.set(blocks, updated)
    }
    return known
  }
  const positions = new Map<string, Position>()
  const order: Order = {
    positions: new AppendablePositions(positions),
    textIndices: [],
    lastBlockIndex: -1,
    timelines: new WeakMap(),
  }
  items.forEach((item, index) => {
    let slot = positions.get(item.id)
    if (!slot) {
      slot = { first: index }
      positions.set(item.id, slot)
    } else slot.repeated = true
    if (item.type === 'block') {
      slot.block = true
      order.lastBlockIndex = index
    } else {
      slot.text ??= index
      order.textIndices.push(index)
    }
  })
  // Even a single final reply needs its projection when only a child stream changes.
  if (order.textIndices.length)
    order.prose = indexProse(items, order.textIndices, 0, order.textIndices.length)
  orders.set(items, order)
  return order
}

// The parent can finish while its agent is still running. Store late children
// at the end, but read them immediately before the parent's final reply.
const lateChildren = new WeakMap<
  Items,
  {
    storage: Items
    positions: AppendablePositions<Position>
    start: number
    end: number
  }
>()

function insertChild(items: Items, id: string, order: Order, reply: number) {
  const base = lateChildren.get(items) ?? {
    storage: items,
    positions: order.positions,
    start: reply,
    end: items.length,
  }
  const { start, end } = base
  const storage = edit(base.storage, items.length, { id, type: 'block' })
  const physical = base.positions.append(id, { first: items.length, block: true })
  const added = storage.length - end
  const next = indexedView(
    storage,
    i => storage[i < start ? i : i <= reply ? end + i - start : i - added]!
  )
  lateChildren.set(next, { storage, positions: physical, start, end })
  const logical = (i: number) => (i < start ? i : i < end ? i + added : start + i - end)
  const positions = new AppendablePositions<Position>({
    get(key) {
      const slot = physical.get(key)
      if (!slot) return
      return {
        ...slot,
        first: logical(slot.first),
        text: slot.text === undefined ? undefined : logical(slot.text),
      }
    },
  })
  const textIndices = replaceHistoryRow(order.textIndices, order.textIndices.length - 1, reply + 1)
  orders.set(next, {
    positions,
    appended: { to: order.positions, id },
    textIndices,
    prose: indexProse(next, textIndices, 0, textIndices.length, order.prose, reply),
    shiftedReply: true,
    lastBlockIndex: order.lastBlockIndex > reply ? order.lastBlockIndex + 1 : reply,
    timelines: order.timelines,
  })
  return next
}

export function appendDisplayBlock(items: Items, id: string, beforeReply?: number) {
  const order = displayOrder(items)
  if (beforeReply !== undefined) return insertChild(items, id, order, beforeReply)
  const first = items.length
  const next = edit(items, first, { id, type: 'block' })
  orders.set(next, {
    positions: order.positions.append(id, { first, block: true }),
    appended: { to: order.positions, id },
    textIndices: order.textIndices,
    prose: order.prose,
    shiftedReply: order.shiftedReply,
    previous: order.previous,
    lastBlockIndex: first,
    timelines: order.timelines,
  })
  return next
}

export function appendedDisplayId(before?: Items, after?: Items) {
  const positions = before && orders.get(before)?.positions
  const appended = after && orders.get(after)?.appended
  if (appended && appended.to === positions) return appended.id
}

export function sameDisplayOrder(before?: Items, after?: Items) {
  if (before === after) return true
  const positions = before && orders.get(before)?.positions
  return !!positions && !!after && positions === orders.get(after)?.positions
}

export function displayItems(message: ChatMessage): DisplayItem[] {
  if (message.runtimeDisplayItems) return message.runtimeDisplayItems
  return [
    ...(message.blocks ?? []).map(block => ({ id: block.id, type: 'block' as const })),
    ...(message.content
      ? [
          {
            id: `text-${message.subtaskId ?? message.id}`,
            type: 'assistant_text' as const,
            content: message.content,
          },
        ]
      : []),
  ]
}

export function withDisplayItems(items: Items) {
  return {
    runtimeDisplayItems: items,
    content: displayOrder(items).prose?.raw ?? '',
  }
}

function appendReply(items: Items, item: DisplayItem, order: Order) {
  const index = items.length
  const next = edit(items, index, item)
  const textIndices = appendHistory(order.textIndices, [index])
  orders.set(next, {
    positions: order.positions.append(item.id, { first: index, text: index }),
    appended: { to: order.positions, id: item.id },
    textIndices,
    prose: indexProse(next, textIndices, 0, textIndices.length, order.prose),
    previous:
      order.prose && !order.shiftedReply && !order.previous?.draftPrefix
        ? {
            ...(order.previous ?? { prose: order.prose, timelines: order.timelines }),
            draftPrefix: order.prose,
          }
        : undefined,
    lastBlockIndex: order.lastBlockIndex,
    timelines: new WeakMap(),
  })
  return next
}

// Text indices minus their ordinal count preceding blocks. Locate the
// last remaining block even when several adjacent paragraphs follow it.
function lastBlockBefore(end: number, text: number[]) {
  const count = end - text.length
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (text[mid]! - mid < count) low = mid + 1
    else high = mid
  }
  return count + low - 1
}

export function dropLastDisplayItem(items: Items) {
  const order = displayOrder(items)
  const item = items[items.length - 1]!
  const next = edit.dropLast(items)
  if (orders.has(next)) return next
  const text = item.type === 'assistant_text'
  const textIndices = text
    ? historyPrefix(order.textIndices, order.textIndices.length - 1)
    : order.textIndices
  const prose = text
    ? textIndices.length
      ? indexProse(next, textIndices, 0, textIndices.length, order.prose)
      : undefined
    : order.prose
  let previous = order.previous
  if (text) {
    if (!prose || order.shiftedReply) previous = undefined
    else if (previous?.draftPrefix) previous = { ...previous, draftPrefix: undefined }
    else if (previous?.trimmed) previous = undefined
    else
      previous = {
        ...(previous ?? { prose: order.prose!, timelines: order.timelines }),
        // Earlier paragraphs may have changed since the last render.
        // Compare the retained prefix of that render with the live prefix.
        trimmed: previous
          ? indexProse(next, textIndices, 0, textIndices.length, previous.prose)
          : prose,
      }
  }
  orders.set(next, {
    positions: order.positions.without(item.id),
    textIndices,
    previous,
    prose,
    lastBlockIndex: text ? order.lastBlockIndex : lastBlockBefore(next.length, textIndices),
    timelines: text ? new WeakMap() : order.timelines,
  })
  return next
}

export function upsertDisplayItem(
  items: Items,
  item: DisplayItem,
  replacesItemId = item.id,
  appended?: string
) {
  const order = displayOrder(items)
  const slot = order.positions.get(replacesItemId) ?? order.positions.get(item.id)
  if (!slot)
    return item.type === 'assistant_text'
      ? appendReply(items, item, order)
      : appendDisplayBlock(items, item.id)
  const index = slot.first
  if (!slot.repeated && item.type === 'block' && items[index]!.id === item.id) {
    if (slot.block) return items
    if (index === items.length - 1) {
      const next = appendDisplayBlock(dropLastDisplayItem(items), item.id)
      orders.get(next)!.appended = { to: order.positions, id: item.id }
      return next
    }
  }
  if (
    items[index]!.id === item.id &&
    !slot.repeated &&
    slot.text === index &&
    item.type === 'assistant_text'
  ) {
    if (items[index] === item) return items
    const next = edit(items, index, item)
    const before = order.prose!
    const prose = indexProse(
      next,
      order.textIndices,
      0,
      order.textIndices.length,
      before,
      index,
      appended
    )
    // Retain only the last rendered text tree, never a chain of event snapshots.
    // A corrected final reply may have moved past late agent steps. Its
    // visible timeline is reusable only while the text itself is unchanged.
    const previous =
      order.shiftedReply || (order.previous?.draftPrefix && index !== before.last)
        ? undefined
        : (order.previous ?? { prose: before, timelines: order.timelines })
    orders.set(next, { ...order, prose, shiftedReply: false, previous, timelines: new WeakMap() })
    return next
  }
  return items.flatMap((current, itemIndex) =>
    itemIndex === index ? [item] : current.id === item.id ? [] : [current]
  )
}
