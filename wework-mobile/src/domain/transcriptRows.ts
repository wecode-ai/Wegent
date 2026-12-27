import BTree, { EmptyBTree } from 'sorted-btree'
import { appendHistory } from '../../../packages/chat-core/src/runtime-history-pages'
import type { ChatMessage } from '@/types/runtime'

interface TranscriptRows {
  order: ChatMessage[]
  live?: ChatMessage[]
  changedIndex?: number
}

const rows = new WeakMap<ChatMessage[], TranscriptRows>()

// Keep the initial page's linear-time index. Only new IDs need a persistent
// tree so a forked stream never changes the positions of an older snapshot.
export class AppendablePositions<T> {
  constructor(
    private readonly initial: ReadonlyMap<string, T>,
    private readonly tail: BTree<string, T> = EmptyBTree
  ) {}

  get(id: string) {
    return this.initial.get(id) ?? this.tail.get(id)
  }

  append(id: string, position: T) {
    return new AppendablePositions(this.initial, this.tail.with(id, position))
  }
}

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

function indexedView<T>(base: T[], read: (index: number) => T) {
  // Each edit wraps the original order, never the previous edit.
  return new Proxy(base, {
    get(target, key, receiver) {
      if (typeof key === 'string') {
        const index = Number(key)
        if (Number.isInteger(index) && index >= 0 && index < target.length && String(index) === key)
          return read(index)
      }
      // Paged methods and iterators close over the original rows. Native array
      // methods read the edited indices through this view instead.
      if (key !== 'length' && Object.prototype.hasOwnProperty.call(Array.prototype, key))
        return Reflect.get(Array.prototype, key, receiver)
      return Reflect.get(target, key, receiver)
    },
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
  })
}

// Only arrays that reach the timeline need a render index. Fixed ranges
// [0, 8), [8, 64), ... keep earlier children under the same React parents
// when more items arrive. Each edit copies one path, never earlier snapshots.
export type ItemRange<T> = { first: number; slot: number; key: string } & (
  { item: T; last: boolean } | { children: ItemRange<T>[] }
)
const ranges = new WeakMap<unknown[], ItemRange<unknown>[]>()

export function itemRanges<T extends { id: string }>(
  items: T[],
  source?: (item: T) => number | undefined,
  keyOf?: (item: T) => string
): ItemRange<T>[] {
  const cached = ranges.get(items)
  if (cached) return cached as ItemRange<T>[]
  const roots: ItemRange<T>[] = []
  let slot = -1
  let level: ItemRange<T>[] = items.map((item, first) => {
    slot = Math.max(slot + 1, source?.(item) ?? first)
    return {
      first,
      slot,
      key: `item:${keyOf?.(item) ?? item.id}`,
      item,
      last: first === items.length - 1,
    }
  })
  for (let width = 8; level.length; width *= 8) {
    const parents: ItemRange<T>[] = []
    for (const node of level) {
      if (node.slot < width) roots.push(node)
      else {
        const start = node.slot - (node.slot % width)
        const parent = parents.at(-1)
        if (parent && 'children' in parent && parent.slot === start) parent.children.push(node)
        else
          parents.push({ first: node.first, slot: start, key: `range:${start}`, children: [node] })
      }
    }
    level = parents
  }
  ranges.set(items, roots)
  return roots
}

function replaceRange<T>(nodes: ItemRange<T>[], index: number, item: T): ItemRange<T>[] {
  const updated = nodes.slice()
  let slot = nodes.length - 1
  while (nodes[slot]!.first > index) slot--
  const node = nodes[slot]!
  updated[slot] =
    'item' in node
      ? { ...node, item }
      : { ...node, children: replaceRange(node.children, index, item) }
  return updated
}

export function createIndexedEditor<T>() {
  const versions = new WeakMap<T[], { base: T[]; edits: BTree<number, T> }>()
  return (items: T[], index: number, value: T) => {
    const previous = versions.get(items)
    const append = index === items.length
    // Append below the edit overlay so alternating edits and appends never
    // wrap one snapshot in another. Only replacements retain render ranges.
    const source = previous?.base ?? items
    const base = append ? appendHistory(source, [value]) : source
    if (append && !previous) return base
    const prior: BTree<number, T> = previous?.edits ?? EmptyBTree
    const edits = append ? prior : prior.with(index, value, true)
    const view = indexedView(base, i => edits.get(i) ?? base[i]!)
    versions.set(view, { base, edits })
    const rendered = ranges.get(items)
    if (!append && rendered) ranges.set(view, replaceRange(rendered, index, value))
    return view
  }
}

const editRow = createIndexedEditor<ChatMessage>()

export function replaceStreamRow(messages: ChatMessage[], index: number, message: ChatMessage) {
  const view = editRow(messages, index, message)
  rows.set(view, { order: messageOrder(messages), changedIndex: index })
  return view
}

export interface PreviewOverlay {
  rows(live: ChatMessage[]): ChatMessage[]
}

export const MAX_PREVIEW_MESSAGES = 48

// A native segment can close before the first page of its successor arrives.
// Keep the same bounded, read-only text preview as a cold open.
export function previewRows(messages: readonly ChatMessage[]) {
  const rows = []
  let budget = 32000
  for (let i = messages.length - 1; i >= Math.max(0, messages.length - MAX_PREVIEW_MESSAGES); i--) {
    const { id, role, content, createdAt, status, pendingDelivery } = messages[i]
    if (
      status !== 'completed' ||
      pendingDelivery ||
      !content ||
      (role !== 'assistant' && role !== 'user')
    )
      continue
    budget -= id.length + content.length
    if (budget < 0) break
    rows.push({ id, role, content, createdAt })
  }
  return rows.reverse()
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
      last = indexedView(order, index =>
        index < offset ? layout[index]! : withAttachments(live[index - offset]!)
      )
      rows.set(last, { order, live })
      return last
    },
  }
}
