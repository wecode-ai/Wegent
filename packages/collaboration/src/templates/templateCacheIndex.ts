// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { deflateSync, inflateSync, strFromU8, strToU8 } from 'fflate'
import { templateIdentity, type TemplateRecord } from './types'

export type TemplateStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export interface TemplateCacheWrite {
  (key: string, value: string | null, previous?: string | null): void
  afterCommit(effect: () => void): void
}

/** Call inside the account lock. Undo only successful writes if storage rejects a change. */
export function editCache(storage: TemplateStorage, edit: (write: TemplateCacheWrite) => void) {
  const undo: Array<[string, string | null]> = []
  const committed: Array<() => void> = []
  const put = (key: string, value: string | null) => {
    if (value === null) storage.removeItem(key)
    else storage.setItem(key, value)
  }
  const write: TemplateCacheWrite = (key, value, previous) => {
    // The migration already owns the locked v1 snapshot. Keep that value
    // for rollback instead of fetching the entire array a second time.
    const before = previous === undefined ? storage.getItem(key) : previous
    put(key, value)
    undo.push([key, before])
  }
  write.afterCommit = effect => committed.push(effect)
  try {
    edit(write)
  } catch (error) {
    for (const [key, value] of undo.reverse()) put(key, value)
    throw error
  }
  for (const effect of committed) effect()
}

/** Older clients classified downloads by owner alone. Only reclassify a
 * completed download in this account, never a draft or a foreign owner. */
export function normalizeDownload(record: TemplateRecord, ownerId?: number) {
  if (
    record.source === 'personal' &&
    ownerId === record.ownerId &&
    record.document.metadata.namespace !== 'default' &&
    record.id !== null &&
    record.pendingSync === false
  )
    record.source = 'downloaded'
}

export function cacheIdentity(record: TemplateRecord, ownerId?: number) {
  if (
    !record?.document?.metadata ||
    typeof record.ownerId !== 'number' ||
    !['personal', 'downloaded'].includes(record.source)
  )
    throw new Error('invalid_template_cache')
  normalizeDownload(record, ownerId)
  return templateIdentity(record)
}

export function legacyRecords(raw: string, ownerId?: number) {
  const records: unknown = JSON.parse(raw)
  if (!Array.isArray(records)) throw new Error('invalid_template_cache')
  const index = new Map<string, TemplateRecord>()
  for (const record of records) {
    const identity = cacheIdentity(record, ownerId)
    if (index.has(identity)) throw new Error('invalid_template_cache')
    index.set(identity, record)
  }
  return index
}

export function importedIdentities(raw: string | null): string[] {
  const ids = raw === null ? [] : JSON.parse(raw)
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string'))
    throw new Error('invalid_template_cache')
  return ids
}

// A compact row references the v1 document by identity, never by its position
// in the array. Keep the upload result and sort position in a single write.
type LegacyReference = [
  order: number,
  id: number | null,
  revision: string | null,
  pendingSync: boolean | null,
  syncError: string | null,
  source: TemplateRecord['source'],
  version: string | null,
  replacement?: string | TemplateRecord['document'],
]

// Old clients replace the whole array, including when they download a new
// version under the same name. A receipt belongs to one specific v1 body.
const versions = new WeakMap<TemplateRecord, string>()
// An independently saved repair can outlive its v1 source. A later retry
// still belongs to the original source, even after several refreshes.
const repairOrigins = new WeakMap<TemplateRecord, string | null>()
function legacyVersion(base: TemplateRecord, original?: string) {
  const cached = versions.get(base)
  if (cached) return cached
  const text = original ?? JSON.stringify(base.document)
  let checksum = 2166136261
  for (let i = 0; i < text.length; i++)
    checksum = Math.imul(checksum ^ text.charCodeAt(i), 16777619)
  const version = `${base.id}:${base.revision}:${text.length}:${(checksum >>> 0).toString(36)}`
  versions.set(base, version)
  return version
}

export function sameLegacySource(left?: TemplateRecord, right?: TemplateRecord) {
  return (
    left === right ||
    (!!left &&
      !!right &&
      left.source === right.source &&
      left.pendingSync === right.pendingSync &&
      left.syncError === right.syncError &&
      legacyVersion(left) === legacyVersion(right))
  )
}

export const isLegacyRepair = (record: TemplateRecord) => repairOrigins.has(record)

// A confirmed PUT can still require a GET after a delayed deletion event.
// Keep the acknowledged revision. Only a pending draft can be uploaded.
export function needsTemplateRecheck(
  record?: TemplateRecord
): record is TemplateRecord & { id: number; pendingSync: false; syncError: string } {
  return (
    record?.source === 'personal' &&
    record.id !== null &&
    record.pendingSync === false &&
    !!record.syncError
  )
}

// Storage counts UTF-16 units. Pack 15 bits per unit in a range that needs
// no JSON escapes and contains neither surrogates nor receipt delimiters.
const packedStart = 0x3000
function pack(text: string) {
  const bytes = deflateSync(strToU8(text), { level: 3 })
  // Include the final partial unit, its bit count and the two JSON quotes.
  if (Math.floor((bytes.length * 8) / 15) + 4 >= text.length) return null
  let packed = ''
  let buffer = 0
  let bits = 0
  for (const byte of bytes) {
    buffer |= byte << bits
    bits += 8
    if (bits >= 15) {
      packed += String.fromCharCode(packedStart + (buffer & 0x7fff))
      buffer >>>= 15
      bits -= 15
    }
  }
  return packed + String.fromCharCode(packedStart + buffer, packedStart + bits)
}

function unpack(packed: string) {
  const last = packed.length - 2
  const tail = packed.charCodeAt(last + 1) - packedStart
  const length = (last * 15 + tail) / 8
  if (tail < 0 || tail >= 15 || !Number.isInteger(length) || length <= 0)
    throw new Error('invalid_template_cache')
  const bytes = new Uint8Array(length)
  let offset = 0
  let buffer = 0
  let bits = 0
  for (let i = 0; i <= last; i++) {
    const width = i === last ? tail : 15
    const unit = packed.charCodeAt(i) - packedStart
    if (unit < 0 || unit >= 1 << width) throw new Error('invalid_template_cache')
    buffer |= unit << bits
    bits += width
    while (bits >= 8) {
      bytes[offset++] = buffer & 0xff
      buffer >>>= 8
      bits -= 8
    }
  }
  return strFromU8(inflateSync(bytes))
}

// Unchanged uploads need only the receipt. A changed v1 document must
// survive another window replacing the library, even at tight quota.
const packedDocuments = new WeakMap<TemplateRecord['document'], string | null>()
function snapshot(record: TemplateRecord, text?: string, previous?: TemplateRecord) {
  const cached = packedDocuments.get(record.document)
  if (cached !== undefined) return cached ?? record.document
  text ??= JSON.stringify(record.document)
  // The server returns a new object even when it accepted the submitted body verbatim.
  const submitted = previous && packedDocuments.get(previous.document)
  const packed =
    submitted !== undefined && previous && text === JSON.stringify(previous.document)
      ? submitted
      : pack(text)
  packedDocuments.set(record.document, packed)
  return packed ?? record.document
}

export function encodeLegacyReference(
  order: number,
  record: TemplateRecord,
  base?: TemplateRecord,
  previous?: TemplateRecord
) {
  // A retry still owns its original body, even when an older tab happens
  // to download identical JSON while the request is in flight.
  const origin = record.pendingSync && previous ? repairOrigins.get(previous) : undefined
  const original =
    origin === undefined && base && record.document !== base.document
      ? JSON.stringify(base.document)
      : undefined
  const row: LegacyReference = [
    order,
    record.id,
    record.revision,
    record.pendingSync ?? null,
    record.syncError ?? null,
    record.source,
    origin !== undefined ? origin : base ? legacyVersion(base, original) : null,
  ]
  if (origin !== undefined) row.push(snapshot(record, undefined, previous))
  else if (!base || original !== undefined) {
    const text = JSON.stringify(record.document)
    if (text !== original) row.push(snapshot(record, text, previous))
  }
  if (record.pendingSync && row[7] !== undefined) repairOrigins.set(record, row[6])
  return JSON.stringify(row)
}

// The server serializes a u64 as a decimal string. An opaque revision
// or an unsafe numeric conversion cannot establish which download is newer.
export function newerRevision(next: string | null, previous: string | null) {
  const decimal = /^(0|[1-9]\d{0,19})$/
  if (!next || !previous || !decimal.test(next) || !decimal.test(previous)) return false
  const value = BigInt(next)
  return BigInt.asUintN(64, value) === value && value > BigInt(previous)
}

type Download = Pick<TemplateRecord, 'id' | 'source' | 'revision' | 'pendingSync'>

function supersedesDownload(
  base: Download | undefined,
  id: TemplateRecord['id'],
  source: TemplateRecord['source'],
  revision: TemplateRecord['revision']
) {
  return (
    base?.pendingSync === false &&
    id !== null &&
    base.id === id &&
    base.source === source &&
    newerRevision(revision, base.revision)
  )
}

export function supersededRepair(
  previous: TemplateRecord,
  next: TemplateRecord,
  base?: TemplateRecord,
  observed?: Download
) {
  const origin = repairOrigins.get(previous)
  if (origin === undefined) return false
  const superseded = (other: Download) =>
    !supersedesDownload(other, next.id, next.source, next.revision)
  return !!(
    (observed && superseded(observed)) ||
    (base && origin !== legacyVersion(base) && superseded(base))
  )
}

function legacyReference(raw: string) {
  const row: LegacyReference = JSON.parse(raw)
  const [order, id, revision, pendingSync, syncError, , version, replacement] = row
  if (
    !Number.isSafeInteger(order) ||
    (id !== null && !Number.isSafeInteger(id)) ||
    (revision !== null && typeof revision !== 'string') ||
    (pendingSync !== null && typeof pendingSync !== 'boolean') ||
    (syncError !== null && typeof syncError !== 'string') ||
    (version !== null && typeof version !== 'string') ||
    (replacement !== undefined && typeof replacement !== 'string' && !replacement?.metadata)
  )
    throw new Error('invalid_template_cache')
  return row
}

// Only independent repairs and detached confirmations can survive a v1
// removal. Keep the version observed during a PUT without retaining its body.
export type WatchedReceipt = Download & { origin: string | null; observed?: Download }

export function watchedReceipt(raw: string, previous?: WatchedReceipt): WatchedReceipt | undefined {
  const [, id, revision, pendingSync, , source, origin, replacement] = legacyReference(raw)
  if (replacement === undefined || pendingSync === null || (!pendingSync && origin !== null)) return
  // Concurrent attempts share the same repair even when a transient failure
  // has already changed its error message and sort position.
  if (
    previous?.id === id &&
    previous.source === source &&
    previous.revision === revision &&
    previous.pendingSync === pendingSync &&
    previous.origin === origin
  )
    return previous
  return { id, revision, pendingSync, source, origin }
}

export function observeReceipt(receipt: WatchedReceipt, base: TemplateRecord) {
  const { id, source, revision, pendingSync } = receipt
  if (!pendingSync) return !supersedesDownload(base, id, source, revision)
  if (base.pendingSync !== false || base.id === null) return false
  const seen = receipt.observed
  // A stale rewrite must not undo evidence of a replacement or newer download.
  if (!seen || (seen.id === id && !supersedesDownload(base, seen.id, seen.source, seen.revision)))
    receipt.observed = {
      id: base.id,
      source: base.source,
      revision: base.revision,
      pendingSync: false,
    }
  return false
}

export function decodeLegacyReference(
  raw: string,
  base?: TemplateRecord,
  ownerId?: number,
  checking?: Pick<TemplateRecord, 'id' | 'revision'>
) {
  const [order, id, revision, pendingSync, syncError, source, version, replacement] =
    legacyReference(raw)
  if (version !== (base ? legacyVersion(base) : null)) {
    // An old window saves its entire library when editing an unrelated item.
    // Only a self-contained record can survive replacement of the original.
    const olderDownload = pendingSync === false && supersedesDownload(base, id, source, revision)
    // Another page can read the gap before the writer receives its DELETE
    // event. Null hides the independent confirmation without retiring it.
    const awaitingCheck = !base && source === 'personal' && id !== null && pendingSync === false
    if (
      awaitingCheck &&
      replacement &&
      !syncError &&
      (checking?.id !== id || checking.revision !== revision)
    )
      return null
    if (!replacement || !(pendingSync || olderDownload || awaitingCheck)) return
  }
  let document = typeof replacement === 'object' ? replacement : base?.document
  if (typeof replacement === 'string') {
    const text = unpack(replacement)
    if (!text) throw new Error('invalid_template_cache')
    document = JSON.parse(text) as TemplateRecord['document']
  }
  const owner = base?.ownerId ?? ownerId
  if (!document || owner === undefined) throw new Error('invalid_template_cache')
  if (replacement !== undefined)
    packedDocuments.set(document, typeof replacement === 'string' ? replacement : null)
  const record: TemplateRecord = { ownerId: owner, document, id, revision, source }
  if (pendingSync && replacement) repairOrigins.set(record, version)
  if (pendingSync !== null) record.pendingSync = pendingSync
  if (syncError !== null) record.syncError = syncError
  return { order, record }
}

export type ColdReceipt = { identity: string; raw: string; base?: TemplateRecord }
export type PreparedReceipt = ColdReceipt &
  ({ row: ReturnType<typeof decodeLegacyReference> } | { error: unknown })

export function yieldToScheduler() {
  const { scheduler } = globalThis as typeof globalThis & {
    scheduler?: { yield?: () => Promise<void> }
  }
  return scheduler?.yield?.()
}

/** Decode outside the account lock. An error only applies if this exact
 * receipt and source still exist when the reader reacquires the lock. */
export async function prepareReceipts(
  cold: ColdReceipt[],
  prepared: Map<string, PreparedReceipt>,
  decode: (receipt: ColdReceipt) => ReturnType<typeof decodeLegacyReference>
) {
  let start = performance.now()
  for (const receipt of cold) {
    if (performance.now() - start >= 6) {
      // Use a task boundary even when the browser has no Scheduling API.
      await (yieldToScheduler() ?? new Promise<void>(resolve => setTimeout(resolve, 0)))
      start = performance.now()
    }
    try {
      prepared.set(receipt.identity, { ...receipt, row: decode(receipt) })
    } catch (error) {
      prepared.set(receipt.identity, { ...receipt, error })
    }
  }
}

const pageSize = 64

/** Compact, account-local identity pages. Additions and removals touch at most two pages. */
export function templateCacheIndex(storage: TemplateStorage, prefix: string) {
  const countKey = prefix + 'size'
  const size = () => {
    const raw = storage.getItem(countKey)
    if (raw === null) return 0
    const count = Number(raw)
    if (!Number.isSafeInteger(count) || count < 0 || String(count) !== raw)
      throw new Error('invalid_template_cache')
    return count
  }
  const pageKey = (slot: number) => prefix + 'index:' + Math.floor(slot / pageSize)
  const readPage = (slot: number, count: number): string[] => {
    if (!Number.isSafeInteger(slot) || slot < 0 || slot >= count)
      throw new Error('invalid_template_cache')
    const ids = JSON.parse(storage.getItem(pageKey(slot)) ?? 'null')
    const expected = Math.min(pageSize, count - (slot - (slot % pageSize)))
    if (!Array.isArray(ids) || ids.length !== expected || ids.some(id => typeof id !== 'string'))
      throw new Error('invalid_template_cache')
    return ids
  }
  return {
    *identities() {
      const count = size()
      for (let slot = 0; slot < count; slot += pageSize) {
        yield* readPage(slot, count)
      }
    },
    append(ids: string[], write: TemplateCacheWrite) {
      let count = size()
      const first = count
      if (!Number.isSafeInteger(count + ids.length)) throw new Error('invalid_template_cache')
      const tail = count > 0 ? readPage(count - 1, count) : []
      for (let offset = 0; offset < ids.length; ) {
        const used = count % pageSize
        const page = used ? tail : []
        if (!used && storage.getItem(pageKey(count)) !== null)
          throw new Error('invalid_template_cache')
        const chunk = ids.slice(offset, offset + pageSize - used)
        write(pageKey(count), JSON.stringify(page.concat(chunk)))
        count += chunk.length
        offset += chunk.length
      }
      write(countKey, String(count))
      return first
    },
    remove(identity: string, slot: number, write: TemplateCacheWrite) {
      const last = size() - 1
      const page = readPage(slot, last + 1)
      if (page[slot % pageSize] !== identity) throw new Error('invalid_template_cache')
      const tail = pageKey(slot) === pageKey(last) ? page : readPage(last, last + 1)
      const moved = tail.pop()!
      // Free the last entry before growing another page, so deletion works at quota.
      if (tail !== page) write(pageKey(last), tail.length ? JSON.stringify(tail) : null)
      if (slot !== last) page[slot % pageSize] = moved
      write(pageKey(slot), page.length ? JSON.stringify(page) : null)
      write(countKey, String(last))
      return moved
    },
    clear() {
      const count = size()
      for (let slot = 0; slot < count; slot += pageSize) storage.removeItem(pageKey(slot))
      storage.removeItem(countKey)
    },
  }
}
