import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { SqliteSyncOutbox } from './outbox.js'
import {
  PORTABLE_TURN_FORMAT,
  preparePortableSegment,
  readPortablePreview,
  readPortableSegment,
} from './portable-segment.js'
import { deliverPortableTurn } from './portable-upload.js'

async function queue(t) {
  const directory = await mkdtemp(join(tmpdir(), 'wework-portable-retry-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'outbox.sqlite3')
  const outbox = new SqliteSyncOutbox(path)
  outbox.enqueue({
    turnId: 'turn-a',
    transcriptId: 'transcript-a',
    taskId: 'task-a',
    sessionId: 'session-a',
    sequence: 1,
    title: 'This user text must not be in the cloud metadata',
  })
  return { outbox, path, turn: outbox.first() }
}

test('portable delivery reuses committed ciphertext after losing the upload response and restarting', async t => {
  const { outbox, path, turn } = await queue(t)
  const uploadAttempts = []
  let leaseToken = 0
  let sequence = 0
  let scopeChanged = false
  let supportsPreview = true
  const key = Buffer.alloc(32, 7).toString('base64')
  const options = {
    turn,
    outbox,
    clientId: 'device-a',
    async assertCurrentAccount() {
      if (scopeChanged) throw new Error('Account changed during delivery')
    },
    hasTurn: async () => true,
    readTurn: async () => ({ userText: turn.title, assistantText: 'Answer', status: 'completed' }),
    encryptionKey: async () => key,
    async request(url, method, body, transfer) {
      assert.equal(Object.hasOwn(body, 'title'), false)
      if (url.endsWith('/lease') && method === 'POST') {
        leaseToken += 1
        return { fencingToken: leaseToken }
      }
      if (url.endsWith(`/lease/${leaseToken}`) && method === 'PUT') {
        return {
          fencingToken: leaseToken,
          currentSequence: sequence,
          portableTurnFormat: PORTABLE_TURN_FORMAT,
          ...(supportsPreview ? { portablePreview: true } : {}),
        }
      }
      if (url.endsWith('/lease/release')) return
      assert.match(url, /\/transcript-a\/segments$/)
      assert.equal(body.fencingToken, leaseToken)
      assert.equal(body.sequence, 1)
      assert.equal(body.baseSequence, 0)
      assert.equal(body.turnId, turn.turnId)
      assert.deepEqual(body.summary, {})
      assert.equal(
        readPortablePreview({
          transcriptId: turn.transcriptId,
          encryptedPreview: body.encryptedPreview,
          encryptionKey: key,
        }),
        turn.title
      )
      const bytes = await readFile(transfer.file.path)
      uploadAttempts.push({ sha256: body.sha256, bytes, encryptedPreview: body.encryptedPreview })
      sequence = 1
      if (uploadAttempts.length === 1) throw new Error('Response lost after commit')
      if (uploadAttempts.length === 2) scopeChanged = true
    },
  }
  try {
    await assert.rejects(deliverPortableTurn(options), /response lost/i)
    assert.equal(outbox.count(), 1)
    assert.throws(() => outbox.fork(turn, 'different-transcript'), /Cannot reroute/)
  } finally {
    outbox.close()
  }
  const reopened = new SqliteSyncOutbox(path)
  try {
    const retry = {
      ...options,
      outbox: reopened,
      readTurn: () => assert.fail('Do not reread the turn after preparing an upload'),
      encryptionKey: () => assert.fail('Do not refetch the key for a prepared upload'),
    }
    supportsPreview = false
    assert.equal(await deliverPortableTurn(retry), false)
    assert.equal(uploadAttempts.length, 1)
    assert.equal(
      reopened.preparedPortableSegment(turn).encryptedPreview,
      uploadAttempts[0].encryptedPreview
    )
    supportsPreview = true
    await assert.rejects(deliverPortableTurn(retry), /Account changed/)
    assert.equal(reopened.count(), 1)
    scopeChanged = false
    assert.equal(await deliverPortableTurn(retry), true)
    assert.deepEqual(uploadAttempts[1], uploadAttempts[0])
    assert.deepEqual(uploadAttempts[2], uploadAttempts[0])
    assert.equal(reopened.count(), 0)
    assert.equal(reopened.preparedPortableSegment(turn), null)
  } finally {
    reopened.close()
  }
})

test('uploads a pre-upgrade prepared segment without adding a preview retroactively', async t => {
  const { outbox, path, turn } = await queue(t)
  const prepared = preparePortableSegment({
    transcriptId: turn.transcriptId,
    sequence: turn.cloudSequence,
    turnId: turn.turnId,
    turn: { userText: 'Question', assistantText: 'Answer', status: 'completed' },
    encryptionKey: Buffer.alloc(32, 7).toString('base64'),
    includePreview: false,
  })
  outbox.savePortableSegment(turn, prepared)
  outbox.close()
  const old = new DatabaseSync(path)
  try {
    old.exec('ALTER TABLE prepared_portable_segments DROP COLUMN encrypted_preview')
  } finally {
    old.close()
  }
  const reopened = new SqliteSyncOutbox(path)
  t.after(() => reopened.close())
  assert.equal(reopened.preparedPortableSegment(turn).encryptedPreview, null)
  assert.equal(
    await deliverPortableTurn({
      turn,
      outbox: reopened,
      clientId: 'device-a',
      assertCurrentAccount: async () => {},
      hasTurn: async () => true,
      readTurn: () => assert.fail('Do not reread the body after a schema upgrade'),
      async request(path, method, body, transfer) {
        if (path.endsWith('/lease') && method === 'POST') return { fencingToken: 1 }
        if (method === 'PUT') {
          return {
            fencingToken: 1,
            currentSequence: 1,
            portableTurnFormat: PORTABLE_TURN_FORMAT,
            portablePreview: true,
          }
        }
        if (path.endsWith('/segments')) {
          assert.equal(Object.hasOwn(body, 'encryptedPreview'), false)
          assert.deepEqual(await readFile(transfer.file.path), prepared.bytes)
        }
      },
    }),
    true
  )
})

test('retains the pending turn when the writer lacks support or already has another turn', async t => {
  const { outbox, turn } = await queue(t)
  t.after(() => outbox.close())
  const negotiatedLease = { fencingToken: 1, currentSequence: 0 }
  const options = {
    outbox,
    turn,
    clientId: 'device-a',
    assertCurrentAccount: async () => {},
    hasTurn: async () => true,
    readTurn: () => assert.fail('Do not read transcript contents'),
    encryptionKey: () => assert.fail('Do not request the key'),
    async request(url, method) {
      if (method === 'PUT') return negotiatedLease
      if (url.endsWith('/lease')) return { fencingToken: 1 }
      assert.match(url, /\/lease\/release$/)
    },
  }
  assert.equal(await deliverPortableTurn(options), false)
  negotiatedLease.portableTurnFormat = PORTABLE_TURN_FORMAT
  negotiatedLease.currentSequence = 1
  await assert.rejects(deliverPortableTurn(options), /sequence conflicts/)
  assert.deepEqual(outbox.first(), turn)
  assert.equal(outbox.preparedPortableSegment(turn), null)
})

test('waits for an absent predecessor and keeps the source sequence when it arrives', async t => {
  const outbox = new SqliteSyncOutbox(':memory:')
  t.after(() => outbox.close())
  const taskId = 'continued-task'
  const sessionId = `portable:${taskId}`
  const first = { taskId, receiptId: 'receipt-1', turnId: 'native-1' }
  const second = { taskId, receiptId: 'receipt-2', turnId: 'native-2', turnSequence: 2 }
  outbox.ingestPortablePage([second], 'second')
  assert.equal(outbox.firstForSession(sessionId).cloudSequence, 2)
  let sequence = 0
  const uploaded = []
  const key = Buffer.alloc(32, 7).toString('base64')
  const deliverNext = () =>
    deliverPortableTurn({
      turn: outbox.firstForSession(sessionId),
      outbox,
      clientId: 'device-a',
      assertCurrentAccount: async () => {},
      hasTurn: async () => true,
      readTurn: async turn => {
        assert.equal(turn.baseSequence, sequence)
        return { userText: turn.turnId, assistantText: 'Answer', status: 'completed' }
      },
      encryptionKey: async () => key,
      async request(path, method, body, transfer) {
        if (path.endsWith('/lease') && method === 'POST') return { fencingToken: 1 }
        if (method === 'PUT') {
          return {
            fencingToken: 1,
            currentSequence: sequence,
            portableTurnFormat: PORTABLE_TURN_FORMAT,
          }
        }
        if (path.endsWith('/segments')) {
          assert.equal(body.sequence, sequence + 1)
          assert.equal(body.baseSequence, sequence)
          const bytes = await readFile(transfer.file.path)
          const turn = readPortableSegment({
            ...body,
            transcriptId: taskId,
            encryptionKey: key,
            bytes,
          })
          uploaded.push(turn.userText)
          sequence = body.sequence
        }
      },
    })
  assert.equal(await deliverNext(), false)
  assert.equal(outbox.preparedPortableSegment(outbox.firstForSession(sessionId)), null)
  outbox.ingestPortablePage([second, first], 'first')
  assert.equal(await deliverNext(), true)
  assert.equal(await deliverNext(), true)
  assert.deepEqual(uploaded, ['receipt-1', 'receipt-2'])
  assert.equal(outbox.count(), 0)
})

test('removes prepared ciphertext when the source no longer verifies its receipt', async t => {
  const { outbox, turn } = await queue(t)
  t.after(() => outbox.close())
  outbox.savePortableSegment(
    turn,
    preparePortableSegment({
      transcriptId: turn.transcriptId,
      sequence: turn.cloudSequence,
      turnId: turn.turnId,
      turn: { userText: 'Question', assistantText: 'Answer', status: 'completed' },
      encryptionKey: Buffer.alloc(32, 7).toString('base64'),
    })
  )
  assert.equal(
    await deliverPortableTurn({
      outbox,
      turn,
      clientId: 'device-a',
      assertCurrentAccount: async () => {},
      hasTurn: async () => false,
      readTurn: () => assert.fail('Do not read the body again'),
      async request(path, method) {
        if (path.endsWith('/lease') && method === 'POST') return { fencingToken: 1 }
        if (method === 'PUT') {
          return { fencingToken: 1, currentSequence: 0, portableTurnFormat: PORTABLE_TURN_FORMAT }
        }
        assert.ok(path.endsWith('/lease/release'), 'Do not post a revoked receipt')
      },
    }),
    false
  )
  assert.equal(outbox.preparedPortableSegment(turn), null)
  assert.equal(outbox.count(), 0)
})
