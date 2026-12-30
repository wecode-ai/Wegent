// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  cacheIdentity,
  decodeLegacyReference,
  editCache,
  encodeLegacyReference,
  importedIdentities,
  isLegacyRepair,
  legacyRecords,
  observeReceipt,
  prepareReceipts,
  sameLegacySource,
  supersededRepair,
  templateCacheIndex,
  yieldToScheduler,
  type ColdReceipt,
  type PreparedReceipt,
  type TemplateCacheWrite,
  type TemplateStorage,
} from './templateCacheIndex'
import {
  deletedReceipt,
  invalidateReceiptDirectory,
  templateReceiptPages,
} from './templateReceiptPages'
import { deletionCount } from './templateRepairTracking'
import {
  templateIdentity,
  type TemplateCacheChange,
  type TemplatePersistence,
  type TemplateRecord,
} from './types'

export class TemplateCacheConflict extends Error {
  constructor() {
    super('pending_template_conflict')
  }
}

export class TemplateDownloadChanged extends TemplateCacheConflict {}

const transfers = new Map<string, { all: Promise<void>; deleting?: Promise<void> }>()

/** Uploads keep their own session. A deletion waits for this identity's acknowledgements. */
export async function withTemplateTransfer<T>(
  scope: string,
  identity: string,
  mode: 'shared' | 'exclusive',
  action: () => Promise<T>
): Promise<T> {
  const name = `wegent:collaboration-templates:transfer:${encodeURIComponent(scope)}:${identity}`
  const locks = globalThis.navigator?.locks
  if (locks) return await locks.request(name, { mode }, action)
  // Hosts without Web Locks still coordinate stores in the same JavaScript context.
  const previous = transfers.get(name)
  const wait = mode === 'shared' ? previous?.deleting : previous?.all
  const result = (wait ?? Promise.resolve()).then(action)
  const done = result.then(
    () => undefined,
    () => undefined
  )
  const all =
    mode === 'exclusive' || !previous
      ? done
      : Promise.all([previous.all, done]).then(() => undefined)
  transfers.set(name, { all, deleting: mode === 'exclusive' ? done : previous?.deleting })
  void all.then(() => {
    if (transfers.get(name)?.all === all) transfers.delete(name)
  })
  return result
}

const outOfSpace = (error: unknown) => (error as { name?: string })?.name === 'QuotaExceededError'

const legacyPrefix = 'wegent:collaboration-templates:v1:'
const cachePrefix = 'wegent:collaboration-templates:v2:'

async function withCacheLock<T>(key: string, action: () => T) {
  const locks = globalThis.navigator?.locks
  // Return a rejected promise even for synchronous storage errors. A synchronous
  // throw can leave the native lock held and block every subsequent cache read.
  return locks ? locks.request(key, async () => action()) : action()
}

// An old tab can download and delete a replacement between two reads. Its
// event still carries the intervening snapshot, even when storage no longer
// does. Pending repairs keep their snapshot until a successful PUT reply.
export async function observeLegacyWrite(
  key: string,
  storage: TemplateStorage,
  raw: string | null,
  before?: string | null
) {
  const scope = key.slice(legacyPrefix.length)
  if (scope.endsWith(':deletion')) {
    const prefix = cachePrefix + scope.slice(0, -'deletion'.length)
    const { repairs } = templateReceiptPages(storage, prefix)
    repairs.observeDeletion(before?.trim() ?? null, raw?.trim() ?? null)
    return
  }
  if (scope.includes(':')) return
  const prefix = cachePrefix + scope + ':'
  const receipts = templateReceiptPages(storage, prefix)
  // Record the event before queueing behind a possible receipt commit. The
  // next v1 writer can already have restored exactly the same source.
  const { records, recheck } = receipts.repairs.observeWrite(raw, before)
  if (raw === null || raw === '[]' || !receipts.count()) return recheck?.()
  await withCacheLock(key, () => {
    if (!receipts.watching()) return
    let imported: Set<string> | undefined
    const obsolete: string[] = []
    for (const [id, record] of records ?? legacyRecords(raw)) {
      const receipt = receipts.watch(id)
      if (!receipt || !observeReceipt(receipt, record)) continue
      imported ??= new Set(importedIdentities(storage.getItem(prefix + 'imported')))
      if (!imported.has(id) && storage.getItem(prefix + id) === null) obsolete.push(id)
    }
    if (obsolete.length) editCache(storage, write => receipts.release(obsolete, write))
  })
  await recheck?.()
}

// A v1 array has no per-row keys. Invalidate readers on local writes and on
// writes from older tabs, without keeping listeners or records per store.
const legacySnapshots = new Map<string, symbol>()
if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    const { key, storageArea, newValue } = event
    if (storageArea && (key === null || key.startsWith(cachePrefix)))
      invalidateReceiptDirectory(storageArea, key, event)
    if (key === null) legacySnapshots.clear()
    else if (key.startsWith(legacyPrefix)) {
      legacySnapshots.delete(key)
      if (storageArea)
        void observeLegacyWrite(key, storageArea, newValue, event.oldValue).catch(() => {
          // Invalid storage is reported through the normal account read.
        })
    }
  })
}

/** The store can validate a cold document while the reader has released the lock. */
export interface TemplateCacheReader extends TemplatePersistence {
  read(ownerId?: number, validate?: (record: TemplateRecord) => void): Promise<TemplateRecord[]>
}

/** Host scopes include the backend and account, never an authentication token. */
export function browserTemplatePersistence(
  scope: string,
  storage: TemplateStorage
): TemplateCacheReader {
  const key = legacyPrefix + encodeURIComponent(scope)
  const prefix = cachePrefix + encodeURIComponent(scope) + ':'
  const generationKey = `${key}:deletion`
  const index = templateCacheIndex(storage, prefix)
  const importedKey = prefix + 'imported'
  const legacyOrderKey = prefix + 'legacyOrder'
  const receipts = templateReceiptPages(storage, prefix)
  const importIdKey = prefix + 'import-id'
  const uploadKey = (identity: string) => prefix + identity + ':upload'
  let accountId: number | undefined
  const slots = new Map<string, number>()
  // Reserve a fixed-width deletion marker before a cloud write, including when a
  // later DELETE will have to free space from a completely full storage area.
  const deletionGeneration = () => storage.getItem(generationKey)?.trim() ?? '0:0'
  function reserveDeletion(
    write: (key: string, raw: string) => void = (name, raw) => storage.setItem(name, raw)
  ) {
    if (storage.getItem(generationKey) === null) write(generationKey, '0:0'.padEnd(40))
  }
  const encoded = new WeakMap<
    TemplateRecord,
    { raw: string; generation?: string; base?: TemplateRecord }
  >()
  // Keep one row per identity in this account. The weak metadata also serves
  // older selections, whose generation must still be checked after a refresh.
  type ReadRow = { record: TemplateRecord; order: number; slot?: number }
  let decoded = new Map<string, ReadRow>()
  let legacy: Map<string, TemplateRecord> | undefined
  let legacyRaw: string | null = null
  let legacySnapshot: symbol | undefined
  let legacyOrderRaw: string | null = null
  let legacyRanges: [number, number][] = []
  const legacyRanks = new Map<string, number>()
  let order = 0
  let importedRaw: string | null = null
  let importedIds: string[] = []

  const locked = <T>(action: () => T) => withCacheLock(key, action)
  function decode(name: string, raw: string, previous?: ReadRow) {
    if (previous?.slot !== undefined && encoded.get(previous.record)?.raw === raw) {
      slots.set(templateIdentity(previous.record), previous.slot)
      return previous
    }
    const row: { slot: number; order: number; record: TemplateRecord; generation?: string } =
      JSON.parse(raw)
    if (
      !Number.isSafeInteger(row?.slot) ||
      row.slot < 0 ||
      !Number.isSafeInteger(row?.order) ||
      prefix + cacheIdentity(row.record, accountId) !== name
    )
      throw new Error('invalid_template_cache')
    slots.set(templateIdentity(row.record), row.slot)
    encoded.set(row.record, { raw, generation: row.generation })
    order = Math.max(order, row.order)
    return row
  }
  function cachedReference(identity: string, raw: string, base?: TemplateRecord) {
    const previous = decoded.get(identity)
    const cached = previous && encoded.get(previous.record)
    if (previous && cached?.raw === raw && sameLegacySource(cached.base, base)) {
      cached.base = base
      return previous
    }
  }
  function decodeReference({ identity, raw, base }: ColdReceipt, ownerId?: number) {
    const row = decodeLegacyReference(
      raw,
      base,
      ownerId ?? Number(identity.split(':', 1)[0]),
      !base ? receipts.repairs.checking(identity) : undefined
    )
    if (row && cacheIdentity(row.record, ownerId) !== identity)
      throw new Error('invalid_template_cache')
    return row
  }
  function rememberReference(raw: string, row: ReadRow, base?: TemplateRecord) {
    encoded.set(row.record, { raw, base })
    order = Math.max(order, row.order)
    return row
  }
  function store(
    identity: string,
    record: TemplateRecord,
    previous: TemplateRecord | undefined,
    write?: TemplateCacheWrite
  ) {
    const slot = slots.get(identity)
    const base = slot === undefined ? legacy?.get(identity) : undefined
    if (slot === undefined && !base && !previous) throw new Error('invalid_template_cache')
    order = Math.max(Date.now(), order + 1)
    // A recreated draft can have identical JSON to a deleted one. Keep its identity
    // distinct even before the server assigns a revision. Legacy rows share no token.
    const generation = previous ? encoded.get(previous)?.generation : crypto.randomUUID()
    const position = (previous === record ? legacyPosition(identity) : undefined) ?? order
    const raw =
      slot === undefined
        ? encodeLegacyReference(position, record, base, previous)
        : JSON.stringify({ slot, order: position, record, generation })
    if (slot === undefined) {
      if (!write) throw new Error('invalid_template_cache')
      receipts.put(identity, raw, write)
    } else if (write) write(prefix + identity, raw)
    else storage.setItem(prefix + identity, raw)
    encoded.set(record, { raw, generation, base })
    decoded.set(identity, { record, order: position, slot })
  }

  // Reserve the current v1 prefix's place before appending a native row. Only
  // another late v1 append needs a new range. No template data is copied.
  function reserveLegacyOrder(write: TemplateCacheWrite, now = Date.now()) {
    const count = legacy?.size ?? 0
    const unreserved = count - (legacyRanges.at(-1)?.[0] ?? 0)
    if (unreserved <= 0) return
    order = Math.max(now, order + unreserved)
    const position = JSON.stringify([...legacyRanges, [count, order]])
    write(legacyOrderKey, position, legacyOrderRaw)
    legacySnapshots.delete(key)
    legacyRanges.push([count, order])
    legacyOrderRaw = position
  }

  function readLegacyOrder(raw: string | null) {
    const ranges = raw === null ? [] : JSON.parse(raw)
    if (!Array.isArray(ranges)) throw new Error('invalid_template_cache')
    let last = 0
    for (const range of ranges) {
      if (
        !Array.isArray(range) ||
        range.length !== 2 ||
        !range.every(Number.isSafeInteger) ||
        range[0] <= last
      )
        throw new Error('invalid_template_cache')
      last = range[0]
      order = Math.max(order, range[1])
    }
    legacyRanges = ranges
    legacyOrderRaw = raw
  }

  function indexLegacy(pending?: Map<string, TemplateRecord>, references?: Map<string, string>) {
    legacyRanks.clear()
    if (pending) for (const id of pending.keys()) legacyRanks.set(id, legacyRanks.size + 1)
    receipts.load(pending?.keys() ?? [], references)
  }

  // Each append reserves a range, not a new position for every old body.
  function legacyPosition(identity: string) {
    const rank = legacyRanks.get(identity)
    if (!rank) return
    let low = 0
    let high = legacyRanges.length
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if (legacyRanges[middle][0] < rank) low = middle + 1
      else high = middle
    }
    const range = legacyRanges[low]
    if (range) return range[1] - range[0] + rank
  }

  function canReuseLegacy() {
    return legacySnapshot !== undefined && legacySnapshot === legacySnapshots.get(key)
  }

  function readLegacy(reuse = false, references?: Map<string, string>) {
    if (reuse && canReuseLegacy()) return legacy
    const raw = storage.getItem(key)
    const imported = raw === null ? null : storage.getItem(importedKey)
    const position = raw === null ? null : storage.getItem(legacyOrderKey)
    if (canReuseLegacy() && (raw !== legacyRaw || imported !== importedRaw))
      legacySnapshots.delete(key)
    legacySnapshot = undefined
    if (raw === legacyRaw && imported === importedRaw) {
      if (position !== legacyOrderRaw) readLegacyOrder(position)
      if (references) receipts.load(legacy?.keys() ?? [], references)
      return rememberLegacy()
    }
    const pending = raw === null ? undefined : legacyRecords(raw, accountId)
    // Old clients can still write a stale full library. Remember only identities
    // imported from v1. Native edits and deletions never extend this history.
    const ids = importedIdentities(imported)
    if (pending) for (const id of ids) pending.delete(id)
    receipts.repairs.observeSources(pending)
    indexLegacy(pending, references)
    readLegacyOrder(position)
    legacyRaw = raw
    importedRaw = imported
    importedIds = ids
    legacy = pending
    return rememberLegacy()
  }

  function rememberLegacy() {
    if (legacy?.size) {
      legacySnapshot = legacySnapshots.get(key) ?? Symbol()
      legacySnapshots.set(key, legacySnapshot)
    } else legacySnapshots.delete(key)
    return legacy
  }

  function remainingLegacy(ids: string[]) {
    if (!legacy || !legacyRaw || legacy.size === ids.length) return null
    // The v1 writer used JSON.stringify. Slice off an imported prefix without
    // serializing the entire remaining library on every quota-limited pass.
    let offset = 1
    for (const id of ids) {
      const row = JSON.stringify(legacy.get(id)) + ','
      if (!legacyRaw.startsWith(row, offset)) {
        // A deletion in the middle or a noncanonical old snapshot.
        const released = new Set(ids)
        const remaining = []
        for (const [name, record] of legacy) if (!released.has(name)) remaining.push(record)
        return JSON.stringify(remaining)
      }
      offset += row.length
    }
    return '[' + legacyRaw.slice(offset)
  }

  function remainingLegacyOrder(ids: string[]) {
    // Preserve each migrated row's position until its PUT completes. Removing
    // a middle row splits a range into the entries before and after that row.
    const positions = ids.map(id => legacyPosition(id) ?? Infinity).sort((a, b) => a - b)
    const ranges: [number, number][] = []
    let released = 0
    const keepThrough = (limit: number, end: number) => {
      const count = limit - released
      if (count > (ranges.at(-1)?.[0] ?? 0)) ranges.push([count, end])
    }
    for (const [limit, end] of legacyRanges) {
      while (positions[released] <= end) {
        const before = positions[released] - 1
        keepThrough(limit - (end - before), before)
        released++
      }
      keepThrough(limit, end)
    }
    return ranges
  }

  function releaseLegacy(
    ids: string[],
    write: TemplateCacheWrite,
    snapshots?: Map<string, string>,
    firstOrder?: number
  ) {
    const raw = remainingLegacy(ids)
    const combined = [...importedIds, ...ids]
    const imported = JSON.stringify(combined)
    write(key, raw, legacyRaw)
    if (firstOrder !== undefined) reserveLegacyOrder(write, firstOrder - 1)
    write(importedKey, imported, importedRaw)
    if (snapshots || receipts.count()) receipts.release(ids, write, snapshots)
    if (legacyRanges.length) {
      const ranges = remainingLegacyOrder(ids)
      const position = raw && ranges.length ? JSON.stringify(ranges) : null
      write(legacyOrderKey, position, legacyOrderRaw)
      legacyOrderRaw = position
      legacyRanges = raw ? ranges : []
    }
    legacySnapshots.delete(key)
    legacyRaw = raw
    importedRaw = imported
    importedIds = combined
    for (const id of ids) legacy?.delete(id)
    if (raw === null) legacy = undefined
    indexLegacy(legacy)
  }

  function append(ids: string[], write: TemplateCacheWrite) {
    const first = index.append(ids, write)
    ids.forEach((id, offset) => slots.set(id, first + offset))
  }

  // A normal delete changes only its receipt page. Reclaim all deleted
  // bodies in one pass when a later write actually needs the space.
  function deletedLegacy(except?: string, references = new Map<string, string>()) {
    const fresh = readLegacy(false, references)
    const ids: string[] = []
    for (const [id, value] of references)
      if (value === deletedReceipt && id !== except && fresh?.has(id)) ids.push(id)
    return ids
  }

  // Bound both the number of small receipts and their total UTF-16 size.
  // An oversized template gets a batch of its own.
  function compactAcknowledgements(references: Map<string, string>) {
    const snapshots = new Map<string, string>()
    let remaining = 128 * 1024
    for (const [id, raw] of references) {
      const base = legacy?.get(id)
      if (!base?.pendingSync || raw === deletedReceipt || slots.has(id)) continue
      const row = decodeLegacyReference(raw, base)
      if (
        row &&
        row.record.id !== null &&
        row.record.pendingSync === false &&
        !row.record.syncError &&
        row.record.source === base.source &&
        row.record.document === base.document
      ) {
        const bytes = JSON.stringify(row.record.document).length * 2
        if (snapshots.size && bytes > remaining) break
        snapshots.set(id, encodeLegacyReference(row.order, row.record))
        remaining -= bytes
        if (remaining <= 0 || snapshots.size === receipts.pageSize) break
      }
    }
    return snapshots
  }

  type FirstReceipt = { position: number; raw: string }

  async function withReclaimedSpace<T>(
    action: (first?: FirstReceipt) => T,
    error: unknown,
    change?: TemplateCacheChange
  ) {
    const references = new Map<string, string>()
    const before = await locked(() => {
      const ids = deletedLegacy(undefined, references)
      return { ids, legacyRaw, importedRaw, legacyOrderRaw, order }
    })
    // Prepare independent bodies outside the account lock. If the first
    // receipt cannot fit, its own confirmed v1 body can pay for the write.
    const snapshots = before.ids.length ? undefined : compactAcknowledgements(references)
    const ids = snapshots ? [...snapshots.keys()] : before.ids
    let first: FirstReceipt | undefined
    if (!ids.length) {
      if (
        !change?.previous?.pendingSync ||
        change.next?.pendingSync !== false ||
        change.next.id === null ||
        change.next.syncError ||
        change.next.source !== 'personal' ||
        !legacy?.get(change.identity)?.pendingSync ||
        slots.has(change.identity)
      )
        throw error
      const position = Math.max(Date.now(), order + legacy.size) + 1
      first = { position, raw: encodeLegacyReference(position, change.next) }
      ids.push(change.identity)
    }
    return locked(() => {
      readLegacy()
      if (
        legacyRaw !== before.legacyRaw ||
        importedRaw !== before.importedRaw ||
        legacyOrderRaw !== before.legacyOrderRaw ||
        (first && order !== before.order) ||
        ids.some(
          id => receipts.get(id) !== references.get(id) || storage.getItem(prefix + id) !== null
        )
      )
        return action()
      if (first) return action(first)
      editCache(storage, write => releaseLegacy(ids, write, snapshots))
      rememberLegacy()
      return action()
    })
  }

  async function lockedWrite<T>(action: (first?: FirstReceipt) => T, change?: TemplateCacheChange) {
    try {
      return await locked(() => action())
    } catch (error) {
      if (!outOfSpace(error) || !legacy?.size) throw error
      return withReclaimedSpace(action, error, change)
    }
  }

  function importRows(ids: string[]) {
    const pending = legacy
    if (!pending) throw new TemplateCacheConflict()
    try {
      editCache(storage, write => {
        if (ids.length < pending.size) reserveLegacyOrder(write)
        append(ids, write)
        for (const id of ids) {
          const previous = pending.get(id)!
          store(id, previous, previous, write)
        }
        reserveDeletion(write)
        releaseLegacy(ids, write)
      })
      rememberLegacy()
      return true
    } catch (error) {
      for (const id of ids) slots.delete(id)
      readLegacyOrder(storage.getItem(legacyOrderKey))
      if (!outOfSpace(error)) throw error
      // The v1 bodies are already durable. Only reserve metadata here. Each
      // transfer writes its own retry identity and its own receipt in turn.
      reserveDeletion()
      rememberLegacy()
      return false
    }
  }

  async function prepare(targets?: ReadonlySet<string>) {
    const tail = await lockedWrite(() => {
      const pending = readLegacy(true)
      // A repair or a partial sync should never rewrite unrelated v1 records.
      // A reserved range means v1 is interleaved with newer writes. Keep its
      // rows in place even if the last obsolete receipt was just retired.
      if (
        !pending?.size ||
        (targets && targets.size < pending.size) ||
        legacyRanges.length ||
        receipts.count()
      ) {
        reserveDeletion()
        return
      }
      const ids = [...pending.keys()]
      if (ids.some(id => (targets && !targets.has(id)) || storage.getItem(prefix + id) !== null)) {
        reserveDeletion()
        return
      }
      // Older clients may write before their storage event reaches this tab.
      if (readLegacy() !== pending) {
        reserveDeletion()
        return
      }
      const remaining = ids.splice(Math.ceil(ids.length / 2))
      if (importRows(ids) && remaining.length) return remaining
    })
    if (!tail) return
    await yieldToScheduler()
    await lockedWrite(() => {
      const fresh = readLegacy()
      if (
        !receipts.count() &&
        fresh?.size === tail.length &&
        tail.every(id => fresh.has(id) && storage.getItem(prefix + id) === null)
      )
        importRows(tail)
    })
  }

  function current(identity: string, previous?: TemplateRecord, reuseLegacy = false) {
    const name = prefix + identity
    const raw = storage.getItem(name)
    const cached = previous && encoded.get(previous)
    if (raw !== null) {
      if (cached?.raw === raw) return previous
      return decode(name, raw).record
    }
    slots.delete(identity)
    const base = readLegacy(reuseLegacy)?.get(identity)
    const receipt = receipts.get(identity)
    if (receipt === deletedReceipt) return undefined
    if (!receipt) return base
    // A pending repair carries its own document even when v1 removes the
    // source. Reuse the submitted draft without inflating it under the lock.
    if (previous && cached?.raw === receipt) {
      const owner = base?.ownerId ?? accountId
      if (
        (owner === undefined || owner === previous.ownerId) &&
        (cached.base === base || isLegacyRepair(previous))
      )
        return previous
    }
    const known = cachedReference(identity, receipt, base)
    if (known) return known.record
    const row = decodeReference({ identity, raw: receipt, base }, accountId)
    return row ? rememberReference(receipt, row, base).record : base
  }
  function isCurrent(
    identity: string,
    previous?: TemplateRecord,
    options?: { reuseLegacy?: boolean; definitive?: boolean }
  ) {
    // A v1 tab can write before its storage event reaches a selection or
    // edit. Recheck storage unless a batch can reuse its existing snapshot.
    const latest = current(identity, previous, options?.reuseLegacy)
    if (previous === latest) return true
    if (
      !latest ||
      !previous ||
      encoded.get(previous)?.generation !== encoded.get(latest)?.generation ||
      latest.id !== previous.id ||
      latest.source !== previous.source ||
      latest.revision !== previous.revision ||
      latest.pendingSync !== previous.pendingSync
    )
      return false
    // A success or a 409 for this exact draft supersedes a transient failure.
    const transient =
      options?.definitive &&
      latest.pendingSync &&
      latest.syncError &&
      latest.syncError !== 'HTTP 409'
    return (
      (transient || previous.syncError === latest.syncError) &&
      JSON.stringify(previous.document) === JSON.stringify(latest.document)
    )
  }

  function checkDownload(generation: string | null, id: number | null, repair = false) {
    // An uncached template can be downloaded and removed while another GET is in flight.
    // One marker per account also covers a direct cloud deletion with no local row.
    const latest = deletionGeneration()
    if (generation === latest) return
    if (latest?.endsWith(`:${id}`)) {
      if (repair) throw new TemplateDownloadChanged()
      throw new TemplateCacheConflict()
    }
    // Only the latest removal is kept. Recheck this id if the GET spans several removals.
    if (deletionCount(latest) !== deletionCount(generation) + 1) throw new TemplateDownloadChanged()
  }
  function prepareDelete(
    selected: TemplateRecord,
    previous?: TemplateRecord,
    cloudSelection = false
  ) {
    const identity = templateIdentity(selected)
    const unchanged = (before: TemplateRecord, after: TemplateRecord) => {
      if (before === after) return true
      const assigned =
        before.pendingSync && before.id === null && after.id !== null && !after.pendingSync
      return (
        encoded.get(before)?.generation === encoded.get(after)?.generation &&
        (assigned ||
          (before.id === after.id &&
            before.revision === after.revision &&
            before.pendingSync === after.pendingSync)) &&
        JSON.stringify(before.document) === JSON.stringify(after.document)
      )
    }
    // A local confirmation refers to the row at opening, even if a shared store
    // has since refreshed. A cloud-only selection can have an older cached copy.
    if (previous && selected !== previous) {
      const cloudOnly =
        selected.id !== null && selected.pendingSync === undefined && !encoded.has(selected)
      const matching = cloudOnly
        ? cloudSelection
          ? !previous.pendingSync || previous.syncError === 'HTTP 409'
          : !previous.pendingSync && selected.id === previous.id
        : unchanged(selected, previous)
      if (!matching) throw new TemplateCacheConflict()
    }
    const latest = current(identity, previous)
    if (latest !== previous) {
      if (latest?.source !== 'personal') throw new TemplateCacheConflict()
      const matching = previous
        ? unchanged(previous, latest)
        : !latest.pendingSync &&
          selected.id !== null &&
          selected.id === latest.id &&
          selected.revision === latest.revision
      if (!matching) throw new TemplateCacheConflict()
    }
    const target = cloudSelection ? selected : (latest ?? selected)
    // The request can have committed even if its response or the local id
    // write was lost. Keep the only copy of its retry identity until resolved.
    if (target.id === null && storage.getItem(uploadKey(identity)) !== null)
      throw new Error('template_upload_unconfirmed')
    // A v1 removal releases space for the marker in the same local transaction.
    if (target.id !== null && (cloudSelection || !legacy?.has(identity))) reserveDeletion()
    return latest
  }

  function markDeleted(id: number, write?: TemplateCacheWrite) {
    const before = deletionGeneration()
    const generation = String(deletionCount(before) + 1) + ':' + id
    const observe = () => receipts.repairs.observeDeletion(before, generation)
    if (write) {
      write(generationKey, generation.padEnd(40))
      write.afterCommit(observe)
    } else {
      storage.setItem(generationKey, generation.padEnd(40))
      observe()
    }
  }

  function remove(identity: string, deletedId?: number | null) {
    const slot = slots.get(identity)
    // An older tab can have saved the same identity after a native insertion.
    // Deleting the native row must not expose that shadowed copy.
    const hasLegacy = readLegacy(true)?.has(identity) || receipts.get(identity) !== undefined
    let moved: string | undefined
    const erase = (release?: string[]) =>
      editCache(storage, write => {
        if (hasLegacy) {
          if (release) releaseLegacy(release, write)
          else receipts.put(identity, deletedReceipt, write)
        }
        if (deletedId != null) markDeleted(deletedId, write)
        if (storage.getItem(uploadKey(identity)) !== null) write(uploadKey(identity), null)
        if (slot === undefined) return
        moved = index.remove(identity, slot, write)
        if (moved !== identity) {
          const name = prefix + moved
          const row = decode(name, storage.getItem(name)!)
          write(name, JSON.stringify({ ...row, slot }))
        }
        write(prefix + identity, null)
      })
    try {
      erase()
    } catch (error) {
      if (!hasLegacy || !outOfSpace(error)) throw error
      // At exact quota even a tombstone may not fit. Reclaim the old body
      // before marking the cloud deletion, in the same reversible edit.
      const ids = deletedLegacy(identity)
      if (!legacy?.has(identity)) throw new TemplateCacheConflict()
      erase([...ids, identity])
    }
    if (moved && slot !== undefined) slots.set(moved, slot)
    slots.delete(identity)
    decoded.delete(identity)
  }

  function insert(identity: string, next: TemplateRecord) {
    editCache(storage, write => {
      reserveLegacyOrder(write)
      append([identity], write)
      store(identity, next, undefined, write)
      reserveDeletion(write)
    })
    rememberLegacy()
  }
  function commit(change: TemplateCacheChange, first?: FirstReceipt) {
    const { identity, previous, next, deletedId, downloadGeneration } = change
    const acknowledged = previous?.pendingSync && next?.pendingSync === false
    const repair = previous && isLegacyRepair(previous)
    const removedRepair = repair && deletedId != null && previous.id === deletedId
    const definitive =
      removedRepair || next?.pendingSync === false || next?.syncError === 'HTTP 409'
    const reuseLegacy = previous
      ? (!!previous.pendingSync && !!next?.syncError) || (acknowledged && !repair)
      : !!next && legacyRanges.length > 0
    if (!isCurrent(identity, previous, { definitive, reuseLegacy })) {
      // A matching download may have landed while DELETE was in transit. Remove only
      // that confirmed cloud record, never a new id or a pending local edit.
      if (deletedId == null) throw new TemplateCacheConflict()
      const latest = current(identity)
      // A second in-flight 404 must not advance an already retired receipt.
      if (!latest && change.repair && receipts.get(identity) === deletedReceipt) return
      if (latest && (latest.id !== deletedId || latest.source !== 'personal' || latest.pendingSync))
        throw new TemplateCacheConflict()
    }
    if (downloadGeneration !== undefined && next) checkDownload(downloadGeneration, next.id)
    const native = slots.has(identity)
    const base = !native && repair ? legacy?.get(identity) : undefined
    if (removedRepair && base && (base.id !== deletedId || base.pendingSync)) {
      // The old id disappeared, but v1 has already reused the name.
      editCache(storage, write => {
        receipts.release([identity], write)
        markDeleted(deletedId, write)
      })
      throw new TemplateCacheConflict()
    }
    if (!next) return remove(identity, deletedId)
    if (!previous) return insert(identity, next)
    if (!native && acknowledged && repair) {
      const observed = base && change.repair ? undefined : receipts.observed(identity)
      if (supersededRepair(previous, next, base, observed)) {
        // The PUT succeeded, but its result no longer owns this name.
        editCache(storage, write => receipts.release([identity], write))
        throw new TemplateCacheConflict()
      }
    }
    if (change.repair && !next.pendingSync && !next.syncError) {
      if (change.repair.changed(legacyRaw)) throw new TemplateDownloadChanged()
      checkDownload(change.repair.generation, next.id, true)
      if (next === previous && (native || legacy?.has(identity))) return
    }
    editCache(storage, write => {
      // A settled upload replaces its retry marker. Restore the marker on any
      // failed write so another window can safely retry the same creation.
      if (previous.id === null && (next.id !== null || next.syncError === 'HTTP 409'))
        write(uploadKey(identity), null)
      if (first) {
        releaseLegacy([identity], write, new Map([[identity, first.raw]]), first.position)
        encoded.set(next, { raw: first.raw })
        decoded.set(identity, { record: next, order: first.position })
        order = first.position
      } else if (native) store(identity, next, previous)
      else {
        reserveLegacyOrder(write)
        store(identity, next, previous, write)
      }
    })
    if (!native) rememberLegacy()
  }
  function resolveReceipts(
    references: Map<string, string>,
    prepared: Map<string, PreparedReceipt>
  ) {
    const next = new Map<string, ReadRow>()
    const cold: ColdReceipt[] = []
    const obsolete: string[] = []
    for (const [id, raw] of references) {
      if (raw === deletedReceipt) continue
      const base = legacy?.get(id)
      const known = cachedReference(id, raw, base)
      if (known) {
        next.set(id, known)
        continue
      }
      const result = prepared.get(id)
      if (result?.raw !== raw || !sameLegacySource(result.base, base)) {
        cold.push({ identity: id, raw, base })
        continue
      }
      if ('error' in result) throw result.error
      if (result.row) next.set(id, result.row)
      else if (result.row === undefined) obsolete.push(id)
    }
    if (cold.length) {
      for (const id of prepared.keys())
        if (!references.has(id) || references.get(id) === deletedReceipt) prepared.delete(id)
    }
    return { next, cold, obsolete }
  }

  // Each pass reads a fresh directory under the lock. A concurrent native
  // insertion, deletion or v1 rewrite can supersede a prepared result.
  function scan(prepared: Map<string, PreparedReceipt>) {
    const references = new Map<string, string>()
    const pending = readLegacy(false, references)
    const native = references.size ? [...index.identities()] : index.identities()
    if (references.size) for (const id of native) references.delete(id)
    const { cold, next, obsolete } = resolveReceipts(references, prepared)
    if (cold.length) return { cold }
    slots.clear()
    const rows: ReadRow[] = []
    for (const id of native) {
      const name = prefix + id
      const row = decode(name, storage.getItem(name)!, decoded.get(id))
      if (row.slot !== rows.length) throw new Error('invalid_template_cache')
      next.set(id, row)
      rows.push(row)
    }
    if (pending) {
      for (const [id, record] of pending) {
        if (slots.has(id) || references.get(id) === deletedReceipt) continue
        rows.push(next.get(id) ?? { order: legacyPosition(id) ?? Infinity, record })
      }
    }
    for (const [id, raw] of references) {
      const row = next.get(id)
      if (!row) continue
      const base = pending?.get(id)
      if (!encoded.has(row.record)) rememberReference(raw, row, base)
      // An independent repair survives removal of its original v1 body.
      if (!base) rows.push(row)
    }
    // A later v1 deletion must not make a superseded snapshot valid again.
    if (obsolete.length) editCache(storage, write => receipts.release(obsolete, write))
    decoded = next
    return { records: rows.sort((a, b) => a.order - b.order).map(row => row.record) }
  }

  return {
    async read(ownerId, validate) {
      const prepared = new Map<string, PreparedReceipt>()
      let batchOwner = accountId
      while (true) {
        const result = await locked(() => {
          if (ownerId !== undefined && accountId !== ownerId) {
            if (accountId !== undefined) throw new Error('invalid_template_scope')
            decoded.clear()
            accountId = ownerId
          }
          // A scoped read may bind this reader while an unscoped one is
          // decoding detached receipts, whose owner is inferred at decode.
          if (batchOwner !== accountId) {
            prepared.clear()
            batchOwner = accountId
          }
          return scan(prepared)
        })
        if (result.records) return result.records
        await prepareReceipts(result.cold, prepared, receipt => {
          const row = decodeReference(receipt, batchOwner)
          if (row) validate?.(row.record)
          return row
        })
      }
    },
    write: snapshot =>
      locked(() => {
        const previous = readLegacy()
        const raw = JSON.stringify(snapshot)
        storage.setItem(key, raw)
        decoded.clear()
        legacySnapshots.delete(key)
        legacyRaw = raw
        legacy = new Map(snapshot.map(record => [templateIdentity(record), record]))
        if (previous) for (const id of previous.keys()) storage.removeItem(uploadKey(id))
        if (receipts.count()) receipts.clear(name => storage.removeItem(name))
        for (const id of index.identities()) {
          storage.removeItem(prefix + id)
          storage.removeItem(uploadKey(id))
        }
        index.clear()
        indexLegacy(legacy)
        storage.removeItem(importedKey)
        storage.removeItem(legacyOrderKey)
        readLegacyOrder(null)
        storage.removeItem(generationKey)
        slots.clear()
        importedRaw = null
        importedIds = []
      }),
    prepare,
    watchRepair(record, recheck) {
      if (record.pendingSync !== false && !isLegacyRepair(record)) return
      return receipts.repairs.watch(
        record,
        identity => ({
          raw: legacyRaw,
          present: legacy?.get(identity)?.id === record.id,
          generation: deletionGeneration(),
        }),
        recheck
      )
    },
    async creationId(record) {
      return lockedWrite(() => {
        const identity = templateIdentity(record)
        if (!isCurrent(identity, record, { reuseLegacy: true })) throw new TemplateCacheConflict()
        // A v1 draft has no generation. Keep its id stable across windows and migration.
        let id = encoded.get(record)?.generation ?? storage.getItem(importIdKey)
        if (!id) {
          id = crypto.randomUUID()
          storage.setItem(importIdKey, id)
        }
        storage.setItem(uploadKey(identity), id)
        return id
      })
    },
    prepareDelete: (selected, previous, cloudSelection) =>
      lockedWrite(() => prepareDelete(selected, previous, cloudSelection)),
    markDeleted: id => lockedWrite(() => markDeleted(id)),
    commit: change => lockedWrite(first => commit(change, first), change),
    isCurrent,
    current,
    deletionGeneration,
  }
}
