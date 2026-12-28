import { EmptyBTree } from 'sorted-btree'
import type BTree from 'sorted-btree'
import type { RuntimeConversationItem as Item } from './runtime-conversation'
import { appendHistory, historyPrefix, replaceHistoryRow } from './runtime-history-pages'
import {
  MAX_VISIBLE_RUNTIME_PROCESSING_BLOCKS as limit,
  isRuntimeRetryWaitBlock,
} from './runtime-turn-helpers'

type Index = {
  ids: BTree<string, number>
  latestGuidance: number
  reconnect: boolean
}
const indexes = new WeakMap<Item[], Index>()

// Only the changed suffix needs indexing. A duplicate ID requires native order lookup.
function indexSuffix(items: Item[], start: number, previous?: Index) {
  const ids = previous ? previous.ids.clone() : (EmptyBTree.clone() as BTree<string, number>)
  let latestGuidance = previous?.latestGuidance ?? -Infinity
  let reconnect = previous?.reconnect ?? false
  for (let index = start; index < items.length; index++) {
    const item = items[index]
    const id = item.id
    ids.set(id, ids.has(id) ? -1 : index)
    if (item.type === 'user_message' && item.message.runtimeGuidance) {
      const at = Date.parse(item.message.createdAt ?? '')
      if (Number.isFinite(at)) latestGuidance = Math.max(latestGuidance, at)
    }
    if (item.type === 'block' && isRuntimeRetryWaitBlock(item.block)) reconnect = true
  }
  const result = { ids, latestGuidance, reconnect }
  indexes.set(items, result)
  return result
}

function indexOfItems(items: Item[]) {
  return indexes.get(items) ?? indexSuffix(items, 0)
}

export function findTurnItem(items: Item[], id: string, blockOnly = false) {
  if (items.length > limit) {
    const index = indexOfItems(items).ids.get(id)
    if (index === undefined) return -1
    if (index >= 0) return !blockOnly || items[index].type === 'block' ? index : -1
  }
  return items.findIndex((item) => (!blockOnly || item.type === 'block') && item.id === id)
}

export function mayHaveGuidance(items: Item[], createdAt: number) {
  return items.length <= limit || indexOfItems(items).latestGuidance >= createdAt
}

export function mayHaveReconnect(items: Item[]) {
  return items.length <= limit || indexOfItems(items).reconnect
}

export function appendTurnItem(items: Item[], item: Item) {
  if (items.length < limit) return [...items, item]
  const next = appendHistory(items, [item])
  indexSuffix(next, items.length, indexOfItems(items))
  return next
}

export function replaceTurnItem(items: Item[], index: number, item: Item) {
  const shared = items.length > limit && index === items.length - 1
  const next = shared ? replaceHistoryRow(items, index, item) : items.slice()
  if (!shared) next[index] = item
  if (items.length > limit) {
    const prior = items[index]
    if (
      prior.id === item.id &&
      indexOfItems(items).ids.get(prior.id) === index &&
      prior.type !== 'user_message' &&
      item.type !== 'user_message' &&
      (prior.type === 'block' && isRuntimeRetryWaitBlock(prior.block)) ===
        (item.type === 'block' && isRuntimeRetryWaitBlock(item.block))
    ) {
      indexes.set(next, indexOfItems(items))
    }
  }
  return next
}

export function replaceTurnSuffix(items: Item[], start: number, suffix: Item[]) {
  if (start <= limit) return items.slice(0, start).concat(suffix)
  const next = appendHistory(historyPrefix(items, start), suffix)
  const prior = indexOfItems(items)
  const ids = prior.ids.clone()
  for (let i = start; i < items.length; i++) {
    const id = items[i].id
    if (ids.get(id) === -1) return next
    ids.delete(id)
  }
  indexSuffix(next, start, { ...prior, ids })
  return next
}
