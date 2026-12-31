// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { useMemo, useSyncExternalStore } from 'react'

interface Branch<T> {
  matches: T[]
  children?: Map<string, Branch<T>>
}
type Children<T> = Map<string, Branch<T>>

// Substrings with more than this many distinct choices get another level
// of indexing. Rare suffixes use a bounded scan over normalized labels.
const bucketSize = 64

function getBranch<T>(children: Children<T>, char: string): Branch<T> {
  let branch = children.get(char)
  if (!branch) {
    branch = { matches: [] }
    children.set(char, branch)
  }
  return branch
}

// Expand a full bucket once, including every occurrence of the shared
// prefix. Append choices in directory order and only once across fields.
function split<T>(rows: T[], prefix: string, labels: ReadonlyMap<T, string[]>) {
  const children: Children<T> = new Map()
  for (const row of rows) {
    for (const label of labels.get(row)!) {
      let offset = label.indexOf(prefix)
      while (offset >= 0) {
        const char = label[offset + prefix.length]
        if (char) {
          const { matches } = getBranch(children, char)
          if (matches.at(-1) !== row) matches.push(row)
        }
        offset = label.indexOf(prefix, offset + 1)
      }
    }
  }
  return children
}

function addSuffix<T>(
  children: Children<T>,
  field: string,
  start: number,
  row: T,
  labels: ReadonlyMap<T, string[]>
) {
  for (let offset = start; offset < field.length; offset++) {
    const branch = getBranch(children, field[offset])
    if (branch.matches.at(-1) !== row) {
      if (branch.matches.length === bucketSize) {
        branch.children = split(branch.matches, field.slice(start, offset + 1), labels)
      }
      branch.matches.push(row)
    }
    if (!branch.children) return
    children = branch.children
  }
}

function lookup<T>(
  children: Children<T> | undefined,
  query: string,
  labels: ReadonlyMap<T, string[]>
): readonly T[] {
  for (let offset = 0; offset < query.length; offset++) {
    const branch: Branch<T> | undefined = children?.get(query[offset])
    if (!branch) return []
    if (offset === query.length - 1) return branch.matches
    if (!branch.children) {
      return branch.matches.filter(item => labels.get(item)!.some(field => field.includes(query)))
    }
    children = branch.children
  }
  return []
}

type Fields<T> = (item: T) => (string | undefined)[]
type Group<T> = (item: T) => string | undefined

// Cache only completed grouped indexes. An aborted search must not affect a
// later opener. Retaining a single projection per immutable snapshot bounds it.
const groupedSearch = new WeakMap<
  readonly unknown[],
  {
    fields: unknown
    group: unknown
    find: (query: string, key?: string) => readonly unknown[]
  }
>()

async function indexChoices<T>(
  items: readonly T[],
  fields: Fields<T>,
  group: Group<T> | undefined,
  signal: AbortSignal
) {
  const cached = group && groupedSearch.get(items)
  if (cached && cached.fields === fields && cached.group === group)
    return cached.find as (query: string, key?: string) => readonly T[]
  const roots = new Map<string, Children<T>>()
  const labels = new Map<T, string[]>()
  let started = performance.now()
  for (const item of items) {
    if (performance.now() - started >= 4) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      signal.throwIfAborted()
      started = performance.now()
    }
    const key = group?.(item) ?? ''
    let root = roots.get(key)
    if (!root) {
      root = new Map()
      roots.set(key, root)
    }
    const texts = fields(item).map(field => field?.toLocaleLowerCase() ?? '')
    labels.set(item, texts)
    for (const text of texts) {
      for (let i = 0; i < text.length; i++) addSuffix(root, text, i, item, labels)
    }
  }
  const find = (query: string, key = '') => lookup(roots.get(key), query, labels)
  if (group) groupedSearch.set(items, { fields, group, find })
  return find
}

export function useChoiceSearch<T>(
  items: readonly T[] | undefined,
  fields: Fields<T>,
  active: boolean,
  group?: Group<T>
) {
  const resource = useMemo(() => {
    if (!items || items.length <= bucketSize) return
    return createAsyncResource('choice-search', signal =>
      indexChoices(items, fields, group, signal)
    )
  }, [items, fields, group])
  const index = useSyncExternalStore(
    active && resource ? resource.subscribe : subscribeIdleResource,
    active && resource ? resource.getSnapshot : getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  return useMemo(
    () => ({
      find(query: string, key = '') {
        if (resource) return index.data?.(query, key) ?? []
        return (
          items?.filter(
            item =>
              (group?.(item) ?? '') === key &&
              fields(item).some(field => field?.toLocaleLowerCase().includes(query))
          ) ?? []
        )
      },
      pending: active && !!resource && !index.settled,
      failed: index.status === 'error',
    }),
    [resource, index, items, fields, group, active]
  )
}
