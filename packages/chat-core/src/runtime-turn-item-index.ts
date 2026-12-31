import { EmptyBTree } from 'sorted-btree'
import type BTree from 'sorted-btree'
import type { RuntimeConversationItem as Item } from './runtime-conversation'
import { appendHistory, historyPrefix, replaceHistoryRow } from './runtime-history-pages'
import { isTerminalProcessingBlockStatus } from './runtime-turn-merge'
import {
  MAX_VISIBLE_RUNTIME_PROCESSING_BLOCKS as limit,
  isRuntimeRetryWaitBlock,
} from './runtime-turn-helpers'

type Index = {
  ids: BTree<string, number | number[]>
  openBlocks: BTree<number, undefined>
  latestGuidance: number
  reconnectCount: number
}
const indexes = new WeakMap<Item[], Index>()
const emptyOpenBlocks = EmptyBTree as BTree<number, undefined>

function isOpenBlock(item: Item) {
  return item.type === 'block' && !isTerminalProcessingBlockStatus(item.block.status)
}

function reconnectCount(item: Item) {
  return Number(item.type === 'block' && isRuntimeRetryWaitBlock(item.block))
}

// Each uninterrupted chain of appends shares one marker. No revision keeps
// its predecessors alive. A fork from an older revision starts a new chain.
type TextItem = Extract<Item, { type: 'assistant_text' }>
const textAppends = new WeakMap<Item, { end: number }>()

export function recordTextAppend(before: TextItem, after: Item) {
  if (after.type !== 'assistant_text') return
  const chain = textAppends.get(before) ?? { end: before.content.length }
  if (chain.end !== before.content.length) return
  chain.end = after.content.length
  textAppends.set(before, chain)
  textAppends.set(after, chain)
}

export function isKnownTextAppend(before: Item, after: Item): boolean {
  if (before.type !== 'assistant_text' || after.type !== 'assistant_text') return false
  const chain = textAppends.get(before)
  return !!chain && chain === textAppends.get(after) && before.content.length < after.content.length
}

// Keep the single position compact and retain native order for duplicate IDs.
function indexSuffix(items: Item[], start: number, previous?: Index) {
  const ids = previous ? previous.ids.clone() : (EmptyBTree.clone() as Index['ids'])
  let openBlocks = previous?.openBlocks ?? emptyOpenBlocks
  let latestGuidance = previous?.latestGuidance ?? -Infinity
  let reconnects = previous?.reconnectCount ?? 0
  for (let index = start; index < items.length; index++) {
    const item = items[index]
    const id = item.id
    const prior = ids.get(id)
    if (prior === undefined) ids.set(id, index)
    else ids.set(id, Array.isArray(prior) ? appendHistory(prior, [index]) : [prior, index])
    if (isOpenBlock(item)) {
      if (openBlocks === emptyOpenBlocks || openBlocks === previous?.openBlocks)
        openBlocks = openBlocks.clone()
      openBlocks.set(index, undefined)
    }
    if (item.type === 'user_message' && item.message.runtimeGuidance) {
      const at = Date.parse(item.message.createdAt ?? '')
      if (Number.isFinite(at)) latestGuidance = Math.max(latestGuidance, at)
    }
    reconnects += reconnectCount(item)
  }
  const result = { ids, openBlocks, latestGuidance, reconnectCount: reconnects }
  indexes.set(items, result)
  return result
}

function indexOfItems(items: Item[]) {
  return indexes.get(items) ?? indexSuffix(items, 0)
}

// Dense snapshots are copied on every delta. Positions survive content and
// status edits, but a change of ID, kind or order needs a new directory.
type Positions = Map<string, { first: number; blocks: number[] }>
const densePositions = new WeakMap<Item[], Positions>()

export function findTurnItem(items: Item[], id: string, blockOnly = false) {
  if (items.length > limit) {
    const index = indexOfItems(items).ids.get(id)
    if (index === undefined) return -1
    if (Array.isArray(index))
      return blockOnly ? (index.find(i => items[i].type === 'block') ?? -1) : index[0]
    return !blockOnly || items[index].type === 'block' ? index : -1
  }
  const entry = densePositions.get(items)?.get(id)
  if (entry) return blockOnly ? (entry.blocks[0] ?? -1) : entry.first
  return items.findIndex((item) => (!blockOnly || item.type === 'block') && item.id === id)
}

export function turnBlockIndexes(items: Item[], id: string): readonly number[] {
  if (items.length > limit) {
    const entry = indexOfItems(items).ids.get(id)
    if (entry === undefined) return []
    if (Array.isArray(entry)) return entry.filter(index => items[index].type === 'block')
    return items[entry].type === 'block' ? [entry] : []
  }
  const positions = densePositions.get(items)
  const cached = positions?.get(id)
  if (cached) return cached.blocks
  const blocks: number[] = []
  let first = -1
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (item.id !== id) continue
    if (first < 0) first = index
    if (item.type === 'block') blocks.push(index)
  }
  // Only retain requested IDs that exist, never arbitrary misses from the stream.
  if (first >= 0) {
    const directory: Positions = positions ?? new Map()
    directory.set(id, { first, blocks })
    if (!positions) densePositions.set(items, directory)
  }
  return blocks
}

export function mayHaveGuidance(items: Item[], createdAt: number) {
  return items.length <= limit || indexOfItems(items).latestGuidance >= createdAt
}

export function mayHaveReconnect(items: Item[]) {
  return items.length <= limit || indexOfItems(items).reconnectCount > 0
}

// A live turn can include a large persisted prefix of already settled items.
export function processingBlockCandidates(items: Item[]) {
  return items.length <= limit ? items.keys() : indexOfItems(items).openBlocks.keys()
}

export function appendTurnItem(items: Item[], item: Item) {
  if (items.length < limit) return [...items, item]
  const next = appendHistory(items, [item])
  indexSuffix(next, items.length, indexOfItems(items))
  return next
}

export function replaceTurnItem(items: Item[], index: number, item: Item) {
  if (items.length <= limit) {
    const next = items.slice()
    next[index] = item
    const positions = densePositions.get(items)
    if (positions && items[index].id === item.id && items[index].type === item.type)
      densePositions.set(next, positions)
    return next
  }
  const next = replaceHistoryRow(items, index, item)
  const prior = items[index]
  if (prior.id !== item.id || prior.type === 'user_message' || item.type === 'user_message')
    return next
  const previous = indexOfItems(items)
  const open = isOpenBlock(item)
  const reconnects = previous.reconnectCount + reconnectCount(item) - reconnectCount(prior)
  if (open === isOpenBlock(prior) && reconnects === previous.reconnectCount)
    indexes.set(next, previous)
  else {
    const openBlocks = open ? previous.openBlocks.with(index) : previous.openBlocks.without(index)
    indexes.set(next, { ...previous, openBlocks, reconnectCount: reconnects })
  }
  return next
}

export function replaceTurnSuffix(items: Item[], start: number, suffix: Item[]) {
  if (start <= limit) return items.slice(0, start).concat(suffix)
  const next = appendHistory(historyPrefix(items, start), suffix)
  const prior = indexOfItems(items)
  const ids = prior.ids.clone()
  let reconnects = prior.reconnectCount
  for (let i = items.length - 1; i >= start; i--) {
    const id = items[i].id
    const entry = ids.get(id)
    if (Array.isArray(entry))
      ids.set(id, entry.length === 2 ? entry[0] : historyPrefix(entry, entry.length - 1))
    else ids.delete(id)
    reconnects -= reconnectCount(items[i])
  }
  const openBlocks = prior.openBlocks.withoutRange(start, items.length, false)
  indexSuffix(next, start, { ...prior, ids, openBlocks, reconnectCount: reconnects })
  return next
}
