import type { ChatMessage, ChatProcessingBlock } from '@/types/runtime'
import type { RuntimeDisplayOrder } from '../../../packages/chat-core/src/runtime-turn-projection'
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
}
const orders = new WeakMap<Items, Order>()
const edit = createIndexedEditor<DisplayItem>()

// Only prose can change without replacing the presentation order. The
// reducer, turn ownership and timeline all use this same immutable layout.
export function displayOrder(items: Items) {
  const known = orders.get(items)
  if (known) return known
  const order: Order = { positions: new Map(), textIndices: [], lastBlockIndex: -1 }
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
  orders.set(items, order)
  return order
}

export function sameDisplayOrder(before?: Items, after?: Items) {
  if (before === after) return true
  return !!before && !!after && orders.has(before) && orders.get(before) === orders.get(after)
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
  const { textIndices } = displayOrder(items)
  return {
    runtimeDisplayItems: items,
    content: textIndices
      .map(index => {
        const item = items[index]!
        return item.type === 'assistant_text' ? item.content : ''
      })
      .join('\n\n'),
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
    orders.set(next, order)
    return next
  }
  return items.flatMap((current, itemIndex) =>
    itemIndex === index ? [item] : current.id === item.id ? [] : [current]
  )
}
