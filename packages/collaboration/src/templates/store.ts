// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { builtinCollaborationTemplates } from './builtins'
import { templateNeedsRepair, validateStoredTemplate, validateTemplate } from './document'
import { needsTemplateRecheck, normalizeDownload } from './templateCacheIndex'
import { verifyTemplateConfirmation } from './templateRepairTracking'
import {
  TemplateCacheConflict,
  TemplateDownloadChanged,
  type TemplateCacheReader,
  withTemplateTransfer,
} from './templatePersistence'
import {
  templateIdentity,
  type CollaborationTemplate,
  type CollaborationTemplateLibrary,
  type CollaborationTemplateRemote,
  type TemplateCacheChange,
  type TemplateRecord,
} from './types'

export { browserTemplatePersistence } from './templatePersistence'

export function hasTemplateConflict(record: TemplateRecord): boolean {
  return record.source === 'personal' && !!record.pendingSync && record.syncError === 'HTTP 409'
}

function notFound(error: unknown) {
  return error !== null && typeof error === 'object' && 'status' in error && error.status === 404
}

function sameRevision(record: TemplateRecord, selected: TemplateRecord) {
  return (
    record.id === selected.id &&
    record.revision === selected.revision &&
    record.document.spec.version === selected.document.spec.version &&
    templateIdentity(record) === templateIdentity(selected)
  )
}

/** Recheck only the selected id if another removal made a response ambiguous.
 * No queue or account lock is held while reading the server. */
async function commitVerified<T>(
  value: T,
  apply: (value: T) => Promise<void>,
  verify: () => Promise<T>
): Promise<T> {
  while (true) {
    try {
      await apply(value)
      return value
    } catch (error) {
      if (!(error instanceof TemplateDownloadChanged)) throw error
    }
    value = await verify()
  }
}

function syncFailure(error: unknown): string {
  if (error && typeof error === 'object' && 'status' in error) {
    if (error.status === 409) return 'HTTP 409'
    if (error.status === 401) return 'HTTP 401'
  } else if (error instanceof Error) {
    if (error.message === 'HTTP 409') return 'HTTP 409'
    if (error.message === 'HTTP 401' || error.message === 'Authentication failed') return 'HTTP 401'
  }
  return 'sync_failed'
}

export interface TemplateStoreState {
  records: TemplateRecord[]
  loading: boolean
  refreshFailed: boolean
  syncing: boolean
  canSynchronize: boolean
  error: 'failed' | 'syncStorageFailed' | 'syncUnauthorized' | 'syncFailed' | null
}

/** One scoped store is shared by discovery, creation and settings in a host. */
export class CollaborationTemplateStore {
  private readonly builtins = builtinCollaborationTemplates()
  private state: Omit<TemplateStoreState, 'records'> = {
    loading: true,
    refreshFailed: false,
    syncing: false,
    canSynchronize: false,
    error: null,
  }
  private listeners = new Set<() => void>()
  private readonly legacyDocuments = new WeakSet<CollaborationTemplate>()
  private readonly validatedDocuments = new WeakSet<CollaborationTemplate>()
  private readonly opened = new WeakMap<TemplateRecord, string | null>()
  private records = new Map(this.builtins.map(record => [templateIdentity(record), record]))
  private catalog: TemplateRecord[] | undefined = this.builtins
  private snapshot?: TemplateStoreState
  private readonly pending = new Set<string>()
  private readonly confirmations = new Map<string, TemplateRecord>()
  private readonly recordListeners = new Map<string, Set<() => void>>()
  private writes: Promise<void> = Promise.resolve()
  private loaded: Promise<void> | null = null
  private synchronization: { target?: string; done: Promise<void> } | null = null
  private readonly saving = new Set<string>()

  readonly library: CollaborationTemplateLibrary

  constructor(library: CollaborationTemplateLibrary) {
    this.library = library
  }

  getSnapshot = (): TemplateStoreState => {
    // Card subscriptions and writes don't need an array. Never mutate one already handed out.
    if (!this.snapshot) {
      this.catalog ??= [...this.records.values()]
      this.snapshot = { ...this.state, records: this.catalog }
    }
    return this.snapshot
  }
  getSyncState = () => this.state
  getRecord = (identity: string) => this.records.get(identity)

  /** A pending card observes committed changes before the final catalog snapshot. */
  subscribeRecord(identity: string, listener: () => void) {
    const listeners = this.recordListeners.get(identity) ?? new Set<() => void>()
    this.recordListeners.set(identity, listeners)
    listeners.add(listener)
    return () => {
      if (listeners.delete(listener) && !listeners.size) this.recordListeners.delete(identity)
    }
  }

  needsRepair = (record: TemplateRecord): boolean => this.legacyDocuments.has(record.document)
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private update(patch: Partial<typeof this.state>): void {
    this.state = { ...this.state, ...patch, canSynchronize: this.pending.size > 0 }
    if (!this.state.error && !this.state.syncing && this.confirmations.size) {
      const identity = this.confirmations.keys().next().value!
      this.state.error = this.confirmationError(identity)
    }
    this.snapshot = undefined
    this.listeners.forEach(listener => listener())
  }

  private checkScope(record: TemplateRecord) {
    if (!this.validatedDocuments.has(record.document)) {
      validateStoredTemplate(record.document)
      if (templateNeedsRepair(record.document)) this.legacyDocuments.add(record.document)
      this.validatedDocuments.add(record.document)
    }
    normalizeDownload(record, this.library.ownerId)
    if (
      record.source === 'personal' &&
      (record.ownerId !== this.library.ownerId || record.document.metadata.namespace !== 'default')
    )
      throw new Error('invalid_template_scope')
  }

  private async readCache(): Promise<void> {
    const persistence: TemplateCacheReader = this.library.persistence
    const records = await persistence.read(this.library.ownerId, record => this.checkScope(record))
    const combined = new Map(this.builtins.map(record => [templateIdentity(record), record]))
    for (const record of records) {
      this.checkScope(record)
      combined.set(templateIdentity(record), record)
    }
    const previous = this.records
    this.records = combined
    for (const identity of this.pending) if (!combined.has(identity)) this.track(identity)
    for (const [identity, record] of combined) this.track(identity, record)
    this.catalog = undefined
    this.update({ loading: false, refreshFailed: false, error: null })
    for (const [identity, listeners] of this.recordListeners)
      if (previous.get(identity) !== combined.get(identity))
        listeners.forEach(listener => listener())
  }

  load(): Promise<void> {
    this.loaded ??= this.readCache().catch(error => {
      this.update({ loading: false, error: 'failed' })
      this.loaded = null
      throw error
    })
    return this.loaded
  }

  private enqueue(action: () => Promise<void>): Promise<void> {
    const operation = this.writes.then(action)
    this.writes = operation.catch(() => undefined)
    return operation
  }

  async refresh() {
    if (!this.loaded) await this.load()
    else {
      await this.loaded
      await this.enqueue(() =>
        this.readCache().catch(error => {
          this.update({ refreshFailed: true })
          throw error
        })
      )
    }
    if (!this.synchronization && this.library.remote)
      for (const identity of this.confirmations.keys())
        if ((await this.retryConfirmation(identity)) === 'syncUnauthorized') break
  }

  private track(identity: string, record?: TemplateRecord) {
    if (record && (needsTemplateRecheck(record) || this.confirmations.get(identity) === record)) {
      this.confirmations.set(identity, record)
      this.pending.add(identity)
      return
    }
    this.confirmations.delete(identity)
    if (
      record?.source === 'personal' &&
      record.pendingSync &&
      !this.needsRepair(record) &&
      !hasTemplateConflict(record)
    )
      this.pending.add(identity)
    else this.pending.delete(identity)
  }

  private publishRecords(syncing = this.state.syncing, error: TemplateStoreState['error'] = null) {
    this.catalog = undefined
    this.update({ syncing, error })
  }

  private replace(identity: string, record?: TemplateRecord) {
    const progress = this.state.syncing && this.pending.has(identity)
    this.records.delete(identity)
    if (record) this.records.set(identity, record)
    this.track(identity, record)
    // Each response updates its own card. Publish the full catalog once the batch settles.
    if (!progress) this.publishRecords()
    this.recordListeners.get(identity)?.forEach(listener => listener())
  }

  private reconcile(identity: string) {
    const { persistence } = this.library
    if (!persistence.current) return
    const latest = persistence.current(identity)
    if (latest) this.checkScope(latest)
    this.replace(identity, latest)
  }

  private sameCacheEntry(current: TemplateRecord | undefined, opened: TemplateRecord | undefined) {
    if (current === opened) return true
    const { persistence } = this.library
    if (!current || !opened || !persistence.isCurrent) return false
    // Refresh decodes new objects. Both snapshots must still describe the same
    // persisted generation, even when a recreated draft has identical content.
    const identity = templateIdentity(current)
    return persistence.isCurrent(identity, opened) && persistence.isCurrent(identity, current)
  }

  assertCurrent(record: TemplateRecord) {
    if (record.source === 'builtin') return
    const identity = templateIdentity(record)
    if (needsTemplateRecheck(record) || this.confirmations.get(identity) === record)
      throw new TemplateCacheConflict()
    const current = this.records.get(identity)
    const valid =
      record.pendingSync && current !== record
        ? this.sameCacheEntry(current, record)
        : this.library.persistence.isCurrent?.(identity, record) !== false
    if (!valid) {
      this.reconcile(identity)
      throw new TemplateCacheConflict()
    }
  }

  private async persist(change: TemplateCacheChange) {
    const { persistence } = this.library
    const { identity, next } = change
    if (persistence.commit) await persistence.commit(change)
    else {
      const records = [...this.records.values()].filter(
        item => item.source !== 'builtin' && templateIdentity(item) !== identity
      )
      if (next) records.push(next)
      await persistence.write(records)
    }
    if (!change.repair || next !== change.previous) this.replace(identity, next)
  }

  private async commit(
    record: TemplateRecord,
    check?: (current: TemplateRecord | undefined) => void,
    downloadGeneration?: string | null
  ): Promise<void> {
    const identity = templateIdentity(record)
    const apply = (generation?: string | null) =>
      this.enqueue(async () => {
        const previous = this.records.get(identity)
        check?.(previous)
        await this.persist({ identity, previous, next: record, downloadGeneration: generation })
      })
    await commitVerified(downloadGeneration, apply, async () => {
      if (record.id === null) throw new TemplateDownloadChanged()
      let checked: TemplateRecord
      try {
        checked = await this.preview(record.id)
      } catch (error) {
        if (record.pendingSync && notFound(error)) throw new TemplateCacheConflict()
        throw error
      }
      if (
        checked.id !== record.id ||
        checked.revision !== record.revision ||
        templateIdentity(checked) !== identity
      )
        throw new TemplateCacheConflict()
      return this.opened.get(checked)
    })
  }

  async preview(id: number): Promise<TemplateRecord> {
    const { persistence, remote } = this.library
    if (!remote) throw new Error('connection_required')
    const generation = persistence.deletionGeneration?.()
    const record = await remote.get(id)
    if (generation !== undefined) this.opened.set(record, generation)
    return record
  }

  async save(
    document: CollaborationTemplate,
    ownerId: number,
    repair?: TemplateRecord,
    cachedAtOpen?: TemplateRecord
  ): Promise<TemplateRecord> {
    await this.load()
    const normalized = validateTemplate(document)
    if (ownerId !== this.library.ownerId) throw new Error('invalid_template_scope')
    if (normalized.metadata.namespace !== 'default') throw new Error('personal_namespace')
    const record: TemplateRecord = {
      id: repair?.id ?? null,
      ownerId,
      document: normalized,
      source: 'personal',
      revision: repair?.revision ?? null,
      pendingSync: true,
    }
    if (repair) {
      if (
        repair.source !== 'personal' ||
        templateIdentity(repair) !== templateIdentity(record) ||
        !templateNeedsRepair(repair.document)
      )
        throw new Error('invalid_template_scope')
      if (repair.id !== null && repair.document.spec.version === normalized.spec.version)
        throw new Error('template_version_required')
    }
    const identity = templateIdentity(record)
    await this.commit(
      record,
      current => {
        if (!repair) {
          if (current) throw new Error('duplicate_template')
          return
        }
        // The selected cloud revision may be newer than the local snapshot. Compare
        // local changes only against that snapshot and send the selected revision to the server.
        if (
          !this.sameCacheEntry(current, cachedAtOpen) ||
          (current && (current.source !== 'personal' || current.id !== repair.id)) ||
          (cachedAtOpen?.document !== repair.document &&
            (cachedAtOpen?.pendingSync || repair.id === null || repair.revision === null))
        )
          throw new Error('pending_template_conflict')
      },
      repair && this.opened.get(repair)
    )
    if (this.library.remote) {
      this.saving.add(identity)
      try {
        await this.synchronize()
      } catch (error) {
        // The local save already committed. Starting another save would give
        // this draft a new name even if the server accepted the first upload.
        if (this.state.error !== 'syncStorageFailed') throw error
      } finally {
        this.saving.delete(identity)
      }
    }
    const saved = this.records.get(identity)
    if (!saved) throw new TemplateCacheConflict()
    return saved
  }

  async download(
    id: number,
    preview?: { record: TemplateRecord; cached?: TemplateRecord }
  ): Promise<TemplateRecord> {
    await this.load()
    if (id == null) throw new TemplateCacheConflict()
    const { remote } = this.library
    if (!remote) throw new Error('connection_required')
    const generation = this.library.persistence.deletionGeneration?.()
    const read = async () => {
      const record = await remote.get(id)
      const selected = preview?.record
      if (record.id !== id || (selected && !sameRevision(record, selected)))
        throw new TemplateCacheConflict()
      return record
    }
    let record = await read()
    if (record.ownerId !== 0 && record.ownerId !== this.library.ownerId) {
      validateTemplate(record.document)
      const available = await remote.list()
      if (!available.some(template => template.id === id)) await remote.install(id)
      // Recheck access after resolving an existing reference or installing a new one.
      record = await read()
    }
    return this.cacheDownload(record, generation, preview)
  }

  private async cacheDownload(
    record: TemplateRecord,
    generation?: string | null,
    preview?: { cached?: TemplateRecord }
  ) {
    validateTemplate(record.document)
    const downloaded: TemplateRecord = {
      ...record,
      source:
        record.ownerId === this.library.ownerId && record.document.metadata.namespace === 'default'
          ? 'personal'
          : 'downloaded',
      pendingSync: false,
    }
    try {
      await this.commit(
        downloaded,
        current => {
          if (current?.pendingSync || (preview && !this.sameCacheEntry(current, preview.cached)))
            throw new TemplateCacheConflict()
        },
        generation
      )
      return downloaded
    } catch (error) {
      if (!(error instanceof TemplateCacheConflict) || error instanceof TemplateDownloadChanged)
        throw error
      const identity = templateIdentity(record)
      const latest = this.library.persistence.current?.(identity)
      if (
        !latest ||
        latest.pendingSync ||
        latest.id !== record.id ||
        latest.revision !== record.revision ||
        latest.source !== downloaded.source ||
        JSON.stringify(latest.document) !== JSON.stringify(downloaded.document)
      )
        throw error
      // Another window already committed this exact download. Reuse its persisted identity.
      this.replace(identity, latest)
      return latest
    }
  }

  async discardConflict(record: TemplateRecord): Promise<void> {
    await this.load()
    const identity = templateIdentity(record)
    await withTemplateTransfer(this.library.scope, identity, 'exclusive', () =>
      this.enqueue(async () => {
        if (
          !hasTemplateConflict(record) ||
          !this.sameCacheEntry(this.records.get(identity), record)
        )
          throw new TemplateCacheConflict()
        await this.persist({ identity, previous: record })
      })
    )
  }

  /** A confirmed GET 404 and an acknowledged DELETE must fence the same in-flight downloads. */
  async confirmCloudRemoval(identity: string, id: number, previous?: TemplateRecord) {
    await this.load()
    if (
      !identity.startsWith(`${this.library.ownerId}:default:`) ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      (previous && (previous.source !== 'personal' || templateIdentity(previous) !== identity))
    )
      throw new Error('invalid_template_scope')
    await this.enqueue(async () => {
      const current = this.records.get(identity)
      if (
        previous?.pendingSync ||
        current?.pendingSync ||
        (current && current.id !== id && !this.sameCacheEntry(current, previous))
      ) {
        await this.library.persistence.markDeleted?.(id)
        return
      }
      await this.persist({ identity, previous, deletedId: id })
    })
  }

  async delete(record: TemplateRecord, cachedAtOpen?: TemplateRecord): Promise<void> {
    await this.load()
    if (
      record.source !== 'personal' ||
      record.ownerId !== this.library.ownerId ||
      record.document.metadata.namespace !== 'default'
    )
      throw new Error('invalid_template_scope')
    const { persistence, remote, scope } = this.library
    const identity = templateIdentity(record)
    const selected = this.records.get(identity)
    // Only an explicit selection of a cloud card may supersede a different
    // cached id. Never infer that choice from a changed cache after opening.
    const cloudSelection = record.id !== null && cachedAtOpen !== undefined
    if (cloudSelection && !this.sameCacheEntry(selected, cachedAtOpen))
      throw new TemplateCacheConflict()
    // Let this store's save() observe its result before removing that draft.
    if (this.saving.has(identity)) await this.synchronization?.done
    const remove = async () => {
      await this.writes
      // The upload in another window can have assigned a server id after confirmation.
      const current = persistence.prepareDelete
        ? await persistence.prepareDelete(record, selected, cloudSelection)
        : this.records.get(identity)
      if (current && current !== selected) {
        this.checkScope(current)
        this.replace(identity, current)
      }
      const target = cloudSelection ? record : (current ?? record)
      if (target.id !== null) {
        if (!remote) throw new Error('connection_required')
        // A cloud card can be newer than the cached copy. Only a draft which
        // acquired its first id after selection can use the upload's revision.
        const revision = record.id === null ? target.revision : record.revision
        // The server reports revision zero for records predating revision tracking.
        await remote.delete(target.id, revision ?? '0')
        if (cloudSelection) return this.confirmCloudRemoval(identity, target.id, current)
      }
      await this.enqueue(() => this.persist({ identity, previous: current, deletedId: target.id }))
    }
    // A committed id can already be deleted even if another window is still
    // waiting for a stale response to its own upload of the original draft.
    return record.id === null || selected?.pendingSync
      ? withTemplateTransfer(scope, identity, 'exclusive', remove)
      : remove()
  }

  private confirmationError(identity: string): TemplateStoreState['error'] {
    const record = this.confirmations.get(identity)
    if (!record) return null
    if (!record.syncError) return 'syncStorageFailed'
    return record.syncError === 'HTTP 401' ? 'syncUnauthorized' : 'syncFailed'
  }

  private async retryConfirmation(identity: string) {
    const record = this.confirmations.get(identity)
    if (record?.id != null) await this.recheckConfirmation(identity, record.id, record.revision)
    return this.confirmationError(identity)
  }

  private recheckConfirmation = async (identity: string, id: number, revision: string | null) => {
    const { remote, scope, persistence } = this.library
    if (!remote) return
    const run = async () => {
      const current = this.records.get(identity) ?? persistence.current?.(identity)
      if (current?.id !== id || current.revision !== revision || current.pendingSync) return
      this.checkScope(current)
      if (!persistence.isCurrent?.(identity, current)) return this.reconcile(identity)
      const repair = persistence.watchRepair?.(current, this.recheckConfirmation)
      let committed: TemplateRecord | undefined
      try {
        const confirmed = current.syncError ? { ...current } : current
        if (confirmed.syncError) delete confirmed.syncError
        const change = await this.checkRepair(remote, current, confirmed, id)
        // Without Web Locks another page may already have resolved this
        // retry. Its committed result takes precedence over a repeated error.
        if (change.next?.syncError && change.next.syncError === current.syncError)
          return this.reconcile(identity)
        committed = await this.persistUpload(remote, { ...change, repair })
        if (
          committed === current &&
          (this.confirmations.delete(identity) || !this.records.has(identity))
        )
          this.replace(identity, current)
      } catch (error) {
        if (error instanceof TemplateCacheConflict) return this.reconcile(identity)
        // The cache may have no space for the failure marker. Keep this exact
        // confirmation retryable in the submitting store without another PUT.
        this.confirmations.set(identity, current)
        this.pending.add(identity)
        this.update({ error: 'syncStorageFailed' })
      } finally {
        repair?.close(committed)
      }
    }
    const ran = await verifyTemplateConfirmation(
      scope,
      identity,
      id,
      revision,
      run,
      this.confirmations.has(identity)
    )
    // Another live store completed the same check and committed its result.
    if (!ran) this.reconcile(identity)
  }

  private async checkRepair(
    remote: CollaborationTemplateRemote,
    previous: TemplateRecord,
    saved: TemplateRecord,
    id: number
  ): Promise<TemplateCacheChange> {
    const identity = templateIdentity(previous)
    try {
      const checked = await remote.get(id)
      if (
        checked.ownerId !== this.library.ownerId ||
        checked.source !== 'personal' ||
        !sameRevision(checked, saved)
      )
        return { identity, previous, next: { ...previous, syncError: 'HTTP 409' } }
      return { identity, previous, next: saved }
    } catch (error) {
      if (notFound(error)) return { identity, previous, deletedId: id }
      return { identity, previous, next: { ...previous, syncError: syncFailure(error) } }
    }
  }

  private async persistUpload(remote: CollaborationTemplateRemote, initial: TemplateCacheChange) {
    const { identity, previous, next, repair } = initial
    const apply = (change: TemplateCacheChange) =>
      this.enqueue(async () => {
        // Refresh can replace the object. Always compare with the submitted draft.
        if (!this.library.persistence.commit && this.records.get(identity) !== previous)
          throw new TemplateCacheConflict()
        await this.persist(change)
      })
    const committed = await commitVerified(initial, apply, async () => {
      if (!repair || !previous || !next || previous.id === null) throw new TemplateDownloadChanged()
      repair.reset()
      const change = await this.checkRepair(remote, previous, next, previous.id)
      return { ...change, repair }
    })
    return committed.next
  }

  private async syncDraft(
    remote: CollaborationTemplateRemote,
    identity: string,
    record: TemplateRecord
  ): Promise<TemplateStoreState['error']> {
    let result: TemplateRecord | undefined
    const { persistence } = this.library
    let target: Parameters<CollaborationTemplateRemote['save']>[2]
    try {
      if (record.id === null && persistence.creationId) {
        target = { creationId: await persistence.creationId(record) }
      } else {
        if (persistence.isCurrent?.(identity, record) === false) throw new TemplateCacheConflict()
        if (record.id !== null) target = { expectedId: record.id }
      }
    } catch (error) {
      if (!(error instanceof TemplateCacheConflict)) throw error
      this.reconcile(identity)
      return null
    }
    const repair = persistence.watchRepair?.(record, this.recheckConfirmation)
    try {
      const saved = target
        ? await remote.save(record.document, record.revision, target)
        : await remote.save(record.document, record.revision)
      if (templateIdentity(saved) !== identity || (record.id !== null && saved.id !== record.id))
        throw new Error('invalid_template_scope')
      result = { ...saved, source: 'personal', pendingSync: false }
    } catch (error) {
      result = { ...record, syncError: syncFailure(error) }
    }
    let committed: TemplateRecord | undefined
    try {
      committed = await this.persistUpload(remote, {
        identity,
        previous: record,
        next: result,
        repair,
      })
      result = committed
    } catch (error) {
      // A newer instance already changed or removed this draft while its PUT was pending.
      if (!(error instanceof TemplateCacheConflict)) throw error
      this.reconcile(identity)
    } finally {
      repair?.close(committed)
    }
    if (result?.syncError === 'HTTP 401') return 'syncUnauthorized'
    return result?.syncError && !hasTemplateConflict(result) ? 'syncFailed' : null
  }

  /** A conflict stays pending. Reconnecting never publishes or overwrites a source. */
  synchronize(target?: string): Promise<void> {
    const active = this.synchronization
    if (active) {
      if (!active.target || active.target === target) return active.done
      // A single retry does not own other drafts saved while the upload runs.
      return active.done.then(() => this.synchronize(target))
    }
    const remote = this.library.remote
    if (!remote) return Promise.resolve()
    let failure: TemplateStoreState['error'] = null
    const done = (async () => {
      await this.load()
      if (!this.pending.size || (target && !this.pending.has(target))) return
      const targets = target ? new Set([target]) : this.pending
      this.update({ syncing: true, error: null })
      if (target ? !this.confirmations.has(target) : this.pending.size > this.confirmations.size)
        await this.library.persistence.prepare?.(targets)
      // The live iterator includes new drafts, and leaves failed drafts for the next retry.
      const queue = targets.values()
      while (true) {
        await this.writes
        const next = queue.next()
        if (next.done) break
        const identity = next.value
        if (!this.pending.has(identity)) continue
        const record = this.records.get(identity)!
        const error = this.confirmations.has(identity)
          ? await this.retryConfirmation(identity)
          : await withTemplateTransfer(this.library.scope, identity, 'shared', () =>
              this.syncDraft(remote, identity, record)
            )
        if (error) failure = error
        if (failure === 'syncUnauthorized') break
      }
    })()
      .catch(error => {
        failure = 'syncStorageFailed'
        throw error
      })
      .finally(() => {
        this.synchronization = null
        if (this.state.syncing) this.publishRecords(false, this.pending.size ? failure : null)
      })
    this.synchronization = { target, done }
    return done
  }
}
