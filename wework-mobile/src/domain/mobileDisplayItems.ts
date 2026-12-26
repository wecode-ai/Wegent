import type { ChatMessage, ChatNarrativeBlock, ChatProcessingBlock } from '@/types/runtime'
import {
  runtimeProsePart,
  type RuntimeDisplayOrder,
  type RuntimeDisplayTimeline,
} from '../../../packages/chat-core/src/runtime-turn-projection'
import { createIndexedEditor } from './transcriptRows'

type Items = NonNullable<ChatMessage['runtimeDisplayItems']>
export type DisplayItem = Items[number]
interface Position {
  first: number
  text?: number
  block?: boolean
  repeated?: boolean
}
interface Order extends RuntimeDisplayOrder<ChatProcessingBlock> {
  positions: Map<string, Position>
  prose?: Prose
  previous?: { prose: Prose; timelines: Order['timelines'] }
}
type Timeline = RuntimeDisplayTimeline<ChatProcessingBlock>
type Prose = ReturnType<typeof runtimeProsePart> & {
  first: number
  last: number
  left?: Prose
  right?: Prose
}
const orders = new WeakMap<Items, Order>()
const edit = createIndexedEditor<DisplayItem>()
const editSegment = createIndexedEditor<Timeline['segments'][number]>()

function joinVisible(left: string, right: string) {
  return left && right ? left + '\n\n' + right : left || right
}

// Share untouched paragraph ranges across snapshots, including a batch of
// edits to different positions before the next render.
function indexProse(
  items: Items,
  indices: number[],
  start: number,
  end: number,
  previous?: Prose,
  changed = -1
): Prose {
  if (previous && (changed < previous.first || changed > previous.last)) return previous
  const first = indices[start]
  const last = indices[end - 1]
  if (first === last) {
    const item = items[first]
    if (item.type !== 'assistant_text') throw new Error('Invalid assistant text position')
    return { first, last, ...runtimeProsePart(item.content) }
  }
  const mid = Math.floor((start + end) / 2)
  const left = indexProse(items, indices, start, mid, previous?.left, changed)
  const right = indexProse(items, indices, mid, end, previous?.right, changed)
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

function updateTimeline(
  timeline: Timeline,
  before: Prose,
  after: Prose,
  root = after
): Timeline | undefined {
  if (before === after) return timeline
  if (before.left && before.right) {
    const left = updateTimeline(timeline, before.left, after.left!, root)
    return left && updateTimeline(left, before.right, after.right!, root)
  }
  if (before.display === after.display) return timeline
  // Appearing or disappearing prose can split or merge processing groups.
  if (Boolean(before.display) !== Boolean(after.display)) return
  const span = timeline.spans.get(after.first)
  if (!span) return timeline
  const previous = timeline.segments[span.segment]
  if (previous.kind !== 'content') throw new Error('Invalid assistant text segment')
  const content =
    span.first === span.last ? after.display : regionContent(root, span.first, span.last)
  const segments = editSegment(timeline.segments, span.segment, { ...previous, content })
  return { ...timeline, segments }
}

export function retainProcessingEdits(
  before: ChatProcessingBlock[],
  after: ChatProcessingBlock[],
  edits: ChatNarrativeBlock[],
  editBlock: (
    blocks: ChatProcessingBlock[],
    index: number,
    block: ChatNarrativeBlock
  ) => ChatProcessingBlock[],
  items: Items | undefined
) {
  if (!items) return
  const order = displayOrder(items, before)
  const timeline = order.timelines.get(before)
  if (!timeline) return
  let { segments } = timeline
  for (const block of edits) {
    for (const { segment, index } of timeline.narratives.get(block.id) ?? []) {
      const previous = segments[segment]
      if (previous.kind !== 'processing') throw new Error('Invalid processing segment')
      const blocks = editBlock(previous.blocks, index, block)
      segments = editSegment(segments, segment, { ...previous, blocks })
    }
  }
  order.timelines.set(after, { ...timeline, segments })
}

// Only prose can change without replacing the presentation order. The
// reducer, turn ownership and timeline all use this same immutable layout.
export function displayOrder(items: Items, blocks?: ChatProcessingBlock[]) {
  const known = orders.get(items)
  if (known) {
    if (blocks && known.previous) {
      const { timelines, prose } = known.previous
      known.previous = undefined
      const timeline = timelines.get(blocks)
      const updated = timeline && updateTimeline(timeline, prose, known.prose!)
      if (updated) known.timelines.set(blocks, updated)
    }
    return known
  }
  const order: Order = {
    positions: new Map(),
    textIndices: [],
    lastBlockIndex: -1,
    timelines: new WeakMap(),
  }
  items.forEach((item, index) => {
    let slot = order.positions.get(item.id)
    if (!slot) {
      slot = { first: index }
      order.positions.set(item.id, slot)
    } else slot.repeated = true
    if (item.type === 'block') {
      slot.block = true
      order.lastBlockIndex = index
    } else {
      slot.text ??= index
      order.textIndices.push(index)
    }
  })
  // A single final reply needs neither a join nor an ordered projection.
  if (order.textIndices.length > 1 || order.lastBlockIndex > (order.textIndices[0] ?? Infinity))
    order.prose = indexProse(items, order.textIndices, 0, order.textIndices.length)
  orders.set(items, order)
  return order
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
  const { prose, textIndices } = displayOrder(items)
  const single = textIndices.length === 1 ? items[textIndices[0]] : undefined
  return {
    runtimeDisplayItems: items,
    content: prose?.raw ?? (single?.type === 'assistant_text' ? single.content : ''),
  }
}

export function upsertDisplayItem(items: Items, item: DisplayItem, replacesItemId = item.id) {
  const order = displayOrder(items)
  const slot = order.positions.get(replacesItemId) ?? order.positions.get(item.id)
  if (!slot) return [...items, item]
  const index = slot.first
  if (
    items[index]!.id === item.id &&
    !slot.repeated &&
    slot.text === index &&
    item.type === 'assistant_text'
  ) {
    if (items[index] === item) return items
    const next = edit(items, index, item)
    if (!order.prose) {
      orders.set(next, order)
      return next
    }
    const prose = indexProse(
      next,
      order.textIndices,
      0,
      order.textIndices.length,
      order.prose,
      index
    )
    // Retain only the last rendered text tree, never a chain of event snapshots.
    const previous = order.previous ?? { prose: order.prose, timelines: order.timelines }
    orders.set(next, { ...order, prose, previous, timelines: new WeakMap() })
    return next
  }
  return items.flatMap((current, itemIndex) =>
    itemIndex === index ? [item] : current.id === item.id ? [] : [current]
  )
}
