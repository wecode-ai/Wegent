import { mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { SqliteSyncOutbox } from './outbox.js'
import { deliverPortableTurn } from './portable-upload.js'

export const name = 'wework-transcript-sync'
export const inject = [
  'weworkDesktop',
  'weworkPluginRuntime',
  'weworkSecureStorage',
  'weworkTranscriptSource',
  'weworkTranscriptTarget',
]

const PACKAGE_NAME = '@wegent/dsh-transcript-sync'
const SNAPSHOT_INTERVAL = 10
const MAX_ENCRYPTED_SEGMENT_BYTES = 256 * 1024 * 1024 + 33
const SYNC_OPT_IN_VERSION = 1
const PREFERENCES_UNIT = 'portable_preferences'
const PREFERENCES_FIELDS = [
  'appearanceMode',
  'language',
  'terminalContextInjectionEnabled',
  'contextCompactionThreshold',
  'supervisorPrinciples',
  'supervisorModelSelection',
  'supervisorIntervalSeconds',
  'browserExternalLinkTarget',
  'browserLocalLinkTarget',
  'browserAskBeforeDownload',
  'friendlyTaskTitlesEnabled',
  'friendlyTaskTitleModel',
  'changeRequestStatusEnabled',
  'quickPhrases',
]

export async function apply(ctx) {
  const home = process.env.DSH_HOME ?? '.'
  const secure = ctx.weworkSecureStorage.scope('wework-transcript-sync')
  let clientId = process.env.WEGENT_APP_IPC_DEVICE_ID?.trim()
  if (!clientId) clientId = await secure.get('client-id')
  if (typeof clientId !== 'string' || !clientId) {
    clientId = randomUUID()
    await secure.set('client-id', clientId)
  }
  const accounts = new SyncAccounts({
    home,
    clientId,
    desktop: ctx.weworkDesktop,
    source: ctx.weworkTranscriptSource,
    target: ctx.weworkTranscriptTarget,
  })
  const service = {
    getSettings: async () => ({ enabled: (await accounts.current())?.enabled ?? false }),
    getStatus: async () =>
      (await accounts.current())?.service().status() ?? { enabled: false, configured: false },
    list: async () => (await accounts.current())?.service().list() ?? [],
    flush: async () => {
      const sync = await accounts.current()
      await sync?.flush()
      return sync?.service().status() ?? { enabled: false, configured: false }
    },
    setEnabled: async ({ enabled }) => {
      const sync = await accounts.current()
      if (!sync) throw new Error('Connect a cloud account to enable synchronization')
      return sync.setEnabled(enabled)
    },
  }
  ctx.weworkPluginRuntime.register(ctx, {
    id: name,
    methods: service,
  })
  ctx.effect(() => {
    const unprovide = ctx.reflect.provide('weworkTranscriptSync', service)
    return () => {
      unprovide()
      accounts.dispose()
    }
  }, 'wework-transcript-sync: synchronization')
  void accounts.current().catch(error => {
    console.error('[wework-transcript-sync] initial synchronization failed', error)
  })
}

export class SyncAccounts {
  constructor({ home, ...syncOptions }) {
    this.home = home
    this.syncOptions = syncOptions
    this.active = null
    this.refreshing = null
    this.disposed = false
  }

  current() {
    if (this.disposed) return Promise.resolve(null)
    this.refreshing ??= this.refresh().finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  async refresh() {
    const account = await readSyncAccount(this.syncOptions.desktop)
    if (this.disposed) return null
    if (account && this.active?.accountScope === account.accountScope) return this.active
    this.active?.dispose()
    this.active = null
    if (!account) return null

    const directory = join(this.home, 'wework-transcript-accounts', account.accountScope)
    const state = new SyncState(join(directory, 'state.json'))
    await state.load()
    const confirmed = await readSyncAccount(this.syncOptions.desktop)
    if (this.disposed || confirmed?.accountScope !== account.accountScope) return null
    const outbox = new SqliteSyncOutbox(join(directory, 'outbox.sqlite3'))
    this.active = new WeworkSync({ ...this.syncOptions, ...account, state, outbox })
    void this.active.start().catch(error => {
      console.error('[wework-transcript-sync] account synchronization failed', error)
    })
    return this.active
  }

  dispose() {
    this.disposed = true
    this.active?.dispose()
    this.active = null
  }
}

export async function readSyncAccount(desktop) {
  try {
    const { accountScope, apiBaseUrl } = await desktop.weworkSync.accountScope({})
    if (typeof accountScope !== 'string' || !/^[0-9a-f]{64}$/.test(accountScope)) {
      throw new Error('Invalid cloud synchronization account scope')
    }
    if (typeof apiBaseUrl !== 'string' || !apiBaseUrl) {
      throw new Error('Invalid cloud synchronization backend')
    }
    return { apiBaseUrl, accountScope }
  } catch (error) {
    if (error?.code === 'sync_account_unavailable') return null
    throw error
  }
}

export class WeworkSync {
  constructor({
    apiBaseUrl,
    accountScope,
    clientId,
    desktop,
    outbox,
    source,
    state,
    target,
    pollIntervalMs = 5000,
  }) {
    this.apiBaseUrl = apiBaseUrl
    this.accountScope = accountScope
    this.clientId = clientId
    this.desktop = desktop
    this.outbox = outbox
    this.unsupportedUploadSessions = new Set()
    this.deliveryCursor = null
    this.source = source
    this.state = state
    this.target = target
    this.pollIntervalMs = pollIntervalMs
    this.enabled = state.value.enabled === true
    this.active = false
    this.disposed = false
    this.processing = null
    this.timer = null
    this.lastError = null
    this.lastAttemptAt = null
    this.lastSuccessAt = null
    this.failureCount = 0
  }

  async start() {
    this.active = true
    if (!this.enabled) return
    await this.flush()
  }

  stop() {
    this.active = false
    clearTimeout(this.timer)
    this.timer = null
  }

  dispose() {
    this.disposed = true
    this.stop()
    if (this.processing) {
      void this.processing.catch(() => {}).then(() => this.outbox.close())
    } else {
      this.outbox.close()
    }
  }

  service() {
    return Object.freeze({
      status: () => ({
        clientId: this.clientId,
        configured: Boolean(this.apiBaseUrl),
        enabled: this.enabled,
        pendingTurns: this.outbox.count(),
        unsupportedUploadSessions: this.unsupportedUploadSessions.size,
        syncing: Boolean(this.processing),
        lastError: this.lastError,
        lastAttemptAt: this.lastAttemptAt,
        lastSuccessAt: this.lastSuccessAt,
      }),
      list: () => structuredClone(Object.values(this.state.value.transcripts)),
      flush: () => this.flush(),
      setEnabled: enabled => this.setEnabled(enabled),
    })
  }

  async setEnabled(enabled) {
    if (typeof enabled !== 'boolean')
      throw new Error('Transcript synchronization requires a boolean')
    if (this.enabled === enabled) return { enabled }
    if (enabled) await this.assertCurrentAccount()
    this.enabled = enabled
    this.state.value.enabled = enabled
    await this.state.save()
    if (!enabled) {
      clearTimeout(this.timer)
      this.timer = null
      return { enabled }
    }
    this.lastError = null
    this.schedule(0)
    return { enabled }
  }

  async enqueue(turn) {
    if (this.disposed || turn.accountScope !== this.accountScope) return
    const target = this.outbox.target(turn)
    const knownSequence = this.state.value.transcripts[target]?.currentSequence ?? 0
    const enqueued = this.outbox.enqueue(turn, knownSequence)
    if (enqueued !== false && this.enabled) this.schedule(0)
  }

  flush() {
    if (!this.enabled || this.disposed) return Promise.resolve()
    if (this.processing) return this.processing
    const operation = async () => {
      this.lastAttemptAt = new Date().toISOString()
      if (!this.enabled) return false
      await this.assertCurrentAccount()
      const failures = []
      for (const [phase, synchronize] of [
        ['Conversation upload', () => this.flushPending()],
        ['Conversation download', () => this.pullTranscripts()],
        ['Preference synchronization', () => this.syncPreferences()],
      ]) {
        if (!this.enabled || this.disposed) break
        try {
          await synchronize()
        } catch (error) {
          failures.push({ phase, error })
        }
      }
      if (failures.length) throw synchronizationFailure(failures)
      return this.enabled
    }
    this.processing = operation()
      .then(completed => {
        if (!completed) return
        this.failureCount = 0
        this.lastError = null
        this.lastSuccessAt = new Date().toISOString()
      })
      .catch(error => {
        this.failureCount += 1
        this.lastError = error instanceof Error ? error.message : String(error)
        console.error('[wework-transcript-sync] synchronization failed', error)
        throw error
      })
      .finally(() => {
        this.processing = null
        this.schedule(this.retryDelay())
      })
    return this.processing
  }

  async flushPending() {
    const failures = []
    if (this.source.portablePage) {
      try {
        await this.ingestPortableTurns()
      } catch (error) {
        failures.push(error)
      }
    }
    const batch = this.outbox.deliveryBatch?.(this.deliveryCursor)
    this.deliveryCursor = batch?.at(-1) ?? null
    const sessions = batch
      ? [...new Set(batch.map(item => item.sessionId))]
      : this.outbox.sessionIds()
    for (const sessionId of sessions) {
      try {
        await this.flushPendingSession(sessionId)
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Some conversation uploads failed')
  }

  async ingestPortableTurns() {
    const page = await this.source.portablePage(this.accountScope, this.outbox.portableCursor())
    if (page.resetRequired) {
      await this.assertCurrentAccount()
      this.outbox.ingestPortablePage([], null)
      return
    }
    const revoked = new Set()
    for (const { receiptId, taskId, turnSequence } of page.items) {
      if (this.outbox.hasPortableReceipt(receiptId)) continue
      const occupiedBy = this.outbox.portableReceiptAt(taskId, turnSequence)
      if (
        occupiedBy &&
        occupiedBy !== receiptId &&
        !(await this.hasPortableReceiptFromSource(occupiedBy))
      ) {
        revoked.add(occupiedBy)
      }
    }
    await this.assertCurrentAccount()
    if (this.outbox.ingestPortablePage(page.items, page.nextCursor, revoked)) {
      throw new Error('Portable history source reported conflicting receipts for one sequence')
    }
  }

  async hasPortableReceiptFromSource(receiptId) {
    const exists = await this.source.hasPortable(this.accountScope, receiptId)
    if (typeof exists !== 'boolean') throw new Error('Portable history receipt status is invalid')
    return exists
  }

  async flushPendingSession(sessionId) {
    if (!this.enabled || this.unsupportedUploadSessions.has(sessionId)) return
    let pending = this.outbox.firstForSession(sessionId)
    if (!pending) return
    if (this.outbox.hasPortableReceipt?.(pending.turnId)) {
      await deliverPortableTurn({
        turn: pending,
        outbox: this.outbox,
        clientId: this.clientId,
        request: (...args) => this.request(...args),
        assertCurrentAccount: () => this.assertCurrentAccount(),
        hasTurn: turn => this.hasPortableReceiptFromSource(turn.turnId),
        readTurn: turn => this.source.readPortable(this.accountScope, turn.turnId),
        encryptionKey: async id => (await this.transcriptEncryption(id)).key,
      })
      return
    }
    const status = await this.target.status(pending)
    if (['unsupported_runtime', 'unsupported_scoped_snapshot'].includes(status?.reason)) {
      this.unsupportedUploadSessions.add(sessionId)
      return
    }
    for (let delivered = 0; delivered < 16 && this.enabled && pending; delivered++) {
      try {
        await this.flushPendingTurn(pending)
      } catch (error) {
        if (
          error?.code !== 'transcript_turn_missing' &&
          error?.code !== 'transcript_task_missing'
        ) {
          throw error
        }
        this.outbox.discardTurn(pending)
        console.warn('[wework-transcript-sync] skipped unavailable transcript turn', {
          sessionId,
          turnId: pending.turnId,
          executorTurnId: pending.executorTurnId,
        })
      }
      pending = this.outbox.firstForSession(sessionId)
    }
  }

  async flushPendingTurn(turn) {
    const summarized = await this.source.summarize(turn)
    const lease = await this.acquireLease(turn)
    if (lease.currentSequence !== turn.baseSequence) {
      await this.reconcileOrForkPendingTurn(turn, lease)
      return
    }
    const snapshot = turn.cloudSequence === 1 || turn.cloudSequence % SNAPSHOT_INTERVAL === 0
    const encryption = await this.transcriptEncryption(turn.transcriptId)
    let segment
    let released = false
    try {
      segment = await this.source.read(turn, {
        baseSequence: turn.cloudSequence - 1,
        sequence: turn.cloudSequence,
        snapshot,
        encryptionKey: encryption.key,
        summary: summarized.payload,
        nativeThreadId: summarized.nativeThreadId,
      })
      try {
        await this.uploadPendingSegment(turn, segment, lease)
      } catch (error) {
        if (!snapshot && isSnapshotRequired(error)) {
          await removeSegmentFile(segment)
          segment = await this.source.read(turn, {
            baseSequence: turn.cloudSequence - 1,
            sequence: turn.cloudSequence,
            snapshot: true,
            encryptionKey: encryption.key,
            summary: summarized.payload,
            nativeThreadId: summarized.nativeThreadId,
          })
          await this.uploadPendingSegment(turn, segment, lease)
        } else {
          throw error
        }
      }
    } catch (error) {
      await this.releaseLease(turn, lease)
      released = true
      if (isSequenceConflict(error)) {
        this.forkPendingTurn(turn)
        return
      }
      throw error
    } finally {
      await removeSegmentFile(segment)
    }
    if (!released) await this.releaseLease(turn, lease)
    await this.acknowledgeNativeTurn({
      ...turn,
      rolloutEnd: segment.rolloutEnd,
      nativeThreadId: segment.nativeThreadId,
      historyPrunedThrough: segment.historyPrunedThrough,
    })
    this.outbox.acknowledge(turn)
  }

  acquireLease(turn) {
    return this.request(
      `/wework-transcripts/${encodeURIComponent(turn.transcriptId)}/lease`,
      'POST',
      {
        clientId: this.clientId,
        ttlSeconds: 300,
        title: turn.title || '',
        ...(turn.parentTranscriptId
          ? {
              parentTranscriptId: turn.parentTranscriptId,
              forkedAtSequence: turn.forkedAtSequence,
            }
          : {}),
      }
    )
  }

  async reconcileOrForkPendingTurn(turn, lease) {
    let delivered
    try {
      delivered = await this.reconcilePendingSegment(turn, lease)
    } finally {
      await this.releaseLease(turn, lease)
    }
    if (!delivered) {
      this.forkPendingTurn(turn, Math.min(turn.baseSequence, lease.currentSequence))
      return
    }
    await this.acknowledgeNativeTurn(delivered)
    this.outbox.acknowledge(turn)
  }

  async acknowledgeNativeTurn(turn) {
    await this.assertCurrentAccount()
    await this.target.acknowledge(turn)
    this.recordTranscriptCursor(turn.transcriptId, turn.cloudSequence, {
      parentTranscriptId: turn.parentTranscriptId ?? null,
      forkedAtSequence: turn.forkedAtSequence ?? null,
      title: turn.title || '',
    })
    await this.state.save()
  }

  async uploadPendingSegment(turn, segment, lease) {
    const descriptor = {
      clientId: this.clientId,
      baseSequence: turn.cloudSequence - 1,
      fencingToken: lease.fencingToken,
      title: turn.title || '',
      sequence: turn.cloudSequence,
      sha256: segment.sha256,
      sizeBytes: segment.sizeBytes,
      format: segment.format,
    }
    await this.request(
      `/wework-transcripts/${encodeURIComponent(turn.transcriptId)}/segments`,
      'POST',
      {
        ...descriptor,
        turnId: turn.turnId,
        summary: segmentSummary(turn, segment),
      },
      {
        file: {
          path: segment.path,
          name: 'segment.tgz.aes256gcm',
          contentType: 'application/octet-stream',
        },
      }
    )
  }

  async reconcilePendingSegment(turn, lease) {
    const encryption = await this.transcriptEncryption(turn.transcriptId)
    const snapshot = turn.cloudSequence === 1 || turn.cloudSequence % SNAPSHOT_INTERVAL === 0
    const segment = await this.source.read(turn, {
      baseSequence: turn.cloudSequence - 1,
      sequence: turn.cloudSequence,
      snapshot,
      encryptionKey: encryption.key,
    })
    try {
      await this.uploadPendingSegment(turn, segment, lease)
      return {
        ...turn,
        rolloutEnd: segment.rolloutEnd,
        nativeThreadId: segment.nativeThreadId,
        historyPrunedThrough: segment.historyPrunedThrough,
      }
    } catch (error) {
      if (isSequenceConflict(error)) return null
      throw error
    } finally {
      await removeSegmentFile(segment)
    }
  }

  releaseLease(turn, lease) {
    return this.request(
      `/wework-transcripts/${encodeURIComponent(turn.transcriptId)}/lease/release`,
      'POST',
      {
        clientId: this.clientId,
        fencingToken: lease.fencingToken,
      }
    )
  }

  async transcriptEncryption(transcriptId) {
    const encryption = await this.request(
      `/wework-transcripts/${encodeURIComponent(transcriptId)}/encryption-key`
    )
    if (
      encryption?.algorithm !== 'aes-256-gcm' ||
      typeof encryption?.key !== 'string' ||
      !encryption.key
    ) {
      throw new Error('Backend returned an unsupported transcript encryption key')
    }
    return encryption
  }

  forkPendingTurn(turn, forkedAtSequence = turn.baseSequence) {
    const transcriptId = `fork-${createHash('sha256')
      .update(`${this.clientId}\u0000${turn.transcriptId}\u0000${turn.turnId}`)
      .digest('hex')}`
    this.outbox.fork(turn, transcriptId, forkedAtSequence)
  }

  async pullTranscripts() {
    // Portable history is opened by exact location. The legacy snapshot catalog cannot restore it.
    if (!this.enabled || this.source.portablePage) return
    const response = await this.request('/wework-transcripts?includeArchived=false')
    const transcripts = response.items ?? []
    const forkedParents = new Set(
      transcripts.flatMap(transcript =>
        transcript.writerClientId === this.clientId && transcript.parentTranscriptId
          ? [transcript.parentTranscriptId]
          : []
      )
    )
    for (const transcript of transcripts) {
      if (!this.enabled) return
      const current = this.state.value.transcripts[transcript.transcriptId]
      this.state.value.transcripts[transcript.transcriptId] = {
        ...transcript,
        downloadedThrough: current?.downloadedThrough ?? 0,
        downloadedArchiveIds: current?.downloadedArchiveIds ?? [],
      }
      if (this.outbox.hasPendingTranscript(transcript.transcriptId)) continue
      if (
        transcript.writerClientId === this.clientId &&
        !forkedParents.has(transcript.transcriptId)
      ) {
        continue
      }
      const targetStatus = await this.target.status(transcript, { accountScope: this.accountScope })
      if (!targetStatus?.available || targetStatus.reason !== 'restore_required') continue
      let after = targetStatus.importedThrough ?? 0
      if (after < transcript.currentSequence) {
        const archives = restorableSegments(transcript.archives ?? [], transcript.currentSequence)
        if (archives.length) {
          const encryption = await this.transcriptEncryption(transcript.transcriptId)
          const directory = await mkdtemp(join(tmpdir(), 'wework-transcript-'))
          try {
            const segments = []
            let missingArchive = null
            for (const archive of archives) {
              if (!this.enabled) return
              if (
                !Number.isInteger(archive.sizeBytes) ||
                archive.sizeBytes < 1 ||
                archive.sizeBytes > MAX_ENCRYPTED_SEGMENT_BYTES
              ) {
                throw new Error('Transcript archive has an invalid encrypted size')
              }
              const path = join(directory, `${archive.toSequence}.tgz.aes256gcm`)
              try {
                await this.request(
                  `/wework-transcripts/${encodeURIComponent(transcript.transcriptId)}/archives/${archive.id}/download`,
                  'GET',
                  undefined,
                  {
                    downloadPath: path,
                    downloadSizeBytes: archive.sizeBytes,
                  }
                )
              } catch (error) {
                if (!isArchiveNotFound(error)) throw error
                missingArchive = archive
                break
              }
              segments.push({
                path,
                sha256: archive.sha256,
                sequence: archive.toSequence,
                format: archive.format,
              })
            }
            if (missingArchive) {
              console.warn('[wework-transcript-sync] skipped missing cloud archive', {
                transcriptId: transcript.transcriptId,
                archiveId: missingArchive.id,
                sequence: missingArchive.toSequence,
              })
              continue
            }
            await this.assertCurrentAccount()
            const imported = await this.target.restore(transcript, segments, {
              encryptionKey: encryption.key,
              accountScope: this.accountScope,
            })
            if (imported?.available) after = imported.importedThrough
          } finally {
            await rm(directory, { recursive: true, force: true })
          }
        }
      }
      this.state.value.transcripts[transcript.transcriptId] = {
        ...transcript,
        downloadedThrough: after,
        downloadedArchiveIds: (transcript.archives ?? [])
          .filter(archive => archive.toSequence <= after)
          .map(archive => archive.id),
      }
    }
    await this.state.save()
  }

  recordTranscriptCursor(transcriptId, downloadedThrough, metadata) {
    const current = this.state.value.transcripts[transcriptId] ?? {}
    this.state.value.transcripts[transcriptId] = {
      ...current,
      ...metadata,
      transcriptId,
      downloadedThrough: Math.max(current.downloadedThrough ?? 0, downloadedThrough),
      downloadedArchiveIds: current.downloadedArchiveIds ?? [],
    }
  }

  async syncPreferences() {
    if (!this.enabled) return
    const path = `/v1/dsh-plugin-storage/units/${PREFERENCES_UNIT}/load?package=${encodeURIComponent(PACKAGE_NAME)}`
    const descriptor = { version: 1, tables: [], has_global: true }
    const remote = await this.request(path, 'POST', descriptor)
    const local = portablePreferences(await this.desktop.preferences.get())
    const localHash = stableJson(local)
    const cloud = remote.global
    const baseline = this.state.value.preferencesHash
    const localChanged = baseline !== null && localHash !== baseline
    const cloudChanged = cloud?.hash && cloud.hash !== baseline
    if (cloud?.value && (!localChanged || cloudChanged)) {
      await this.assertCurrentAccount()
      await this.desktop.preferences.update(cloud.value)
      this.state.value.preferencesHash = cloud.hash
      await this.state.save()
      return
    }
    if (!cloud || this.state.value.preferencesHash !== localHash) {
      await this.request(
        `/v1/dsh-plugin-storage/units/${PREFERENCES_UNIT}/global?package=${encodeURIComponent(PACKAGE_NAME)}`,
        'PUT',
        {
          ...descriptor,
          value: {
            hash: localHash,
            value: local,
            clientId: this.clientId,
            updatedAt: new Date().toISOString(),
          },
        }
      )
      this.state.value.preferencesHash = localHash
      await this.state.save()
    }
  }

  async request(path, method = 'GET', body, transfer = {}) {
    if (!this.enabled || this.disposed) throw new Error('Transcript synchronization is disabled')
    const response = await this.desktop.weworkSync.request({
      apiBaseUrl: this.apiBaseUrl,
      accountScope: this.accountScope,
      path,
      method,
      ...(body === undefined ? {} : { body }),
      ...transfer,
    })
    if (response.status < 200 || response.status >= 300) {
      const detail = response.body?.detail
      const message =
        (typeof detail?.message === 'string' && detail.message) ||
        (typeof detail === 'string' && detail) ||
        `Cloud request failed (${response.status})`
      throw new SyncRequestError(message, response.status, detail?.code)
    }
    this.lastError = null
    return response.body
  }

  async assertCurrentAccount() {
    if (this.disposed) throw new Error('Transcript synchronization is disabled')
    const active = await this.desktop.weworkSync.accountScope({ apiBaseUrl: this.apiBaseUrl })
    if (this.disposed || active.accountScope !== this.accountScope) {
      throw new Error('Cloud synchronization account changed')
    }
  }

  retryDelay() {
    if (!this.failureCount) return this.pollIntervalMs
    return Math.min(this.pollIntervalMs * 2 ** (this.failureCount - 1), 60_000)
  }

  schedule(delayMs = this.pollIntervalMs) {
    if (!this.active || !this.enabled || this.timer || this.processing) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush().catch(() => {})
    }, delayMs)
  }
}

class SyncRequestError extends Error {
  constructor(message, status, code) {
    super(message)
    this.name = 'SyncRequestError'
    this.status = status
    this.code = typeof code === 'string' ? code : null
  }
}

function synchronizationFailure(failures) {
  if (failures.length === 1) return failures[0].error
  const errors = failures.map(({ error }) => error)
  const summary = failures
    .map(
      ({ phase, error }) => `${phase}: ${error instanceof Error ? error.message : String(error)}`
    )
    .join('; ')
  return new AggregateError(errors, summary)
}

export class SyncState {
  constructor(path) {
    this.path = path
    this.value = {
      version: 4,
      optInVersion: SYNC_OPT_IN_VERSION,
      enabled: false,
      transcripts: {},
      preferencesHash: null,
    }
  }

  async load() {
    try {
      const value = JSON.parse(await readFile(this.path, 'utf8'))
      if (value?.version === 2 || value?.version === 3 || value?.version === 4) {
        const requiresOptInReset = value.optInVersion !== SYNC_OPT_IN_VERSION
        this.value = {
          version: 4,
          optInVersion: SYNC_OPT_IN_VERSION,
          enabled: requiresOptInReset ? false : value.enabled === true,
          transcripts: Object.fromEntries(
            Object.entries(value.transcripts ?? {}).map(([transcriptId, transcript]) => {
              const { turns: _obsoleteTurns, ...metadata } = transcript
              return [
                transcriptId,
                {
                  ...metadata,
                  downloadedThrough: value.version >= 3 ? (transcript.downloadedThrough ?? 0) : 0,
                  downloadedArchiveIds:
                    value.version >= 3 ? (transcript.downloadedArchiveIds ?? []) : [],
                },
              ]
            })
          ),
          preferencesHash: value.preferencesHash ?? null,
        }
        if (requiresOptInReset) await this.save()
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }

  async save() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    const temporary = `${this.path}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(this.value, null, 2)}\n`, { mode: 0o600 })
    await rename(temporary, this.path)
  }
}

export function portablePreferences(preferences) {
  return Object.fromEntries(
    PREFERENCES_FIELDS.flatMap(field => {
      if (!Object.hasOwn(preferences, field)) return []
      if (field !== 'quickPhrases') return [[field, preferences[field]]]
      const phrases = Array.isArray(preferences.quickPhrases)
        ? preferences.quickPhrases.map(({ attachmentPaths: _paths, ...phrase }) => phrase)
        : []
      return [[field, phrases]]
    })
  )
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function segmentSummary(turn, segment) {
  return {
    ...segment.summary,
    taskId: turn.taskId,
  }
}

function isSequenceConflict(error) {
  return (
    error instanceof SyncRequestError &&
    ['sequence_conflict', 'segment_conflict', 'turn_conflict'].includes(error.code)
  )
}

function isSnapshotRequired(error) {
  return error instanceof SyncRequestError && error.code === 'snapshot_required'
}

function isArchiveNotFound(error) {
  return error instanceof SyncRequestError && error.code === 'archive_not_found'
}

async function removeSegmentFile(segment) {
  if (!segment?.path) return
  await unlink(segment.path).catch(error => {
    if (error?.code !== 'ENOENT') throw error
  })
}

function restorableSegments(archives, currentSequence) {
  const ordered = archives
    .filter(archive => archive.toSequence <= currentSequence)
    .sort((left, right) => left.toSequence - right.toSequence)
  const snapshotIndex = ordered.findLastIndex(archive => archive.format?.includes('snapshot'))
  if (snapshotIndex < 0) return []
  const selected = ordered.slice(snapshotIndex)
  let expected = selected[0].toSequence
  for (const archive of selected) {
    if (archive.toSequence !== expected) return []
    expected += 1
  }
  return selected.at(-1)?.toSequence === currentSequence ? selected : []
}
