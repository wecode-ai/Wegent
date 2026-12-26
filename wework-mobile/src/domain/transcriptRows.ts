import BTree, { EmptyBTree } from 'sorted-btree'
import type { ChatMessage } from '@/types/runtime'

interface TranscriptRows {
  order: ChatMessage[]
  live?: ChatMessage[]
  base?: ChatMessage[]
  edits?: BTree<number, ChatMessage>
  changedIndex?: number
}

const rows = new WeakMap<ChatMessage[], TranscriptRows>()

// An item can occur in more than one row. Stream events belong to the first
// occurrence, while the agent overview displays the most recent occurrence.
export class ItemRows<T> {
  constructor(private readonly items = new BTree<string, BTree<number, T>>()) {}

  clone() {
    return new ItemRows(this.items.clone())
  }

  get size() {
    return this.items.size
  }

  first(id: string) {
    return this.items.get(id)?.minKey()
  }

  indices(id: string) {
    return this.items.get(id)?.keys() ?? []
  }

  latest(id: string) {
    const occurrences = this.items.get(id)
    return occurrences?.get(occurrences.maxKey()!)
  }

  set(id: string, index: number, value: T | undefined) {
    const current: BTree<number, T> = this.items.get(id) ?? EmptyBTree
    const next =
      value === undefined ? current.without(index, true) : current.with(index, value, true)
    if (next.size) this.items.set(id, next)
    else this.items.delete(id)
  }
}

// LegendList compares every key when its data array changes. Retain the order
// for its keys and read each visible cell from the current immutable snapshot.
export function messageOrder(messages: ChatMessage[]) {
  return rows.get(messages)?.order ?? messages
}

export function liveMessages(messages: ChatMessage[]) {
  return rows.get(messages)?.live ?? messages
}

export function retainMessageOrder(previous: ChatMessage[], next: ChatMessage[]) {
  if (next !== previous && previous.length === next.length)
    rows.set(next, { order: messageOrder(previous) })
  return next
}

export function changedStreamIndex(messages: ChatMessage[]) {
  return rows.get(messages)?.changedIndex
}

function indexedRows(source: TranscriptRows, read: (index: number) => ChatMessage) {
  // Preserve normal array indexing, iteration, .at() and the reducer's immutable
  // array contract. The target is always the original order, never a proxy chain.
  const view = new Proxy(source.base ?? source.order, {
    get(target, key, receiver) {
      if (typeof key === 'string') {
        const index = Number(key)
        if (Number.isInteger(index) && index >= 0 && index < target.length && String(index) === key)
          return read(index)
      }
      return Reflect.get(target, key, receiver)
    },
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
  })
  rows.set(view, source)
  return view
}

export function replaceStreamRow(messages: ChatMessage[], index: number, message: ChatMessage) {
  const order = messageOrder(messages)
  const base = rows.get(messages)?.base ?? messages
  const previous: BTree<number, ChatMessage> = rows.get(messages)?.edits ?? EmptyBTree
  const edits = previous.with(index, message, true)
  return indexedRows({ order, base, edits, changedIndex: index }, i => edits.get(i) ?? base[i]!)
}

export interface PreviewOverlay {
  rows(live: ChatMessage[]): ChatMessage[]
}

export function indexMessages(messages: ChatMessage[], unique = new Map<string, ChatMessage>()) {
  for (const message of messages) {
    const attachments = unique.get(message.id)?.attachments
    unique.set(
      message.id,
      !message.attachments && attachments ? { ...message, attachments } : message
    )
  }
  return unique
}

export function createPreviewOverlay(preview: ChatMessage[]): PreviewOverlay {
  const byId = indexMessages(preview)
  // Once the stream has owned an ID it must never fall back to a disk draft,
  // even if a retry removes the entire live segment.
  const remaining = new Map(byId)
  function previewPrefix() {
    const prefix = [...remaining.values()]
    rows.set(prefix, { order: prefix, live: [] })
    return prefix
  }
  let prefix = previewPrefix()
  const enriched = new WeakMap<ChatMessage, ChatMessage>()
  function withAttachments(message: ChatMessage) {
    const attachments = byId.get(message.id)?.attachments
    if (message.attachments || !attachments?.length) return message
    let result = enriched.get(message)
    if (!result) {
      result = { ...message, attachments }
      enriched.set(message, result)
    }
    return result
  }

  let liveOrder: ChatMessage[] | undefined
  let order: ChatMessage[] = prefix
  let last: ChatMessage[] | undefined
  return {
    rows(live) {
      if (!live.length) return prefix
      if (last && liveMessages(last) === live) return last
      const nextOrder = messageOrder(live)
      if (liveOrder !== nextOrder) {
        const before = remaining.size
        for (const row of nextOrder) {
          remaining.delete(row.id)
          if (!remaining.size) break
        }
        if (remaining.size !== before) prefix = previewPrefix()
        order = prefix.length ? [...prefix, ...nextOrder] : nextOrder
        liveOrder = nextOrder
      }
      const offset = order.length - live.length
      const layout = order
      last = indexedRows({ order, live }, index =>
        index < offset ? layout[index]! : withAttachments(live[index - offset]!)
      )
      return last
    },
  }
}
