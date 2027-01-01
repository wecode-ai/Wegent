// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { useMemo, useSyncExternalStore } from 'react'

type Fields<T> = (item: T) => Iterable<string | undefined>
type Group<T> = (item: T) => string | undefined
type Find<T> = (query: string, key?: string) => readonly T[]
type Label<T> = { item: T; text: string; key: string }
type Children<T> = Map<string, Branch<T>>
interface Branch<T> {
  matches: T[]
  labels: Label<T>[]
  children?: Children<T>
}

// Bound a scan by fields, since one choice can contribute an entire catalog.
const bucketSize = 64

function* labelsFor<T>(items: readonly T[], fields: Fields<T>, group?: Group<T>) {
  for (const item of items) {
    const key = group?.(item) ?? ''
    for (const field of fields(item)) yield { item, key, text: field?.toLocaleLowerCase() ?? '' }
  }
}

function matchingItems<T>(labels: Label<T>[], query: string, key: string): T[] {
  const matches: T[] = []
  for (const { item, text, key: group } of labels) {
    if (key === group && matches.at(-1) !== item && text.includes(query)) matches.push(item)
  }
  return matches
}

// Labels arrive in directory order, including all occurrences within each field.
function append<T>(children: Children<T>, char: string, label: Label<T>) {
  let branch = children.get(char)
  if (!branch) {
    branch = { matches: [], labels: [] }
    children.set(char, branch)
  }
  if (branch.matches.at(-1) !== label.item) branch.matches.push(label.item)
  if (!branch.children && branch.labels.at(-1) !== label) branch.labels.push(label)
  return branch
}

function split<T>(labels: Label<T>[], prefix: string) {
  const children: Children<T> = new Map()
  for (const label of labels) {
    const { text } = label
    let offset = text.indexOf(prefix)
    while (offset >= 0) {
      const char = text[offset + prefix.length]
      if (char) append(children, char, label)
      offset = text.indexOf(prefix, offset + 1)
    }
  }
  return children
}

function addSuffix<T>(children: Children<T>, label: Label<T>, start: number) {
  const { text } = label
  for (let offset = start; offset < text.length; offset++) {
    const branch = append(children, text[offset], label)
    if (branch.labels.length > bucketSize) {
      // Redistribute the previous bucket. This loop continues the incoming suffix.
      branch.labels.pop()
      branch.children = split(branch.labels, text.slice(start, offset + 1))
      branch.labels = []
    }
    if (!branch.children) return
    children = branch.children
  }
}

function lookup<T>(children: Children<T> | undefined, query: string, key: string): readonly T[] {
  for (let offset = 0; offset < query.length; offset++) {
    const branch: Branch<T> | undefined = children?.get(query[offset])
    if (!branch) return []
    if (offset === query.length - 1) return branch.matches
    if (!branch.children) return matchingItems(branch.labels, query, key)
    children = branch.children
  }
  return []
}

async function indexChoices<T>(labels: Iterable<Label<T>>, signal: AbortSignal): Promise<Find<T>> {
  const roots = new Map<string, Children<T>>()
  let started = performance.now()
  for (const label of labels) {
    if (performance.now() - started >= 4) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      signal.throwIfAborted()
      started = performance.now()
    }
    let root = roots.get(label.key)
    if (!root) {
      root = new Map()
      roots.set(label.key, root)
    }
    for (let i = 0; i < label.text.length; i++) addSuffix(root, label, i)
  }
  return (query, key = '') => lookup(roots.get(key), query, key)
}

type Search<T> = Find<T> | ReturnType<typeof createAsyncResource<Find<T>>>

function createSearch<T>(items: readonly T[], fields: Fields<T>, group?: Group<T>): Search<T> {
  if (items.length <= bucketSize) {
    const labels: Label<T>[] = []
    for (const label of labelsFor(items, fields, group)) {
      labels.push(label)
      if (labels.length > bucketSize) break
    }
    if (labels.length <= bucketSize) return (query, key = '') => matchingItems(labels, query, key)
  }
  return createAsyncResource('choice-search', signal =>
    indexChoices(labelsFor(items, fields, group), signal)
  )
}

// Reuse one projection per immutable directory. The resource cancels unfinished
// work when the last search closes and keeps completed results for the next one.
const searches = new WeakMap<
  readonly unknown[],
  { fields: unknown; group: unknown; search: unknown }
>()

function searchFor<T>(items: readonly T[], fields: Fields<T>, group?: Group<T>) {
  const cached = searches.get(items)
  if (cached?.fields === fields && cached.group === group) return cached.search as Search<T>
  const search = createSearch(items, fields, group)
  searches.set(items, { fields, group, search })
  return search
}

const noMatches = (): never[] => []

export function useChoiceSearch<T>(
  items: readonly T[] | undefined,
  fields: Fields<T>,
  active: boolean,
  group?: Group<T>
) {
  const search = useMemo(
    () => (active && items ? searchFor(items, fields, group) : undefined),
    [active, items, fields, group]
  )
  const resource = typeof search === 'function' ? undefined : search
  const index = useSyncExternalStore(
    resource?.subscribe ?? subscribeIdleResource,
    resource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const find: Find<T> = typeof search === 'function' ? search : (index.data ?? noMatches)
  const pending = !!resource && !index.settled
  const failed = index.status === 'error'
  return useMemo(() => ({ find, pending, failed }), [find, pending, failed])
}
