// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  watchedReceipt,
  type TemplateCacheWrite,
  type TemplateStorage,
  type WatchedReceipt,
} from './templateCacheIndex'
import { templateRepairTracking } from './templateRepairTracking'

const pageSize = 16
export const deletedReceipt = 'deleted'

// All live readers of one account share the observed revisions. Reserved
// slots are private to each writer and must never trigger event processing.
type Watch = { slot: number; receipt: WatchedReceipt }
type Directory = {
  current: boolean
  watches: Map<string, Watch>
  repairs: ReturnType<typeof templateRepairTracking>
}
const directories = new WeakMap<TemplateStorage, Map<string, WeakRef<Directory>>>()

function receiptDirectory(storage: TemplateStorage, prefix: string) {
  let known = directories.get(storage)
  if (!known) {
    known = new Map()
    directories.set(storage, known)
  }
  const live = known.get(prefix)?.deref()
  if (live) return live
  const directory: Directory = {
    current: false,
    watches: new Map(),
    repairs: templateRepairTracking(),
  }
  known.set(prefix, new WeakRef(directory))
  return directory
}

export function invalidateReceiptDirectory(
  storage: TemplateStorage,
  key: string | null,
  event?: Pick<StorageEvent, 'oldValue' | 'newValue'>
) {
  const known = directories.get(storage)
  if (key === null) {
    for (const ref of known?.values() ?? []) {
      const directory = ref.deref()
      if (directory) directory.current = false
    }
  } else {
    const start = key.indexOf(':references')
    const directory = start < 0 ? undefined : known?.get(key.slice(0, start + 1))?.deref()
    if (!directory) return
    directory.current = false
    if (
      !event?.oldValue ||
      !directory.repairs.hasConfirmation() ||
      !key.startsWith(':references:', start)
    )
      return
    // Notifications can trail a newer write to the same slot. Only retire
    // changed identities whose replacement is still durable on this page.
    const next = event.newValue?.split('\n')
    let current: string[] | undefined
    event.oldValue.split('\n').forEach((line, offset) => {
      if (!line || line === next?.[offset]) return
      const end = line.indexOf('\t')
      if (end <= 0) return
      const identity = line.slice(0, end)
      if (!directory.repairs.hasConfirmation(identity)) return
      current ??= storage.getItem(key)?.split('\n') ?? []
      if (current[offset] === next?.[offset]) directory.repairs.forget(identity)
    })
  }
}

/** One account prefix per page. A receipt is a single JSON line and template
 * identities contain neither tabs nor newlines. Keep the JSON intact so edits
 * never need a second round of escaping or parsing just to update a sibling. */
export function templateReceiptPages(storage: TemplateStorage, prefix: string) {
  const countKey = prefix + 'references'
  const pageKey = (page: number) => countKey + ':' + page
  const slots = new Map<string, number>()

  const directory = receiptDirectory(storage, prefix)

  function track(watches: Map<string, Watch>, id: string, slot: number, value?: string) {
    if (!value || value === deletedReceipt) {
      directory.repairs.forget(id)
      watches.delete(id)
      return
    }
    const receipt = watchedReceipt(value, directory.watches.get(id)?.receipt)
    if (receipt) watches.set(id, { slot, receipt })
    else watches.delete(id)
    return receipt
  }

  function count() {
    const raw = storage.getItem(countKey)
    if (raw === null) return 0
    const pages = Number(raw)
    if (
      !Number.isSafeInteger(pages) ||
      !Number.isSafeInteger(pages * pageSize) ||
      pages <= 0 ||
      String(pages) !== raw
    )
      throw new Error('invalid_template_cache')
    return pages
  }

  function lines(raw: string | null) {
    const rows = raw ? raw.split('\n') : []
    if (rows.length > pageSize) throw new Error('invalid_template_cache')
    return rows
  }

  // A v1 writer may reorder or remove arbitrary entries. Reserve existing
  // receipt positions by identity, then assign empty slots in snapshot order.
  function load(identities: Iterable<string>, values?: Map<string, string>) {
    const pages = count()
    const taken = new Set<number>()
    const watches = directory.current ? undefined : new Map<string, Watch>()
    slots.clear()
    for (let page = 0; page < pages; page++) {
      const rows = lines(storage.getItem(pageKey(page)))
      rows.forEach((line, offset) => {
        if (!line) return
        const end = line.indexOf('\t')
        const id = line.slice(0, end)
        const value = line.slice(end + 1)
        if (end <= 0 || slots.has(id) || (!value.startsWith('[') && value !== deletedReceipt))
          throw new Error('invalid_template_cache')
        const slot = page * pageSize + offset
        slots.set(id, slot)
        taken.add(slot)
        values?.set(id, value)
        if (watches) track(watches, id, slot, value)
      })
    }
    let next = 0
    for (const id of identities) {
      if (slots.has(id)) continue
      while (taken.has(next)) next++
      slots.set(id, next++)
    }
    if (watches) {
      directory.watches = watches
      directory.current = true
    }
  }

  type ReceiptPage = { raw: string | null; rows: string[] }
  function entry(id: string, edits?: Map<number, ReceiptPage>) {
    const slot = slots.get(id)
    if (slot === undefined || /[\t\n]/.test(id)) throw new Error('invalid_template_cache')
    const page = Math.floor(slot / pageSize)
    const key = pageKey(page)
    let current = edits?.get(page)
    if (!current) {
      const raw = storage.getItem(key)
      current = { raw, rows: lines(raw) }
      edits?.set(page, current)
    }
    const { raw, rows } = current
    const offset = slot % pageSize
    const line = rows[offset]
    if (line && (!line.startsWith(id + '\t') || line.length === id.length + 1))
      throw new Error('invalid_template_cache')
    return { page, key, raw, rows, offset, value: line ? line.slice(id.length + 1) : undefined }
  }

  function writePage(
    page: number,
    raw: string | null,
    next: string | null,
    write: TemplateCacheWrite
  ) {
    if (raw === null && next !== null && page >= count()) write(countKey, String(page + 1))
    write(pageKey(page), next, raw)
  }

  // A v2 change may already be durable before its notification arrives.
  // Recheck just the candidate pages under the account lock before retiring.
  const observedPages = new Map<number, ReceiptPage>()
  function watch(id: string) {
    const watch = directory.watches.get(id)
    if (!watch) return
    slots.set(id, watch.slot)
    const { value } = entry(id, observedPages)
    return track(directory.watches, id, watch.slot, value)
  }

  // Replace or retire the receipts whose v1 bodies were reclaimed. Preserve
  // every other slot, including tombstones and independently saved edits.
  function release(ids: string[], write: TemplateCacheWrite, snapshots?: Map<string, string>) {
    const edits = new Map<number, ReceiptPage>()
    for (const id of ids) {
      const { rows, offset, value } = entry(id, edits)
      const saved = snapshots?.get(id)
      // At quota the first acknowledgement may itself create the page.
      if (saved || value) rows[offset] = saved ? id + '\t' + saved : ''
    }
    let removed = false
    for (const [page, { raw, rows }] of edits) {
      while (rows.length && !rows.at(-1)) rows.pop()
      const next = rows.length ? rows.join('\n') : null
      if (next === raw) continue
      writePage(page, raw, next, write)
      if (!next) removed = true
    }
    // Any snapshots written here have been imported and no longer belong to v1.
    write.afterCommit(() => {
      for (const id of ids) {
        directory.watches.delete(id)
        directory.repairs.forget(id)
      }
    })
    if (!removed) return
    const pages = count()
    let remaining = pages
    while (remaining && storage.getItem(pageKey(remaining - 1)) === null) remaining--
    if (remaining !== pages) write(countKey, remaining ? String(remaining) : null)
  }

  return {
    pageSize,
    load,
    repairs: directory.repairs,
    watching() {
      if (!directory.current) load([])
      return directory.watches.size > 0
    },
    watch,
    observed: (id: string) => directory.watches.get(id)?.receipt.observed,
    count,
    release,
    get: (id: string) => (slots.has(id) ? entry(id).value : undefined),
    put(id: string, value: string, write: TemplateCacheWrite) {
      const { page, raw, rows, offset } = entry(id)
      rows[offset] = id + '\t' + value
      writePage(page, raw, rows.join('\n'), write)
      write.afterCommit(() => {
        directory.repairs.forget(id)
        track(directory.watches, id, slots.get(id)!, value)
      })
    },
    clear(write: (key: string, value: null) => void) {
      for (let page = count() - 1; page >= 0; page--) write(pageKey(page), null)
      write(countKey, null)
      directory.watches.clear()
      directory.repairs.clear()
    },
  }
}
