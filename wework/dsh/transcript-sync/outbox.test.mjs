import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { checkSqliteBudget } from '../test-support/sqlite-budget.mjs'
import { SqliteSyncOutbox } from './outbox.js'

test('replaces a revoked portable receipt without shifting subsequent source sequences', t => {
  const outbox = new SqliteSyncOutbox(':memory:')
  t.after(() => outbox.close())
  const taskId = 'continued-task'
  const first = { taskId, receiptId: 'first', turnId: 'native-1' }
  const oldSecond = { taskId, receiptId: 'old-second', turnId: 'native-2', turnSequence: 2 }
  const newSecond = { ...oldSecond, receiptId: 'new-second', turnId: 'native-2-replacement' }
  const third = { taskId, receiptId: 'third', turnId: 'native-3', turnSequence: 3 }
  outbox.ingestPortablePage([first, oldSecond, third], 'old')
  assert.equal(outbox.ingestPortablePage([newSecond], 'conflict'), true)
  assert.equal(outbox.portableReceiptAt(taskId, 2), oldSecond.receiptId)
  assert.equal(outbox.hasPortableReceipt(newSecond.receiptId), false)
  assert.equal(
    outbox.ingestPortablePage([newSecond], 'replacement', new Set([oldSecond.receiptId])),
    false
  )
  assert.equal(outbox.portableReceiptAt(taskId, 2), newSecond.receiptId)
  assert.equal(outbox.hasPortableReceipt(oldSecond.receiptId), false)
  outbox.removePortablePending(outbox.firstForSession(`portable:${taskId}`))
  const subsequent = outbox.firstForSession(`portable:${taskId}`)
  assert.equal(subsequent.baseSequence, 1)
  assert.equal(subsequent.cloudSequence, 2)
  assert.equal(outbox.portableReceiptAt(taskId, 3), third.receiptId)
})

test('stores only durable turn locators across a month of intensive offline use', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-sync-outbox-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'outbox.sqlite3')
  const outbox = new SqliteSyncOutbox(path)
  const turnsPerDay = 500
  const offlineDays = 31
  const total = turnsPerDay * offlineDays
  const bodyMarker = '正文不能进入outbox'.repeat(1000)

  for (let sequence = 1; sequence <= total; sequence += 1) {
    outbox.enqueue({
      transcriptId: 'month-offline-transcript',
      taskId: 'month-offline-task',
      title: 'Month offline',
      sequence,
      turnId: `month-offline-turn-${sequence}`,
      sessionId: 'month-offline-session',
      payload: {
        assistantMessage: bodyMarker,
        reasoning: bodyMarker,
      },
    })
  }

  assert.equal(outbox.count(), total)
  assert.equal(Object.hasOwn(outbox.first(), 'payload'), false)
  outbox.close()

  const databaseBytes = (await stat(path)).size
  assert.ok(databaseBytes < 16 * 1024 * 1024, `Outbox grew to ${databaseBytes} bytes`)
  assert.equal((await readFile(path)).includes(Buffer.from(bodyMarker)), false)

  const reopened = new SqliteSyncOutbox(path)
  assert.equal(reopened.count(), total)
  assert.deepEqual(reopened.first(), {
    transcriptId: 'month-offline-transcript',
    taskId: 'month-offline-task',
    title: 'Month offline',
    sequence: 1,
    turnId: 'month-offline-turn-1',
    sessionId: 'month-offline-session',
    baseSequence: 0,
    cloudSequence: 1,
  })
  reopened.close()
})

test('persists acknowledgements and advances the next local causal base', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-sync-outbox-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'outbox.sqlite3')
  const turn = {
    transcriptId: 'shared-transcript',
    taskId: 'local-task',
    title: 'Shared transcript',
    sequence: 7,
    turnId: 'stable-turn-id',
    sessionId: 'local-session',
  }
  const outbox = new SqliteSyncOutbox(path)

  outbox.enqueue(turn, 11)
  outbox.close()

  const reopened = new SqliteSyncOutbox(path)
  assert.equal(reopened.first().cloudSequence, 12)
  reopened.acknowledge(reopened.first())
  assert.equal(reopened.count(), 0)
  reopened.enqueue({ ...turn, sequence: 8, turnId: 'next-turn-id' })
  assert.equal(reopened.first().baseSequence, 12)
  assert.equal(reopened.first().cloudSequence, 13)
  reopened.close()
})

test('persists an automatic branch route for later turns across restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-sync-outbox-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'outbox.sqlite3')
  const turn = {
    transcriptId: 'shared-transcript',
    taskId: 'local-task',
    title: 'Shared transcript',
    sequence: 7,
    turnId: 'conflicting-turn',
    sessionId: 'local-session',
  }
  const outbox = new SqliteSyncOutbox(path)

  outbox.enqueue(turn, 4)
  outbox.fork(outbox.first(), 'fork-stable-id')
  outbox.close()

  const reopened = new SqliteSyncOutbox(path)
  assert.deepEqual(reopened.first(), {
    ...turn,
    transcriptId: 'fork-stable-id',
    baseSequence: 0,
    cloudSequence: 1,
    parentTranscriptId: 'shared-transcript',
    forkedAtSequence: 4,
  })
  reopened.acknowledge(reopened.first())
  reopened.enqueue({ ...turn, sequence: 8, turnId: 'next-turn' }, 99)
  assert.deepEqual(reopened.first(), {
    ...turn,
    transcriptId: 'fork-stable-id',
    sequence: 8,
    turnId: 'next-turn',
    baseSequence: 1,
    cloudSequence: 2,
    parentTranscriptId: 'shared-transcript',
    forkedAtSequence: 4,
  })
  reopened.close()
})

test('persists a corrected branch point when the cloud parent is behind', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-sync-outbox-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'outbox.sqlite3')
  const outbox = new SqliteSyncOutbox(path)
  const turn = {
    transcriptId: 'shared-transcript',
    taskId: 'local-task',
    title: 'Shared transcript',
    sequence: 16,
    turnId: 'conflicting-turn',
    sessionId: 'local-session',
  }

  outbox.enqueue(turn, 15)
  outbox.fork(outbox.first(), 'fork-stable-id', 11)
  outbox.close()

  const reopened = new SqliteSyncOutbox(path)
  assert.deepEqual(reopened.first(), {
    ...turn,
    transcriptId: 'fork-stable-id',
    baseSequence: 0,
    cloudSequence: 1,
    parentTranscriptId: 'shared-transcript',
    forkedAtSequence: 11,
  })
  reopened.close()
})

test('permanently discards one turn while later turns keep syncing', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-sync-outbox-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'outbox.sqlite3')
  const outbox = new SqliteSyncOutbox(path)

  outbox.enqueue({
    transcriptId: 'orphaned-transcript',
    taskId: 'orphaned-task',
    title: 'Orphaned',
    sequence: 1,
    turnId: 'orphaned-turn-1',
    sessionId: 'orphaned-session',
  })
  outbox.enqueue({
    transcriptId: 'orphaned-transcript',
    taskId: 'orphaned-task',
    title: 'Orphaned',
    sequence: 2,
    turnId: 'orphaned-turn-2',
    sessionId: 'orphaned-session',
  })
  outbox.enqueue({
    transcriptId: 'retained-transcript',
    taskId: 'retained-task',
    title: 'Retained',
    sequence: 1,
    turnId: 'retained-turn-1',
    sessionId: 'retained-session',
  })

  assert.deepEqual(outbox.sessionIds(), ['orphaned-session', 'retained-session'])
  const discardedTurn = outbox.firstForSession('orphaned-session')
  assert.equal(discardedTurn.turnId, 'orphaned-turn-1')
  assert.equal(outbox.hasPendingTranscript('orphaned-transcript'), true)
  assert.equal(outbox.hasPendingTranscript('missing-transcript'), false)
  const queryPlan = outbox.database
    .prepare('EXPLAIN QUERY PLAN SELECT 1 FROM pending_turns WHERE transcript_id = ? LIMIT 1')
    .get('orphaned-transcript')
  assert.match(queryPlan.detail, /pending_turns_transcript/u)
  assert.equal(outbox.discardTurn(discardedTurn), true)
  assert.equal(outbox.hasPendingTranscript('orphaned-transcript'), true)
  assert.equal(outbox.count(), 2)
  assert.deepEqual(outbox.firstForSession('orphaned-session'), {
    transcriptId: 'orphaned-transcript',
    taskId: 'orphaned-task',
    title: 'Orphaned',
    sequence: 2,
    turnId: 'orphaned-turn-2',
    sessionId: 'orphaned-session',
    baseSequence: 0,
    cloudSequence: 1,
  })

  assert.equal(
    outbox.enqueue({
      transcriptId: 'orphaned-transcript',
      taskId: 'orphaned-task',
      title: 'Replayed',
      sequence: 1,
      turnId: 'orphaned-turn-1',
      sessionId: 'orphaned-session',
    }),
    false
  )
  assert.equal(
    outbox.enqueue({
      transcriptId: 'orphaned-transcript',
      taskId: 'orphaned-task',
      title: 'Later',
      sequence: 3,
      turnId: 'orphaned-turn-3',
      sessionId: 'orphaned-session',
    }),
    true
  )
  assert.equal(outbox.count(), 3)
  outbox.close()

  const reopened = new SqliteSyncOutbox(path)
  assert.equal(
    reopened.enqueue({
      transcriptId: 'orphaned-transcript',
      taskId: 'orphaned-task',
      title: 'Replayed after restart',
      sequence: 1,
      turnId: 'orphaned-turn-1',
      sessionId: 'orphaned-session',
    }),
    false
  )
  reopened.enqueue({
    transcriptId: 'orphaned-transcript',
    taskId: 'orphaned-task',
    title: 'Later after restart',
    sequence: 4,
    turnId: 'orphaned-turn-4',
    sessionId: 'orphaned-session',
  })
  assert.equal(reopened.count(), 4)
  reopened.close()
})

test('upgrades an existing locator outbox without copying transcript bodies', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-sync-outbox-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'outbox.sqlite3')
  const legacy = new DatabaseSync(path)
  legacy.exec(`
    CREATE TABLE session_routes (
      session_id TEXT PRIMARY KEY,
      transcript_id TEXT NOT NULL,
      parent_transcript_id TEXT,
      forked_at_sequence INTEGER,
      acknowledged_sequence INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE pending_turns (
      turn_id TEXT PRIMARY KEY,
      transcript_id TEXT NOT NULL,
      local_sequence INTEGER NOT NULL,
      session_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      title TEXT NOT NULL,
      base_sequence INTEGER NOT NULL,
      cloud_sequence INTEGER NOT NULL,
      parent_transcript_id TEXT,
      forked_at_sequence INTEGER,
      created_at INTEGER NOT NULL,
      UNIQUE (session_id, local_sequence)
    );
  `)
  legacy.close()

  const outbox = new SqliteSyncOutbox(path)
  outbox.enqueue({
    transcriptId: 'transcript-1',
    taskId: 'task-1',
    title: 'Task',
    sequence: 1,
    turnId: 'turn-1',
    sessionId: 'session-1',
    executorTurnId: 'executor-turn-1',
  })

  assert.equal(outbox.first().executorTurnId, 'executor-turn-1')
  outbox.close()
})

test('bounds SQLite requests when appending and forking a sparse offline queue', t => {
  for (const size of [2, 64]) {
    const outbox = new SqliteSyncOutbox(':memory:')
    try {
      const turn = index => ({
        transcriptId: 'original',
        sessionId: 'session',
        taskId: 'task',
        sequence: index * 3,
        turnId: String(index),
      })
      outbox.enqueue(turn(0))
      for (let i = 1; i < size; i++) outbox.enqueue(turn(i))
      checkSqliteBudget(t, 'append', { reads: 3, writes: 1 }, () => outbox.enqueue(turn(size)))
      checkSqliteBudget(t, 'fork', { reads: 0, writes: 2 }, () => outbox.fork(turn(1), 'fork', 8))
      const [prefix, ...suffix] = outbox.list()
      assert.equal(prefix.transcriptId, 'original')
      assert.equal(suffix.length, size)
      for (const [index, item] of suffix.entries()) {
        assert.equal(item.turnId, String(index + 1))
        assert.equal(item.transcriptId, 'fork')
        assert.equal(item.baseSequence, index)
        assert.equal(item.cloudSequence, index + 1)
      }
    } finally {
      outbox.close()
    }
  }
})
