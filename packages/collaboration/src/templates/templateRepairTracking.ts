// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { legacyRecords, newerRevision } from './templateCacheIndex'
import {
  templateIdentity,
  type RecheckTemplateRepair,
  type TemplateRecord,
  type TemplateRepairWatch,
} from './types'

type Snapshot = { raw: string | null; present: boolean; generation: string }
type Repair = Snapshot & {
  identity: string
  id: number
  revision: string | null
  interrupted: boolean
}
type Confirmation = Pick<Repair, 'id' | 'revision'> & {
  checking: boolean
  recheck: WeakRef<RecheckTemplateRepair>
}

export const deletionCount = (generation: string | null) =>
  generation ? Number(generation.split(':')[0]) : 0

type VerificationQueue = { tail: Promise<unknown>; pending: Map<string, Promise<boolean>> }
const verifications = new Map<string, VerificationQueue>()

/** Keep the cache lock available during HTTP. A retry already has a durable
 * marker. Join another page's retry, then read its committed result even if
 * the request failed again. New deletion events always get a fresh check. */
async function verifyAcrossPages(
  scope: string,
  key: string,
  retry: boolean,
  check: () => Promise<void>
) {
  const locks = globalThis.navigator?.locks
  if (!locks) {
    await check()
    return true
  }
  const account = 'wegent:collaboration-templates:verify:' + encodeURIComponent(scope)
  const run = () => locks.request(account, { mode: 'exclusive' }, check)
  if (!retry) {
    await run()
    return true
  }
  const name = account + ':' + key
  const ran = await locks.request(name, { mode: 'exclusive', ifAvailable: true }, async lock => {
    if (lock === null) return false
    await run()
    return true
  })
  if (!ran) await locks.request(name, { mode: 'shared' }, () => undefined)
  return ran
}

/** An event backlog can span many windows. Only one confirmation request runs
 * per account, with one waiting operation per distinct revision. */
export async function verifyTemplateConfirmation(
  scope: string,
  identity: string,
  id: number,
  revision: string | null,
  check: () => Promise<void>,
  retry = false
) {
  const queue: VerificationQueue = verifications.get(scope) ?? {
    tail: Promise.resolve(),
    pending: new Map(),
  }
  const key = JSON.stringify([identity, id, revision])
  const active = queue.pending.get(key)
  if (active) {
    await active
    return false
  }
  verifications.set(scope, queue)
  const result = queue.tail
    .then(() => verifyAcrossPages(scope, key, retry, check))
    .finally(() => {
      queue.pending.delete(key)
      if (!queue.pending.size) verifications.delete(scope)
    })
  queue.pending.set(key, result)
  queue.tail = result.catch(() => undefined)
  return result
}

/** Readers share one event cursor per account. A late notification can reach
 * the submitting store without retaining its documents, HTTP client or session. */
export function templateRepairTracking() {
  const active = new Set<Repair>()
  const confirmed = new Map<string, Confirmation>()
  const present = new Set<string>()
  let lastWrite: string | null | undefined

  function forget(identity: string) {
    present.delete(identity)
    confirmed.delete(identity)
    if (!confirmed.size) lastWrite = undefined
  }

  function watch(
    record: TemplateRecord,
    snapshot: (identity: string) => Snapshot,
    recheck: RecheckTemplateRepair
  ): TemplateRepairWatch | undefined {
    if (record.id === null) return
    const identity = templateIdentity(record)
    const initial = snapshot(identity)
    const source = {
      ...initial,
      identity,
      id: record.id,
      revision: record.revision,
      interrupted: !!record.pendingSync && !initial.present,
    }
    active.add(source)
    return {
      get generation() {
        return source.generation
      },
      changed: raw => source.interrupted || raw !== source.raw,
      reset() {
        Object.assign(source, snapshot(identity), { interrupted: false })
      },
      close(saved) {
        active.delete(source)
        if (!saved || saved.pendingSync || saved.syncError) return
        // A GET can read a restored body before all earlier notifications
        // arrive. Preserve the event cursor until that rewrite is delivered.
        if (confirmed.get(identity)?.checking) return
        if (source.present) present.add(identity)
        else {
          // The last event may have contained this id before we watched it.
          present.delete(identity)
          lastWrite = undefined
        }
        confirmed.set(identity, {
          id: source.id,
          revision: saved.revision,
          checking: false,
          recheck: new WeakRef(recheck),
        })
      },
    }
  }

  // A sequence of known unrelated removals does not invalidate this GET.
  // If any marker is missing, the commit compares the durable count again.
  function observeDeletion(before: string | null, after: string | null) {
    if (!after || deletionCount(after) !== deletionCount(before) + 1) return
    for (const source of active)
      if (before === source.generation && !after.endsWith(':' + source.id))
        source.generation = after
  }

  function observeSources(
    records?: ReadonlyMap<string, TemplateRecord>,
    raw?: string | null,
    before?: string | null
  ) {
    for (const source of active) {
      const base = records?.get(source.identity)
      const present = base?.id === source.id && !base.pendingSync
      if (source.present !== present || (present && newerRevision(base.revision, source.revision)))
        source.interrupted = true
      source.present = present
      // A cache read can prove an absence, but cannot account for missing events.
      if (raw === undefined || source.raw === raw) continue
      // With no source, another full snapshot can itself be the old
      // client's DELETE even if it also omits the target.
      if (!present || (before !== undefined && source.raw !== before)) source.interrupted = true
      source.raw = raw
    }
  }

  function includeSources(records: ReadonlyMap<string, TemplateRecord>) {
    for (const [identity, base] of records)
      if (confirmed.get(identity)?.id === base.id) present.add(identity)
  }

  // Only the two sides of a v1 write can change source membership. Adjacent
  // events already have the previous membership, even for an empty snapshot.
  function observeWrite(raw: string | null, before: string | null | undefined) {
    const records =
      (active.size || confirmed.size) && raw && raw !== '[]' ? legacyRecords(raw) : undefined
    observeSources(records, raw, before)
    if (!confirmed.size) return { records }
    if (present.size < confirmed.size && before && before !== '[]' && before !== lastWrite)
      includeSources(legacyRecords(before))
    lastWrite = raw
    const missing = new Map<string, Confirmation>()
    for (const identity of present) {
      const receipt = confirmed.get(identity)!
      if (records?.get(identity)?.id === receipt.id) continue
      present.delete(identity)
      if (receipt.checking) continue
      receipt.checking = true
      missing.set(identity, receipt)
    }
    if (records && present.size < confirmed.size) includeSources(records)
    if (!missing.size) return { records }
    const recheck = async () => {
      for (const [identity, receipt] of missing) {
        if (confirmed.get(identity) !== receipt) continue
        try {
          const check = receipt.recheck.deref()
          if (check) await check(identity, receipt.id, receipt.revision)
          else forget(identity)
        } finally {
          receipt.checking = false
        }
      }
    }
    return { records, recheck }
  }

  return {
    watch,
    observeDeletion,
    observeSources,
    observeWrite,
    checking(identity: string) {
      const receipt = confirmed.get(identity)
      return receipt?.checking ? receipt : undefined
    },
    hasConfirmation: (identity?: string) =>
      identity === undefined ? confirmed.size > 0 : confirmed.has(identity),
    forget,
    clear() {
      confirmed.clear()
      present.clear()
      lastWrite = undefined
    },
  }
}
