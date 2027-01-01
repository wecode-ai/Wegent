import BTree, { EmptyBTree } from 'sorted-btree'
import { appendHistory, historyPrefix } from '../../../packages/chat-core/src/runtime-history-pages'
import {
  isThinImagePayload,
  preserveCompletedImageArtifact,
} from '../../../packages/chat-core/src/runtime-turn-merge'
import type { ChatMessage } from '@/types/runtime'
import type { topLevelBlock } from './mobileSubagents'

interface TranscriptRows {
  order: ChatMessage[]
  live?: ChatMessage[]
  changedIndex?: number
}

const rows = new WeakMap<ChatMessage[], TranscriptRows>()

export interface InFlightRows {
  messages: ChatMessage[]
  positions: ReadonlyMap<string, number>
}

// Keep the initial page's linear-time index. Only new IDs need a persistent
// tree so a forked stream never changes the positions of an older snapshot.
export class AppendablePositions<T, K extends string | number = string> {
  constructor(
    private readonly initial: Pick<ReadonlyMap<K, T>, 'get'>,
    private readonly tail: BTree<K, T> = EmptyBTree,
    private readonly hidden: BTree<K, boolean> = EmptyBTree
  ) {}

  get(id: K) {
    return (this.hidden.has(id) ? undefined : this.initial.get(id)) ?? this.tail.get(id)
  }

  append(id: K, position: T) {
    return new AppendablePositions(this.initial, this.tail.with(id, position), this.hidden)
  }

  without(id: K) {
    // Only the immutable page needs a tombstone. A discarded live ID can be forgotten.
    const hidden = this.initial.get(id) === undefined ? this.hidden : this.hidden.with(id, true)
    return new AppendablePositions(this.initial, this.tail.without(id, true), hidden)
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

export function indexedView<T>(base: T[], read: (index: number) => T, length = base.length) {
  function indexOf(key: string | symbol) {
    if (typeof key !== 'string') return -1
    const index = Number(key)
    return Number.isInteger(index) && index >= 0 && index < length && String(index) === key
      ? index
      : -1
  }
  // Each edit wraps the original order, never the previous edit.
  const handler: ProxyHandler<T[]> = {
    get(target, key, receiver) {
      if (key === 'length') return length
      const index = indexOf(key)
      if (index >= 0) return read(index)
      // Paged methods and iterators close over the original rows. Native array
      // methods read the edited indices through this view instead.
      if (Object.prototype.hasOwnProperty.call(Array.prototype, key))
        return Reflect.get(Array.prototype, key, receiver)
      return Reflect.get(target, key, receiver)
    },
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
  }
  // Tool rows live in the render tree. Expose dense indices without allocating
  // a second array of placeholders for every snapshot.
  if (length !== base.length) {
    handler.has = (target, key) => indexOf(key) >= 0 || Reflect.has(target, key)
    handler.ownKeys = () => [...Array.from({ length }, (_, index) => String(index)), 'length']
    handler.getOwnPropertyDescriptor = (target, key) => {
      if (key === 'length')
        return { ...Reflect.getOwnPropertyDescriptor(target, key), value: length }
      const index = indexOf(key)
      if (index >= 0) return { value: read(index), enumerable: true, configurable: true }
      return Reflect.getOwnPropertyDescriptor(target, key)
    }
  }
  return new Proxy(base, handler)
}

// Fixed ranges [0, 8), [8, 64), ... keep existing React parents stable.
// "first" is the first editable index in a branch. Dense editors use array
// indices, while tool rows use source slots that survive neighbouring merges.
export type ItemRange<T> = { first: number; slot: number; key: string } & (
  { item: T; last: boolean } | { children: ItemRange<T>[]; count: number }
)
const RANGE_SIZE = 8
const ranges = new WeakMap<unknown[], ItemRange<unknown>[]>()
const customRanges = new WeakMap<unknown[], ItemRange<unknown>[]>()
const positionedRanges = new WeakMap<unknown[], { roots: ItemRange<unknown>[]; length: number }>()

function itemKey<T extends { id: string }>(item: T, keyOf?: (item: T) => string) {
  return `item:${keyOf?.(item) ?? item.id}`
}

function rangeChildren<T>(parents: ItemRange<T>[], node: ItemRange<T>, width: number) {
  const slot = node.slot - (node.slot % width)
  const parent = parents.at(-1)
  const count = 'item' in node ? 1 : node.count
  if (parent && 'children' in parent && parent.slot === slot) {
    parent.count += count
    return parent.children
  }
  const children: ItemRange<T>[] = []
  parents.push({ first: node.first, slot, key: `range:${slot}`, children, count })
  return children
}

export function itemRanges<T extends { id: string }>(
  items: T[],
  source?: (item: T) => number | undefined,
  keyOf?: (item: T) => string
): ItemRange<T>[] {
  if (source && !keyOf) {
    // A single render can follow multiple edits. Resolve only the suffix
    // against the new immutable position lookup, keeping sparse slots intact.
    const prior = positionedRanges.get(items)
    if (prior?.length === items.length) return prior.roots as ItemRange<T>[]
    let roots = prior ? (prior.roots as ItemRange<T>[]) : buildRanges(items, source)
    if (prior) {
      let slot = prior.length ? toolLeaf(roots, prior.length - 1).slot : -1
      for (let i = prior.length; i < items.length; i++) {
        const item = items[i]!
        slot = Math.max(slot + 1, source(item) ?? i)
        roots = appendRange(roots, i, item, slot)
      }
    }
    positionedRanges.set(items, { roots, length: items.length })
    return roots
  }
  const cache = keyOf ? customRanges : ranges
  const cached = cache.get(items)
  if (cached) return cached as ItemRange<T>[]
  const roots = buildRanges(items, source, keyOf)
  cache.set(items, roots)
  return roots
}

function buildRanges<T extends { id: string }>(
  items: T[],
  source?: (item: T) => number | undefined,
  keyOf?: (item: T) => string,
  positions?: number[]
) {
  const roots: ItemRange<T>[] = []
  let slot = -1
  let level: ItemRange<T>[] = items.map((item, first) => {
    if (positions) {
      const next = positions[first]!
      if (!Number.isSafeInteger(next) || next <= slot) throw new RangeError('Invalid tool row slot')
      slot = next
    } else slot = Math.max(slot + 1, source?.(item) ?? first)
    return {
      first: positions ? slot : first,
      slot,
      key: itemKey(item, keyOf),
      item,
      last: first === items.length - 1,
    }
  })
  for (let width = RANGE_SIZE; level.length; width *= RANGE_SIZE) {
    const parents: ItemRange<T>[] = []
    for (const node of level) {
      if (node.slot < width) roots.push(node)
      else rangeChildren(parents, node, width).push(node)
    }
    level = parents
  }
  return roots
}

function updateRange<T>(
  nodes: ItemRange<T>[],
  index: number,
  change: { item: T; key?: string; last?: boolean } | { last: boolean } | null
): ItemRange<T>[] {
  const updated = nodes.slice()
  let slot = nodes.length - 1
  while (nodes[slot]!.first > index) slot--
  const node = nodes[slot]!
  if ('item' in node) {
    if (change) updated[slot] = { ...node, ...change }
    else updated.splice(slot, 1)
  } else {
    const children = updateRange(node.children, index, change)
    if (children.length)
      updated[slot] = {
        ...node,
        first: children[0]!.first,
        children,
        count: change ? node.count : node.count - 1,
      }
    else updated.splice(slot, 1)
  }
  return updated
}

function appendRange<T>(
  roots: ItemRange<T>[],
  first: number,
  item: T & { id: string },
  slot = first
) {
  // Clearing the old tail copies the entire right edge. Only those copies
  // and newly created parents can receive the new leaf.
  const updated = roots.length ? updateRange(roots, first - 1, { last: false }) : []
  const leaf = { first, slot, key: itemKey(item), item, last: true }
  let nodes = updated
  let width = 1
  while (width * RANGE_SIZE <= slot) width *= RANGE_SIZE
  for (; width > 1; width /= RANGE_SIZE) nodes = rangeChildren(nodes, leaf, width)
  nodes.push(leaf)
  return updated
}

// Tool groups can absorb neighbouring rows when parallel commands finish.
// Their source slots remain stable, while branch counts track dense indices.
export function initializeToolRows<T extends { id: string }>(rows: T[], positions: number[]) {
  if (rows.length !== positions.length || ranges.has(rows))
    throw new RangeError('Expected one source slot per new tool row')
  ranges.set(rows, buildRanges(rows, undefined, undefined, positions))
  return rows
}

function toolLeaf<T>(nodes: ItemRange<T>[], index: number): { item: T; slot: number } {
  for (const node of nodes) {
    const count = 'item' in node ? 1 : node.count
    if (index < count) return 'item' in node ? node : toolLeaf(node.children, index)
    index -= count
  }
  throw new RangeError('Invalid tool row index')
}

export function toolRowSlot(rows: unknown[], index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= rows.length)
    throw new RangeError('Invalid tool row index')
  const nodes = ranges.get(rows)
  return nodes ? toolLeaf(nodes, index).slot : index
}

export function toolRowIndex(rows: unknown[], slot: number): number | undefined {
  if (!Number.isSafeInteger(slot) || slot < 0) return
  let nodes = ranges.get(rows)
  if (!nodes) return slot < rows.length ? slot : undefined
  let index = 0
  while (nodes.length) {
    let i = 0
    while (i + 1 < nodes.length && nodes[i + 1]!.slot <= slot) {
      const prior = nodes[i++]!
      index += 'item' in prior ? 1 : prior.count
    }
    const node: ItemRange<unknown> = nodes[i]!
    if (slot < node.slot) return
    if ('item' in node) return slot === node.slot ? index : undefined
    nodes = node.children
  }
}

export function editToolRows<T extends { id: string }>(
  rows: T[],
  index: number,
  remove: number,
  row?: T,
  appendSlot?: number
): T[] {
  const end = index + remove
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    end > rows.length ||
    !Number.isInteger(remove) ||
    remove < 0 ||
    remove > 3 ||
    (remove === 0 ? index !== rows.length || !row : appendSlot !== undefined)
  )
    throw new RangeError('Invalid tool row edit')
  let roots = itemRanges(rows)
  if (!remove) {
    const minimum = index ? toolRowSlot(rows, index - 1) + 1 : 0
    const slot = appendSlot ?? minimum
    if (!Number.isSafeInteger(slot) || slot < minimum) throw new RangeError('Invalid tool row slot')
    roots = appendRange(roots, slot, row!)
  } else {
    for (let i = end - 1; i >= index; i--) {
      const change =
        i === index && row ? { item: row, key: itemKey(row), last: end === rows.length } : null
      roots = updateRange(roots, toolRowSlot(rows, i), change)
    }
    if (!row && index && end === rows.length)
      roots = updateRange(roots, toolRowSlot(rows, index - 1), { last: true })
  }
  const length = rows.length - remove + (row ? 1 : 0)
  const view = indexedView<T>([], i => toolLeaf(roots, i).item, length)
  ranges.set(view, roots)
  return view
}

export function createIndexedEditor<T extends { id: string }>({ stablePositions = false } = {}) {
  const versions = new WeakMap<T[], { base: T[]; edits: BTree<number, T> }>()
  function dropLast(items: T[]) {
    const prior = versions.get(items)
    const length = items.length - 1
    const base = historyPrefix(prior?.base ?? items, length)
    const edits = prior?.edits.without(length, true)
    if (!length) return base
    let view = base
    if (edits?.size) {
      view = indexedView(base, i => edits.get(i) ?? base[i]!)
      versions.set(view, { base, edits })
    }
    const rendered = stablePositions && positionedRanges.get(items)
    if (rendered && !positionedRanges.has(view)) {
      // Batched appends may not have been rendered yet. Otherwise remove
      // the final leaf and promote its neighbour without rebuilding the tree.
      if (rendered.length <= length) positionedRanges.set(view, rendered)
      else {
        const prefix = updateRange(rendered.roots, length, null)
        positionedRanges.set(view, {
          roots: updateRange(prefix, length - 1, { last: true }),
          length,
        })
      }
    }
    return view
  }
  function edit(items: T[], index: number, value: T) {
    const previous = versions.get(items)
    const append = index === items.length
    // Append below the edit overlay so alternating edits and appends never
    // wrap one snapshot in another.
    const source = previous?.base ?? items
    const base = append ? appendHistory(source, [value]) : source
    let view = base
    if (!append || previous) {
      const prior: BTree<number, T> = previous?.edits ?? EmptyBTree
      const edits = append ? prior : prior.with(index, value, true)
      view = indexedView(base, i => edits.get(i) ?? base[i]!)
      versions.set(view, { base, edits })
    }
    const rendered = ranges.get(items)
    if (rendered)
      ranges.set(
        view,
        append
          ? appendRange(rendered, index, value)
          : updateRange(rendered, index, { item: value, key: itemKey(value) })
      )
    const prior = (!append || stablePositions) && positionedRanges.get(items)
    if (prior) {
      positionedRanges.set(
        view,
        index >= prior.length
          ? prior
          : {
              length: prior.length,
              roots: updateRange(prior.roots, index, { item: value, key: itemKey(value) }),
            }
      )
    }
    // An append can switch the presentation mode and its custom keys.
    const custom = !append && customRanges.get(items)
    if (custom) customRanges.set(view, updateRange(custom, index, { item: value }))
    return view
  }
  return Object.assign(edit, { dropLast })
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

export function sameNativeSession(a: ChatMessage, b: ChatMessage) {
  return (
    !!a.taskId &&
    a.taskId === b.taskId &&
    !!a.threadId?.trim() &&
    a.threadId === b.threadId &&
    (a.sessionOffset ?? 0) === (b.sessionOffset ?? 0)
  )
}

export function sameMessageTurn(a: ChatMessage, b: ChatMessage) {
  return (
    !!a.subtaskId &&
    a.subtaskId === b.subtaskId &&
    (a.sessionOffset ?? 0) === (b.sessionOffset ?? 0) &&
    (!a.taskId || !b.taskId || a.taskId === b.taskId) &&
    (!a.threadId || !b.threadId || a.threadId === b.threadId) &&
    (a.turnId ?? a.subtaskId) === (b.turnId ?? b.subtaskId)
  )
}

// A thin page can omit the file on a completed image. Only a matching native
// reply and tool can supply it. An explicit replacement or removal always wins.
export function retainGeneratedImages(
  previous: ChatMessage,
  next: ChatMessage,
  lookup: typeof topLevelBlock
) {
  if (
    !previous.blocks?.length ||
    !next.blocks?.length ||
    previous.blocks === next.blocks ||
    !sameMessageTurn(previous, next)
  )
    return next
  let blocks: ChatMessage['blocks']
  for (const [index, block] of next.blocks.entries()) {
    if (
      block.type !== 'tool' ||
      block.toolName !== 'image_generation' ||
      block.status !== 'done' ||
      !isThinImagePayload(block.renderPayload)
    )
      continue
    const old = lookup(previous.blocks, block.id)
    if (
      old?.type !== 'tool' ||
      old.subtaskId !== block.subtaskId ||
      old.parentToolUseId !== block.parentToolUseId
    )
      continue
    const merged = preserveCompletedImageArtifact(
      { type: 'block', id: block.id, block: old },
      { type: 'block', id: block.id, block }
    )
    if (merged.type !== 'block' || merged.block.type !== 'tool' || merged.block === block) continue
    blocks ??= next.blocks.slice()
    blocks[index] = merged.block
  }
  return blocks ? { ...next, blocks } : next
}

// A refresh can replace every attachment while its list cell is recycled.
// Carry only the row identity through the existing merge, never the old files.
type GalleryRow = Pick<ChatMessage, 'id'>
type Attachments = NonNullable<ChatMessage['attachments']>
const galleryRows = new WeakMap<Attachments, Map<string, GalleryRow>>()

function bindGalleryRow(files: Attachments, row: GalleryRow) {
  const byId = galleryRows.get(files) ?? new Map<string, GalleryRow>()
  byId.set(row.id, row)
  galleryRows.set(files, byId)
  return row
}

export function attachmentGalleryRow(message: ChatMessage): GalleryRow {
  const { id, attachments } = message
  if (!attachments?.length) return message
  const prior = galleryRows.get(attachments)?.get(id)
  return prior ?? (attachments.length === 1 ? message : bindGalleryRow(attachments, { id }))
}

export function indexMessages(
  messages: ChatMessage[],
  lookup: typeof topLevelBlock | undefined,
  unique = new Map<string, ChatMessage>()
) {
  for (const message of messages) {
    const previous = unique.get(message.id)
    const next = previous && lookup ? retainGeneratedImages(previous, message, lookup) : message
    const attachments = previous?.attachments
    if (attachments && next.attachments?.length && next.attachments !== attachments) {
      const row = galleryRows.get(attachments)?.get(message.id)
      if (row) bindGalleryRow(next.attachments, row)
    }
    unique.set(message.id, !next.attachments && attachments ? { ...next, attachments } : next)
  }
  return unique
}

export function createPreviewOverlay(preview: ChatMessage[]): PreviewOverlay {
  // The bounded disk preview has no processing blocks.
  const byId = indexMessages(preview, undefined)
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
