import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  SyncAccounts,
  SyncState,
  WeworkSync,
  portablePreferences,
  readSyncAccount,
} from './index.js'
import { MemorySyncOutbox, SqliteSyncOutbox } from './outbox.js'
import { PORTABLE_TURN_FORMAT } from './portable-segment.js'

const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64')
const TEST_ACCOUNT_SCOPE = 'a'.repeat(64)
const readyStatus = async () => ({ available: true, reason: 'ready' })

function testSync(options) {
  const { desktop, ...syncOptions } = options
  return new WeworkSync({
    accountScope: TEST_ACCOUNT_SCOPE,
    ...syncOptions,
    desktop: {
      ...desktop,
      weworkSync: {
        accountScope: async () => ({ accountScope: TEST_ACCOUNT_SCOPE }),
        ...desktop.weworkSync,
      },
    },
  })
}

function turn(overrides = {}) {
  return {
    accountScope: TEST_ACCOUNT_SCOPE,
    transcriptId: 'task-1',
    taskId: 'task-1',
    title: 'Task',
    sequence: 1,
    turnId: 'turn-1',
    sessionId: 'session-1',
    ...overrides,
  }
}

function state() {
  return {
    value: {
      version: 4,
      optInVersion: 1,
      enabled: true,
      transcripts: {},
      preferencesHash: null,
    },
    async save() {},
  }
}

test('durably queues indexed history and delivers it through the normal upload worker', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-history-feed-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const database = join(directory, 'outbox.sqlite3')
  const entry = { receiptId: 'receipt-1', taskId: 'task-1', turnId: 'native-1' }
  const checkpoint = { epoch: 'epoch', sequence: 1, anchor: 'anchor' }
  const outbox = new SqliteSyncOutbox(database)
  let failLater = false
  t.after(() => outbox.close())
  const sync = testSync({
    apiBaseUrl: 'https://example.test/api',
    clientId: 'source-device',
    state: state(),
    outbox,
    source: {
      async portablePage(scope, cursor) {
        assert.equal(scope, TEST_ACCOUNT_SCOPE)
        assert.deepEqual(cursor, failLater ? checkpoint : null)
        return { items: [entry], nextCursor: checkpoint, resetRequired: false }
      },
      async readPortable(scope, receiptId) {
        assert.equal(scope, TEST_ACCOUNT_SCOPE)
        assert.equal(receiptId, entry.receiptId)
        return {
          userText: 'Private question',
          assistantText: 'Private answer',
          status: 'completed',
        }
      },
      async hasPortable(scope, receiptId) {
        assert.equal(scope, TEST_ACCOUNT_SCOPE)
        assert.equal(receiptId, entry.receiptId)
        return true
      },
    },
    desktop: {
      weworkSync: {
        async request({ path, method, body }) {
          assert.ok(!body || !Object.hasOwn(body, 'title'))
          assert.ok(!failLater, 'A replayed receipt must not acquire another lease')
          const reply = result => ({ status: 200, body: result })
          if (path.endsWith('/encryption-key')) {
            return reply({ algorithm: 'aes-256-gcm', key: TEST_ENCRYPTION_KEY })
          }
          if (path.endsWith('/lease') && method === 'POST') return reply({ fencingToken: 1 })
          if (path.endsWith('/lease/1') && method === 'PUT') {
            return reply({
              fencingToken: 1,
              currentSequence: 0,
              portableTurnFormat: PORTABLE_TURN_FORMAT,
            })
          }
          if (path.endsWith('/segments')) {
            assert.equal(body.turnId, entry.receiptId)
            assert.deepEqual(body.summary, {})
            assert.equal(body.format, PORTABLE_TURN_FORMAT)
            return reply({ currentSequence: 1, appended: 1 })
          }
          assert.ok(path.endsWith('/lease/release'))
          return reply({})
        },
      },
    },
  })
  await sync.flushPending()
  assert.equal(outbox.count(), 0)
  const reopened = new SqliteSyncOutbox(database)
  assert.deepEqual(reopened.portableCursor(), checkpoint)
  assert.ok(reopened.hasPortableReceipt(entry.receiptId))
  reopened.close()
  failLater = true
  await sync.flushPending()
  assert.equal(outbox.count(), 0)
})

async function segmentSource() {
  const directory = await mkdtemp(join(tmpdir(), 'segment-source-'))
  return {
    calls: [],
    async summarize(locator) {
      return {
        ...locator,
        payload: {
          userMessages: [{ id: 'user-1', text: 'Continue' }],
          assistantMessage: 'Done',
          reasoning: 'Checked',
          completion: { kind: 'completed' },
        },
      }
    },
    async read(locator, options) {
      this.calls.push({ locator: structuredClone(locator), options })
      const path = join(directory, `${locator.turnId}.tgz`)
      await writeFile(path, 'native-codex-state')
      return {
        ...locator,
        path,
        sha256: 'a'.repeat(64),
        sizeBytes: 18,
        format: options.snapshot
          ? 'codex-snapshot.v1.tgz.aes256gcm'
          : 'codex-delta.v1.tgz.aes256gcm',
        rolloutEnd: 2048,
        summary: options.summary,
      }
    },
  }
}

test('strips device-local preferences', () => {
  assert.deepEqual(
    portablePreferences({
      appearanceMode: 'dark',
      cloudConnection: { token: 'secret' },
      quickPhrases: [{ id: 'x', content: 'x', attachmentPaths: ['/private'] }],
    }),
    {
      appearanceMode: 'dark',
      quickPhrases: [{ id: 'x', content: 'x' }],
    }
  )
})

test('starts new synchronization state disabled without cloud requests', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-sync-state-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const syncState = new SyncState(join(directory, 'state.json'))
  await syncState.load()
  const requests = []
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'client-1',
    outbox: new MemorySyncOutbox(),
    source: {},
    state: syncState,
    target: {},
    desktop: {
      weworkSync: {
        async request(request) {
          requests.push(request)
        },
      },
    },
  })

  await sync.start()

  assert.equal(sync.enabled, false)
  assert.equal(syncState.value.optInVersion, 1)
  assert.deepEqual(requests, [])
})

test('resets previously enabled synchronization until the user opts in again', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-sync-migration-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'state.json')
  await writeFile(
    path,
    `${JSON.stringify({
      version: 4,
      enabled: true,
      transcripts: {
        shared: {
          currentSequence: 2,
          downloadedThrough: 1,
          downloadedArchiveIds: [7],
          turns: [{ id: 'obsolete' }],
        },
      },
      preferencesHash: 'preferences-hash',
    })}\n`
  )
  const migrated = new SyncState(path)

  await migrated.load()

  assert.equal(migrated.value.enabled, false)
  assert.equal(migrated.value.optInVersion, 1)
  assert.equal(migrated.value.preferencesHash, 'preferences-hash')
  assert.deepEqual(migrated.value.transcripts.shared.downloadedArchiveIds, [7])
  assert.equal(Object.hasOwn(migrated.value.transcripts.shared, 'turns'), false)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), migrated.value)

  const requests = []
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'client-1',
    outbox: new MemorySyncOutbox(),
    source: {},
    state: migrated,
    target: {},
    desktop: {
      weworkSync: {
        async request(request) {
          requests.push(request)
        },
      },
    },
  })
  await sync.start()
  assert.equal(sync.enabled, false)
  assert.deepEqual(requests, [])

  await sync.setEnabled(true)
  sync.stop()
  const optedIn = new SyncState(path)
  await optedIn.load()

  assert.equal(optedIn.value.enabled, true)
  assert.equal(optedIn.value.optInVersion, 1)
})

test('gets the backend from the verified desktop account', async () => {
  const account = await readSyncAccount({
    weworkSync: {
      async accountScope(params) {
        assert.deepEqual(params, {})
        return {
          apiBaseUrl: 'https://preview.example.com/api',
          accountScope: TEST_ACCOUNT_SCOPE,
        }
      },
    },
  })

  assert.deepEqual(account, {
    apiBaseUrl: 'https://preview.example.com/api',
    accountScope: TEST_ACCOUNT_SCOPE,
  })
})

test('reopens only the current account queue and keeps unbound history local', async t => {
  const home = await mkdtemp(join(tmpdir(), 'wework-sync-accounts-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const legacyPath = join(home, 'wework-transcript-sync.json')
  const legacy = JSON.stringify({ ...state().value, transcripts: { old: { title: 'Local only' } } })
  await writeFile(legacyPath, legacy)
  let accountScope = TEST_ACCOUNT_SCOPE
  const accountB = 'b'.repeat(64)
  const accounts = new SyncAccounts({
    home,
    clientId: 'desktop',
    desktop: {
      weworkSync: {
        accountScope: async () => ({ accountScope, apiBaseUrl: 'https://cloud.example.com/api' }),
      },
    },
    source: {},
    target: {},
  })
  t.after(() => accounts.dispose())

  const first = await accounts.current()
  assert.equal(first.enabled, false)
  assert.deepEqual(first.service().list(), [])
  await first.enqueue(turn())
  await first.enqueue(turn({ accountScope: undefined, turnId: 'unowned' }))
  assert.equal(first.service().status().pendingTurns, 1)

  accountScope = accountB
  const second = await accounts.current()
  assert.equal(second.service().status().pendingTurns, 0)
  await second.enqueue(turn())
  assert.equal(second.service().status().pendingTurns, 0)

  accountScope = TEST_ACCOUNT_SCOPE
  const restored = await accounts.current()
  assert.equal(restored.service().status().pendingTurns, 1)
  assert.equal(await readFile(legacyPath, 'utf8'), legacy)
})

test('does not apply downloaded preferences after switching accounts', async () => {
  let activeScope = TEST_ACCOUNT_SCOPE
  const applied = []
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'desktop',
    outbox: new MemorySyncOutbox(),
    source: {},
    state: state(),
    target: {},
    desktop: {
      preferences: { get: async () => ({}), update: async patch => applied.push(patch) },
      weworkSync: {
        accountScope: async () => ({ accountScope: activeScope }),
        async request(request) {
          assert.equal(request.accountScope, TEST_ACCOUNT_SCOPE)
          activeScope = 'b'.repeat(64)
          return {
            status: 200,
            body: { global: { hash: 'cloud', value: { language: 'zh-CN' } } },
          }
        },
      },
    },
  })
  await assert.rejects(sync.syncPreferences(), /account changed/)
  assert.deepEqual(applied, [])
})

test('does not expose a queue opened while the desktop account changed', async t => {
  const home = await mkdtemp(join(tmpdir(), 'wework-sync-account-switch-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const accountB = 'b'.repeat(64)
  let firstRead = true
  const accounts = new SyncAccounts({
    home,
    clientId: 'desktop',
    desktop: {
      weworkSync: {
        async accountScope() {
          const accountScope = firstRead ? TEST_ACCOUNT_SCOPE : accountB
          firstRead = false
          return { accountScope, apiBaseUrl: 'https://cloud.example.com/api' }
        },
      },
    },
    source: {},
    target: {},
  })
  t.after(() => accounts.dispose())
  assert.equal(await accounts.current(), null)
  assert.equal((await accounts.current()).accountScope, accountB)
})

test('uploads a native snapshot and persists only its locator', async () => {
  const requests = []
  const source = await segmentSource()
  const outbox = new MemorySyncOutbox()
  const acknowledgements = []
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'client-1',
    outbox,
    source,
    state: state(),
    target: {
      status: readyStatus,
      async acknowledge(value) {
        acknowledgements.push(value)
      },
    },
    desktop: {
      weworkSync: {
        async request(request) {
          if (request.file) {
            request.fileContent = await readFile(request.file.path, 'utf8')
          }
          requests.push(request)
          if (request.path.endsWith('/lease')) {
            return { status: 200, body: { fencingToken: 7, currentSequence: 0 } }
          }
          if (request.path.endsWith('/encryption-key')) {
            return {
              status: 200,
              body: { algorithm: 'aes-256-gcm', key: TEST_ENCRYPTION_KEY },
            }
          }
          return { status: 200, body: { currentSequence: 1, appended: 1 } }
        },
      },
    },
  })
  await sync.enqueue(turn())
  assert.equal(Object.hasOwn(outbox.first(), 'payload'), false)
  await sync.flushPending()
  assert.equal(outbox.count(), 0)
  assert.equal(source.calls.at(-1).options.snapshot, true)
  assert.equal(acknowledgements[0].rolloutEnd, 2048)
  assert.equal(
    requests.some(request => request.path.endsWith('/segments/prepare')),
    false
  )
  const upload = requests.find(request => request.path.endsWith('/segments'))
  assert.equal(upload.body.turnId, 'turn-1')
  assert.deepEqual(upload.body.summary, {
    userMessages: [{ id: 'user-1', text: 'Continue' }],
    assistantMessage: 'Done',
    reasoning: 'Checked',
    completion: { kind: 'completed' },
    taskId: 'task-1',
  })
  assert.equal(upload.file.name, 'segment.tgz.aes256gcm')
  assert.equal(upload.file.contentType, 'application/octet-stream')
  assert.equal(upload.fileContent, 'native-codex-state')
})

test('retains unsupported turns while syncing later sessions', async () => {
  const unsupported = turn({
    transcriptId: 'acp-task',
    taskId: 'acp-task',
    turnId: 'acp-turn',
    sessionId: 'acp-session',
  })
  const outbox = new MemorySyncOutbox()
  const source = await segmentSource()
  const read = source.read.bind(source)
  source.read = async (locator, options) => {
    if (locator.taskId === unsupported.taskId) {
      throw Object.assign(new Error('Runtime has no native transcript exporter'), {
        code: 'unsupported_runtime',
      })
    }
    return read(locator, options)
  }
  const requests = []
  const checks = []
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'client-1',
    outbox,
    source,
    state: state(),
    target: {
      async status(locator) {
        checks.push(locator.taskId)
        return locator.taskId === unsupported.taskId
          ? { available: false, reason: 'unsupported_runtime' }
          : { available: true, reason: 'ready' }
      },
      async acknowledge() {},
    },
    desktop: {
      weworkSync: {
        async request({ path }) {
          requests.push(path)
          if (path.endsWith('/lease'))
            return { status: 200, body: { fencingToken: 7, currentSequence: 0 } }
          if (path.endsWith('/encryption-key'))
            return {
              status: 200,
              body: { algorithm: 'aes-256-gcm', key: TEST_ENCRYPTION_KEY },
            }
          return { status: 200, body: { currentSequence: 1, appended: 1 } }
        },
      },
    },
  })
  await sync.enqueue(unsupported)
  await sync.enqueue(turn())

  await sync.flushPending()
  await sync.flushPending()

  assert.equal(outbox.count(), 1)
  assert.equal(outbox.first().turnId, unsupported.turnId)
  assert.equal(sync.service().status().unsupportedUploadSessions, 1)
  assert.deepEqual(checks, [unsupported.taskId, 'task-1'])
  assert.equal(
    requests.some(path => path.includes('/acp-task/')),
    false
  )
  assert.equal(
    requests.some(path => path.endsWith('/task-1/segments')),
    true
  )
})

test('reuploads the same native segment when its commit was already recorded', async () => {
  const source = await segmentSource()
  const pending = turn({
    transcriptId: 'shared',
    taskId: 'shared',
    baseSequence: 0,
    cloudSequence: 1,
  })
  const outbox = new MemorySyncOutbox([pending])
  const requests = []
  const acknowledgements = []
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'client-1',
    outbox,
    source,
    state: state(),
    target: {
      status: readyStatus,
      async acknowledge(value) {
        acknowledgements.push(value)
      },
    },
    desktop: {
      weworkSync: {
        async request(request) {
          if (request.file) {
            request.fileContent = await readFile(request.file.path, 'utf8')
          }
          requests.push(request)
          if (request.path.endsWith('/lease')) {
            return { status: 200, body: { fencingToken: 2, currentSequence: 1 } }
          }
          if (request.path.endsWith('/encryption-key')) {
            return {
              status: 200,
              body: { algorithm: 'aes-256-gcm', key: TEST_ENCRYPTION_KEY },
            }
          }
          if (request.path.endsWith('/segments')) {
            return { status: 200, body: { currentSequence: 1, appended: 0 } }
          }
          return { status: 200, body: { released: true } }
        },
      },
    },
  })

  await sync.flushPending()

  assert.equal(outbox.count(), 0)
  assert.equal(acknowledgements.length, 1)
  const upload = requests.find(request => request.path.endsWith('/segments'))
  assert.equal(upload.body.turnId, pending.turnId)
  assert.equal(upload.body.sequence, 1)
  assert.equal(upload.fileContent, 'native-codex-state')
  assert.equal(
    requests.some(
      request =>
        request.path === '/wework-transcripts/shared' ||
        request.path.startsWith('/wework-transcripts/shared/turns')
    ),
    false
  )
})

test('retries a pending delta as a snapshot when the cloud recovery chain is missing', async () => {
  const source = await segmentSource()
  const pending = turn({
    sequence: 2,
    turnId: 'turn-2',
    baseSequence: 1,
    cloudSequence: 2,
  })
  const outbox = new MemorySyncOutbox([pending])
  const uploads = []
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'client-1',
    outbox,
    source,
    state: state(),
    target: { status: readyStatus, async acknowledge() {} },
    desktop: {
      weworkSync: {
        async request(request) {
          if (request.path.endsWith('/lease')) {
            return { status: 200, body: { fencingToken: 3, currentSequence: 1 } }
          }
          if (request.path.endsWith('/encryption-key')) {
            return {
              status: 200,
              body: { algorithm: 'aes-256-gcm', key: TEST_ENCRYPTION_KEY },
            }
          }
          if (request.path.endsWith('/segments')) {
            uploads.push(structuredClone(request.body))
            if (uploads.length === 1) {
              return {
                status: 409,
                body: {
                  detail: {
                    code: 'snapshot_required',
                    message: 'The cloud transcript recovery chain is incomplete',
                  },
                },
              }
            }
            return { status: 200, body: { currentSequence: 2, appended: 1 } }
          }
          return { status: 200, body: { released: true } }
        },
      },
    },
  })

  await sync.flushPending()

  assert.equal(outbox.count(), 0)
  assert.equal(uploads.length, 2)
  assert.equal(uploads[0].format, 'codex-delta.v1.tgz.aes256gcm')
  assert.equal(uploads[1].format, 'codex-snapshot.v1.tgz.aes256gcm')
  assert.deepEqual(
    source.calls.map(call => call.options.snapshot),
    [false, true]
  )
})

test('restores the latest snapshot and contiguous native deltas', async () => {
  const restored = []
  const downloadPaths = []
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'client-2',
    outbox: new MemorySyncOutbox(),
    source: await segmentSource(),
    state: state(),
    target: {
      async status() {
        return { available: true, importedThrough: 0, reason: 'restore_required' }
      },
      async restore(transcript, segments, options) {
        restored.push({
          transcript,
          options,
          segments: await Promise.all(
            segments.map(async segment => ({
              ...segment,
              body: await readFile(segment.path, 'utf8'),
            }))
          ),
        })
        return { available: true, importedThrough: 2 }
      },
    },
    desktop: {
      weworkSync: {
        async request(request) {
          if (request.path === '/wework-transcripts?includeArchived=false') {
            return {
              status: 200,
              body: {
                items: [
                  {
                    transcriptId: 'shared',
                    writerClientId: 'client-1',
                    currentSequence: 2,
                    archives: [
                      {
                        id: 0,
                        fromSequence: 0,
                        toSequence: 0,
                        sha256: '0'.repeat(64),
                        sizeBytes: 32,
                        format: 'jsonl.zst',
                      },
                      {
                        id: 1,
                        fromSequence: 0,
                        toSequence: 1,
                        sha256: 'a'.repeat(64),
                        sizeBytes: 32,
                        format: 'codex-snapshot.v1.tgz.aes256gcm',
                      },
                      {
                        id: 2,
                        fromSequence: 2,
                        toSequence: 2,
                        sha256: 'b'.repeat(64),
                        sizeBytes: 32,
                        format: 'codex-delta.v1.tgz.aes256gcm',
                      },
                    ],
                  },
                ],
              },
            }
          }
          if (request.path.endsWith('/encryption-key')) {
            return {
              status: 200,
              body: { algorithm: 'aes-256-gcm', key: TEST_ENCRYPTION_KEY },
            }
          }
          const id = request.path.match(/archives\/(\d+)\/download/u)?.[1]
          assert.ok(request.downloadPath)
          downloadPaths.push(request.downloadPath)
          await writeFile(request.downloadPath, `object:${id}`)
          return { status: 200, body: { path: request.downloadPath } }
        },
      },
    },
  })
  await sync.pullTranscripts()
  assert.equal(restored.length, 1)
  assert.deepEqual(
    restored[0].segments.map(segment => segment.sequence),
    [1, 2]
  )
  assert.equal(restored[0].segments[1].body, 'object:2')
  assert.equal(restored[0].options.encryptionKey, TEST_ENCRYPTION_KEY)
  assert.equal(downloadPaths.length, 2)
})

test('skips a missing cloud archive and continues restoring other transcripts', async () => {
  const restored = []
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'client-2',
    outbox: new MemorySyncOutbox(),
    source: await segmentSource(),
    state: state(),
    target: {
      async status() {
        return { available: true, importedThrough: 0, reason: 'restore_required' }
      },
      async restore(transcript) {
        restored.push(transcript.transcriptId)
        return { available: true, importedThrough: transcript.currentSequence }
      },
    },
    desktop: {
      weworkSync: {
        async request(request) {
          if (request.path === '/wework-transcripts?includeArchived=false') {
            return {
              status: 200,
              body: {
                items: ['missing', 'available'].map((transcriptId, index) => ({
                  transcriptId,
                  currentSequence: 1,
                  archives: [
                    {
                      id: index + 1,
                      fromSequence: 0,
                      toSequence: 1,
                      sha256: 'a'.repeat(64),
                      sizeBytes: 32,
                      format: 'codex-snapshot.v1.tgz.aes256gcm',
                    },
                  ],
                })),
              },
            }
          }
          if (request.path.endsWith('/encryption-key')) {
            return {
              status: 200,
              body: { algorithm: 'aes-256-gcm', key: TEST_ENCRYPTION_KEY },
            }
          }
          if (request.path.includes('/missing/')) {
            return {
              status: 404,
              body: {
                detail: {
                  code: 'archive_not_found',
                  message: 'Wework transcript segment not found',
                },
              },
            }
          }
          await writeFile(request.downloadPath, 'available')
          return { status: 200, body: { path: request.downloadPath } }
        },
      },
    },
  })

  await sync.pullTranscripts()

  assert.deepEqual(restored, ['available'])
  assert.equal(sync.state.value.transcripts.missing.downloadedThrough, 0)
  assert.equal(sync.state.value.transcripts.available.downloadedThrough, 1)
})

test('the most recent writer restores a missing parent after creating a conflict fork', async () => {
  const restored = []
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'client-2',
    outbox: new MemorySyncOutbox(),
    source: await segmentSource(),
    state: state(),
    target: {
      async status(transcript) {
        assert.equal(transcript.transcriptId, 'created-here')
        return { available: true, importedThrough: 0, reason: 'restore_required' }
      },
      async restore(transcript) {
        restored.push(transcript.transcriptId)
        return { available: true, importedThrough: transcript.currentSequence }
      },
    },
    desktop: {
      weworkSync: {
        async request(request) {
          if (request.path === '/wework-transcripts?includeArchived=false') {
            return {
              status: 200,
              body: {
                items: [
                  {
                    transcriptId: 'created-here',
                    writerClientId: 'client-2',
                    currentSequence: 1,
                    archives: [
                      {
                        id: 1,
                        fromSequence: 0,
                        toSequence: 1,
                        sha256: 'a'.repeat(64),
                        sizeBytes: 32,
                        format: 'codex-snapshot.v1.tgz.aes256gcm',
                      },
                    ],
                  },
                  {
                    transcriptId: 'fork-created-here',
                    parentTranscriptId: 'created-here',
                    writerClientId: 'client-2',
                    currentSequence: 1,
                    archives: [],
                  },
                ],
              },
            }
          }
          if (request.path.endsWith('/encryption-key')) {
            return {
              status: 200,
              body: { algorithm: 'aes-256-gcm', key: TEST_ENCRYPTION_KEY },
            }
          }
          assert.match(request.path, /\/archives\/1\/download$/u)
          await writeFile(request.downloadPath, 'fork')
          return { status: 200, body: { path: request.downloadPath } }
        },
      },
    },
  })

  await sync.pullTranscripts()

  assert.deepEqual(restored, ['created-here'])
  assert.equal(sync.state.value.transcripts['created-here'].downloadedThrough, 1)
  assert.equal(sync.state.value.transcripts['fork-created-here'].downloadedThrough, 0)
})

test('branches deterministically when the cloud causal head changed', async () => {
  const source = await segmentSource()
  const pending = turn({
    transcriptId: 'shared',
    taskId: 'local-task',
    sequence: 2,
    turnId: 'turn-b',
    baseSequence: 1,
    cloudSequence: 2,
  })
  const outbox = new MemorySyncOutbox([pending])
  const leases = []
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'device-b',
    outbox,
    source,
    state: state(),
    target: { status: readyStatus, async acknowledge() {} },
    desktop: {
      weworkSync: {
        async request(request) {
          if (request.path.endsWith('/lease')) {
            leases.push(request)
            return {
              status: 200,
              body: {
                fencingToken: 9,
                currentSequence: request.path.includes('/shared/') ? 2 : 0,
              },
            }
          }
          if (request.path.endsWith('/encryption-key')) {
            return {
              status: 200,
              body: { algorithm: 'aes-256-gcm', key: TEST_ENCRYPTION_KEY },
            }
          }
          if (request.path.includes('/shared/') && request.path.endsWith('/segments')) {
            return {
              status: 409,
              body: {
                detail: {
                  code: 'segment_conflict',
                  message: 'A different native segment already exists at this sequence',
                },
              },
            }
          }
          return { status: 200, body: {} }
        },
      },
    },
  })
  await sync.flushPending()
  assert.equal(outbox.count(), 0)
  const branchLease = leases.find(request => request.path.includes('/fork-'))
  assert.equal(branchLease.body.parentTranscriptId, 'shared')
  assert.equal(branchLease.body.forkedAtSequence, 1)
  assert.equal(source.calls.at(-1).options.snapshot, true)
})

test('branches from the available cloud head when the cached causal base is newer', async () => {
  const source = await segmentSource()
  const pending = turn({
    transcriptId: 'shared',
    taskId: 'local-task',
    sequence: 16,
    turnId: 'turn-b',
    baseSequence: 15,
    cloudSequence: 16,
  })
  const outbox = new MemorySyncOutbox([pending])
  const leases = []
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'device-b',
    outbox,
    source,
    state: state(),
    target: { status: readyStatus, async acknowledge() {} },
    desktop: {
      weworkSync: {
        async request(request) {
          if (request.path.endsWith('/lease')) {
            leases.push(request)
            return {
              status: 200,
              body: {
                fencingToken: 9,
                currentSequence: request.path.includes('/shared/') ? 11 : 0,
              },
            }
          }
          if (request.path.endsWith('/encryption-key')) {
            return {
              status: 200,
              body: { algorithm: 'aes-256-gcm', key: TEST_ENCRYPTION_KEY },
            }
          }
          if (request.path.includes('/shared/') && request.path.endsWith('/segments')) {
            return {
              status: 409,
              body: {
                detail: {
                  code: 'segment_conflict',
                  message: 'A different native segment already exists at this sequence',
                },
              },
            }
          }
          return { status: 200, body: {} }
        },
      },
    },
  })

  await sync.flushPending()

  assert.equal(outbox.count(), 0)
  const branchLease = leases.find(request => request.path.includes('/fork-'))
  assert.equal(branchLease.body.parentTranscriptId, 'shared')
  assert.equal(branchLease.body.forkedAtSequence, 11)
  assert.equal(source.calls.at(-1).options.snapshot, true)
})

test('skips every unavailable orphaned turn and continues uploading healthy sessions', async () => {
  const source = await segmentSource()
  const summarize = source.summarize.bind(source)
  source.summarize = async locator => {
    if (locator.sessionId === 'orphaned-session') {
      throw Object.assign(new Error('runtime task is unavailable'), {
        code: 'transcript_task_missing',
      })
    }
    return summarize(locator)
  }
  const outbox = new MemorySyncOutbox([
    turn({
      transcriptId: 'orphaned',
      taskId: 'orphaned',
      turnId: 'orphaned-turn-1',
      sessionId: 'orphaned-session',
    }),
    turn({
      transcriptId: 'orphaned',
      taskId: 'orphaned',
      sequence: 2,
      turnId: 'orphaned-turn-2',
      sessionId: 'orphaned-session',
      baseSequence: 1,
    }),
    turn({
      transcriptId: 'healthy',
      taskId: 'healthy',
      turnId: 'healthy-turn',
      sessionId: 'healthy-session',
    }),
  ])
  const requests = []
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'client-1',
    outbox,
    source,
    state: state(),
    target: { status: readyStatus, async acknowledge() {} },
    desktop: {
      weworkSync: {
        async request(request) {
          requests.push(request)
          if (request.path.endsWith('/lease')) {
            return { status: 200, body: { fencingToken: 1, currentSequence: 0 } }
          }
          if (request.path.endsWith('/encryption-key')) {
            return {
              status: 200,
              body: { algorithm: 'aes-256-gcm', key: TEST_ENCRYPTION_KEY },
            }
          }
          return { status: 200, body: {} }
        },
      },
    },
  })

  await sync.flushPending()

  assert.equal(outbox.count(), 0)
  assert.equal(
    requests.some(request => request.path.includes('/orphaned/')),
    false
  )
  assert.ok(requests.some(request => request.path.includes('/healthy/')))
})

test('permanently skips a missing turn and continues the same session', async () => {
  const source = await segmentSource()
  const summarize = source.summarize.bind(source)
  source.summarize = async locator => {
    if (locator.turnId === 'missing-turn') {
      throw Object.assign(new Error('executor turn is unavailable'), {
        code: 'transcript_turn_missing',
      })
    }
    return summarize(locator)
  }
  const blocked = turn({
    transcriptId: 'shared',
    taskId: 'shared',
    turnId: 'missing-turn',
    sessionId: 'shared-session',
  })
  const outbox = new MemorySyncOutbox([
    blocked,
    turn({
      transcriptId: 'shared',
      taskId: 'shared',
      sequence: 2,
      turnId: 'later-turn',
      sessionId: 'shared-session',
      baseSequence: 1,
    }),
    turn({
      transcriptId: 'healthy',
      taskId: 'healthy',
      turnId: 'healthy-turn',
      sessionId: 'healthy-session',
    }),
  ])
  const uploadedTurns = []
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'client-1',
    outbox,
    source,
    state: state(),
    target: { status: readyStatus, async acknowledge() {} },
    desktop: {
      weworkSync: {
        async request(request) {
          if (request.path.endsWith('/lease')) {
            return { status: 200, body: { fencingToken: 1, currentSequence: 0 } }
          }
          if (request.path.endsWith('/encryption-key')) {
            return {
              status: 200,
              body: { algorithm: 'aes-256-gcm', key: TEST_ENCRYPTION_KEY },
            }
          }
          if (request.path.endsWith('/segments')) {
            uploadedTurns.push(request.body.turnId)
          }
          return { status: 200, body: {} }
        },
      },
    },
  })

  await sync.flushPending()

  assert.equal(outbox.count(), 0)
  assert.deepEqual(uploadedTurns, ['later-turn', 'healthy-turn'])
  await sync.enqueue(
    turn({
      transcriptId: 'shared',
      taskId: 'shared',
      turnId: 'missing-turn',
      sessionId: 'shared-session',
    })
  )
  assert.equal(outbox.count(), 0)
  await sync.enqueue(
    turn({
      transcriptId: 'shared',
      taskId: 'shared',
      sequence: 3,
      turnId: 'future-turn',
      sessionId: 'shared-session',
    })
  )
  assert.equal(outbox.count(), 1)
  await sync.flushPending()
  assert.deepEqual(uploadedTurns, ['later-turn', 'healthy-turn', 'future-turn'])
})

test('continues download and preference phases after an upload phase failure', async () => {
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'client-1',
    outbox: new MemorySyncOutbox(),
    source: await segmentSource(),
    state: state(),
    target: {},
    desktop: {},
  })
  const phases = []
  sync.flushPending = async () => {
    phases.push('upload')
    throw new Error('upload failed')
  }
  sync.pullTranscripts = async () => {
    phases.push('download')
  }
  sync.syncPreferences = async () => {
    phases.push('preferences')
  }

  await assert.rejects(sync.flush(), /upload failed/u)
  assert.deepEqual(phases, ['upload', 'download', 'preferences'])
})

test('reports every failed synchronization phase in the status error', async () => {
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'client-1',
    outbox: new MemorySyncOutbox(),
    source: await segmentSource(),
    state: state(),
    target: {},
    desktop: {},
  })
  sync.flushPending = async () => {
    throw new Error('upload unavailable')
  }
  sync.pullTranscripts = async () => {
    throw new Error('download unavailable')
  }
  sync.syncPreferences = async () => {
    throw new Error('preferences unavailable')
  }

  await assert.rejects(
    sync.flush(),
    /Conversation upload: upload unavailable; Conversation download: download unavailable; Preference synchronization: preferences unavailable/u
  )
  assert.equal(
    sync.service().status().lastError,
    'Conversation upload: upload unavailable; Conversation download: download unavailable; Preference synchronization: preferences unavailable'
  )
})

test('preserves a failed sync result when synchronization is disabled between phases', async () => {
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'client-1',
    outbox: new MemorySyncOutbox(),
    source: await segmentSource(),
    state: state(),
    target: {},
    desktop: {},
  })
  sync.failureCount = 2
  sync.flushPending = async () => {
    sync.enabled = false
    throw new Error('upload failed before disable')
  }
  sync.pullTranscripts = async () => {
    assert.fail('Download must not run after synchronization is disabled')
  }
  sync.syncPreferences = async () => {
    assert.fail('Preferences must not run after synchronization is disabled')
  }

  await assert.rejects(sync.flush(), /upload failed before disable/u)

  const status = sync.service().status()
  assert.equal(status.lastError, 'upload failed before disable')
  assert.equal(status.lastSuccessAt, null)
  assert.equal(sync.failureCount, 3)
})

test('clears the previous synchronization error after a successful retry', async () => {
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'client-1',
    outbox: new MemorySyncOutbox(),
    source: await segmentSource(),
    state: state(),
    target: {},
    desktop: {},
  })
  let fail = true
  sync.flushPending = async () => {
    if (fail) throw new Error('temporary upload failure')
  }
  sync.pullTranscripts = async () => {}
  sync.syncPreferences = async () => {}

  await assert.rejects(sync.flush(), /temporary upload failure/u)
  assert.equal(sync.service().status().lastError, 'temporary upload failure')

  fail = false
  await sync.flush()

  const status = sync.service().status()
  assert.equal(status.lastError, null)
  assert.equal(typeof status.lastSuccessAt, 'string')
})

test('does not restore over a transcript with an unresolved local turn', async () => {
  const outbox = new MemorySyncOutbox([
    turn({
      transcriptId: 'shared',
      taskId: 'local-task',
      sequence: 2,
      turnId: 'local-conflict',
      baseSequence: 1,
      cloudSequence: 2,
    }),
  ])
  const restored = []
  const inspected = []
  const sync = testSync({
    apiBaseUrl: 'https://cloud.example.com/api',
    clientId: 'device-b',
    outbox,
    source: await segmentSource(),
    state: state(),
    target: {
      async status(transcript) {
        inspected.push(transcript.transcriptId)
        return { available: true, importedThrough: 1 }
      },
      async restore(transcript) {
        restored.push(transcript.transcriptId)
        return { available: true, importedThrough: transcript.currentSequence }
      },
    },
    desktop: {
      weworkSync: {
        async request(request) {
          assert.equal(request.path, '/wework-transcripts?includeArchived=false')
          return {
            status: 200,
            body: {
              items: [
                {
                  transcriptId: 'shared',
                  currentSequence: 2,
                  archives: [
                    {
                      id: 2,
                      fromSequence: 0,
                      toSequence: 2,
                      sha256: 'a'.repeat(64),
                      sizeBytes: 32,
                      format: 'codex-snapshot.v1.tgz.aes256gcm',
                    },
                  ],
                },
                {
                  transcriptId: 'unrelated',
                  currentSequence: 0,
                  archives: [],
                },
              ],
            },
          }
        },
      },
    },
  })

  await sync.pullTranscripts()

  assert.deepEqual(inspected, ['unrelated'])
  assert.deepEqual(restored, [])
  assert.equal(sync.state.value.transcripts.shared.currentSequence, 2)
})
