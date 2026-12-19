import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export class SqliteSyncOutbox {
  constructor(path) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.database = new DatabaseSync(path)
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS session_routes (
        session_id TEXT PRIMARY KEY,
        transcript_id TEXT NOT NULL,
        parent_transcript_id TEXT,
        forked_at_sequence INTEGER,
        acknowledged_sequence INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_turns (
        turn_id TEXT PRIMARY KEY,
        transcript_id TEXT NOT NULL,
        local_sequence INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        executor_turn_id TEXT,
        title TEXT NOT NULL,
        base_sequence INTEGER NOT NULL,
        cloud_sequence INTEGER NOT NULL,
        parent_transcript_id TEXT,
        forked_at_sequence INTEGER,
        created_at INTEGER NOT NULL,
        UNIQUE (session_id, local_sequence)
      );
      CREATE TABLE IF NOT EXISTS discarded_turns (
        turn_id TEXT PRIMARY KEY,
        discarded_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_turn_count (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        count INTEGER NOT NULL CHECK (count >= 0)
      ) STRICT;
      INSERT INTO pending_turn_count (id, count)
        SELECT 1, (SELECT COUNT(*) FROM pending_turns)
        WHERE NOT EXISTS (SELECT 1 FROM pending_turn_count WHERE id = 1)
        ON CONFLICT(id) DO NOTHING;
      CREATE TRIGGER IF NOT EXISTS count_pending_turn_insert
        AFTER INSERT ON pending_turns
        BEGIN UPDATE pending_turn_count SET count = count + 1 WHERE id = 1; END;
      CREATE TRIGGER IF NOT EXISTS count_pending_turn_delete
        AFTER DELETE ON pending_turns
        BEGIN UPDATE pending_turn_count SET count = count - 1 WHERE id = 1; END;
      CREATE TABLE IF NOT EXISTS prepared_portable_segments (
        turn_id TEXT PRIMARY KEY REFERENCES pending_turns(turn_id) ON DELETE CASCADE,
        format TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        bytes BLOB NOT NULL,
        encrypted_preview TEXT
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS portable_feed_checkpoint (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cursor TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS portable_feed_receipts (
        receipt_id TEXT PRIMARY KEY
      ) STRICT, WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS preserve_portable_segment_binding
        BEFORE UPDATE OF transcript_id, cloud_sequence ON pending_turns
        WHEN (NEW.transcript_id != OLD.transcript_id OR NEW.cloud_sequence != OLD.cloud_sequence)
          AND EXISTS (SELECT 1 FROM prepared_portable_segments WHERE turn_id = OLD.turn_id)
        BEGIN
          SELECT RAISE(ABORT, 'Cannot reroute a prepared portable segment');
        END;
      CREATE INDEX IF NOT EXISTS pending_turns_delivery_order
        ON pending_turns (created_at, session_id, local_sequence);
      CREATE INDEX IF NOT EXISTS pending_turns_transcript
        ON pending_turns (transcript_id);
    `)
    const preparedColumns = this.database
      .prepare('PRAGMA table_info(prepared_portable_segments)')
      .all()
    if (!preparedColumns.some(column => column.name === 'encrypted_preview')) {
      this.database.exec('ALTER TABLE prepared_portable_segments ADD COLUMN encrypted_preview TEXT')
    }
    this.database.exec('COMMIT')
    const pendingColumns = this.database
      .prepare('PRAGMA table_info(pending_turns)')
      .all()
      .map(column => column.name)
    if (!pendingColumns.includes('executor_turn_id')) {
      this.database.exec('ALTER TABLE pending_turns ADD COLUMN executor_turn_id TEXT')
    }
    this.selectRoute = this.database.prepare(`
      SELECT
        session_id,
        transcript_id,
        parent_transcript_id,
        forked_at_sequence,
        acknowledged_sequence
      FROM session_routes
      WHERE session_id = ?
    `)
    this.selectDiscardedTurn = this.database.prepare(`
      SELECT 1
      FROM discarded_turns
      WHERE turn_id = ?
    `)
    this.insertDiscardedTurn = this.database.prepare(`
      INSERT OR IGNORE INTO discarded_turns (turn_id, discarded_at)
      VALUES (?, ?)
    `)
    this.insertRoute = this.database.prepare(`
      INSERT INTO session_routes (
        session_id,
        transcript_id,
        acknowledged_sequence,
        updated_at
      ) VALUES (?, ?, ?, ?)
    `)
    this.advanceRoute = this.database.prepare(`
      UPDATE session_routes
      SET acknowledged_sequence = MAX(acknowledged_sequence, ?), updated_at = ?
      WHERE session_id = ?
    `)
    this.selectLastPending = this.database.prepare(`
      SELECT cloud_sequence
      FROM pending_turns
      WHERE session_id = ?
      ORDER BY local_sequence DESC
      LIMIT 1
    `)
    this.insert = this.database.prepare(`
      INSERT OR IGNORE INTO pending_turns (
        turn_id,
        transcript_id,
        local_sequence,
        session_id,
        task_id,
        executor_turn_id,
        title,
        base_sequence,
        cloud_sequence,
        parent_transcript_id,
        forked_at_sequence,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    this.selectFirst = this.database.prepare(`
      SELECT
        turn_id,
        transcript_id,
        local_sequence,
        session_id,
        task_id,
        executor_turn_id,
        title,
        base_sequence,
        cloud_sequence,
        parent_transcript_id,
        forked_at_sequence
      FROM pending_turns
      ORDER BY created_at, session_id, local_sequence
      LIMIT 1
    `)
    this.selectSessions = this.database.prepare(`
      SELECT session_id
      FROM pending_turns
      GROUP BY session_id
      ORDER BY MIN(created_at), session_id
    `)
    const deliveryBatchSql = where => `
      SELECT created_at AS createdAt, session_id AS sessionId, local_sequence AS sequence
      FROM pending_turns
      ${where}
      ORDER BY created_at, session_id, local_sequence
      LIMIT 16
    `
    this.selectFirstDeliveryBatch = this.database.prepare(deliveryBatchSql(''))
    this.selectNextDeliveryBatch = this.database.prepare(
      deliveryBatchSql('WHERE (created_at, session_id, local_sequence) > (?, ?, ?)')
    )
    this.selectSessionFirst = this.database.prepare(`
      SELECT
        turn_id,
        transcript_id,
        local_sequence,
        session_id,
        task_id,
        executor_turn_id,
        title,
        base_sequence,
        cloud_sequence,
        parent_transcript_id,
        forked_at_sequence
      FROM pending_turns
      WHERE session_id = ?
      ORDER BY local_sequence
      LIMIT 1
    `)
    this.selectTranscriptPending = this.database.prepare(`
      SELECT 1
      FROM pending_turns
      WHERE transcript_id = ?
      LIMIT 1
    `)
    this.updateForkRoute = this.database.prepare(`
      UPDATE session_routes
      SET
        transcript_id = ?,
        parent_transcript_id = ?,
        forked_at_sequence = ?,
        acknowledged_sequence = 0,
        updated_at = ?
      WHERE session_id = ?
    `)
    this.updateForkTurns = this.database.prepare(`
      UPDATE pending_turns
      SET transcript_id = ?, base_sequence = suffix.rank - 1, cloud_sequence = suffix.rank,
          parent_transcript_id = ?, forked_at_sequence = ?
      FROM (
        SELECT turn_id, ROW_NUMBER() OVER (ORDER BY local_sequence) AS rank
        FROM pending_turns
        WHERE session_id = ? AND local_sequence >= (
          SELECT local_sequence FROM pending_turns WHERE session_id = ? AND turn_id = ?
        )
      ) AS suffix
      WHERE pending_turns.turn_id = suffix.turn_id
    `)
    this.remove = this.database.prepare('DELETE FROM pending_turns WHERE turn_id = ?')
    this.selectPreparedPortableSegment = this.database.prepare(`
      SELECT segment.format, segment.sha256, segment.bytes, segment.encrypted_preview AS encryptedPreview
      FROM prepared_portable_segments AS segment
      JOIN pending_turns AS pending USING (turn_id)
      WHERE segment.turn_id = ? AND pending.transcript_id = ? AND pending.cloud_sequence = ?
    `)
    this.selectPortableCursor = this.database.prepare(
      'SELECT cursor FROM portable_feed_checkpoint WHERE id = 1'
    )
    this.updatePortableCursor = this.database.prepare(`
      INSERT INTO portable_feed_checkpoint (id, cursor) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET cursor = excluded.cursor
    `)
    this.insertPortableReceipt = this.database.prepare(`
      INSERT INTO portable_feed_receipts (receipt_id) VALUES (?) ON CONFLICT DO NOTHING
    `)
    this.selectPortableReceipt = this.database.prepare(
      'SELECT 1 FROM portable_feed_receipts WHERE receipt_id = ?'
    )
    this.selectPortableSlot = this.database.prepare(
      'SELECT turn_id FROM pending_turns WHERE session_id = ? AND local_sequence = ?'
    )
    this.deletePortableReceipt = this.database.prepare(
      'DELETE FROM portable_feed_receipts WHERE receipt_id = ?'
    )
    this.insertPreparedPortableSegment = this.database.prepare(`
      INSERT INTO prepared_portable_segments (turn_id, format, sha256, bytes, encrypted_preview)
      SELECT turn_id, ?, ?, ?, ? FROM pending_turns
      WHERE turn_id = ? AND transcript_id = ? AND cloud_sequence = ?
      ON CONFLICT(turn_id) DO NOTHING
    `)
    this.rebaseAfterDiscard = this.database.prepare(`
      UPDATE pending_turns
      SET
        base_sequence = base_sequence - 1,
        cloud_sequence = cloud_sequence - 1
      WHERE session_id = ? AND local_sequence > ?
    `)
    this.selectCount = this.database.prepare('SELECT count FROM pending_turn_count WHERE id = 1')
    this.selectAll = this.database.prepare(`
      SELECT
        turn_id,
        transcript_id,
        local_sequence,
        session_id,
        task_id,
        executor_turn_id,
        title,
        base_sequence,
        cloud_sequence,
        parent_transcript_id,
        forked_at_sequence
      FROM pending_turns
      ORDER BY created_at, session_id, local_sequence
    `)
  }

  target(turn) {
    return rowToRoute(this.selectRoute.get(turn.sessionId))?.transcriptId ?? turn.transcriptId
  }

  enqueue(turn, knownSequence = 0) {
    if (this.selectDiscardedTurn.get(turn.turnId)) return false
    let route = rowToRoute(this.selectRoute.get(turn.sessionId))
    if (!route) {
      this.insertRoute.run(turn.sessionId, turn.transcriptId, knownSequence, Date.now())
      route = { transcriptId: turn.transcriptId, acknowledgedSequence: knownSequence }
    } else if (
      route.transcriptId === turn.transcriptId &&
      knownSequence > route.acknowledgedSequence
    ) {
      this.advanceRoute.run(knownSequence, Date.now(), turn.sessionId)
      route.acknowledgedSequence = knownSequence
    }
    const last = this.selectLastPending.get(turn.sessionId)
    const baseSequence = last ? last.cloud_sequence : route.acknowledgedSequence
    this.insert.run(
      turn.turnId,
      route.transcriptId,
      turn.sequence,
      turn.sessionId,
      turn.taskId,
      turn.executorTurnId ?? null,
      turn.title || '',
      baseSequence,
      baseSequence + 1,
      route.parentTranscriptId ?? null,
      route.forkedAtSequence ?? null,
      Date.now()
    )
    return true
  }

  first() {
    return rowToTurn(this.selectFirst.get())
  }

  sessionIds() {
    return this.selectSessions.all().map(row => row.session_id)
  }

  deliveryBatch(cursor) {
    return cursor
      ? this.selectNextDeliveryBatch.all(cursor.createdAt, cursor.sessionId, cursor.sequence)
      : this.selectFirstDeliveryBatch.all()
  }

  firstForSession(sessionId) {
    return rowToTurn(this.selectSessionFirst.get(sessionId))
  }

  hasPendingTranscript(transcriptId) {
    return Boolean(this.selectTranscriptPending.get(transcriptId))
  }

  portableCursor() {
    return JSON.parse(this.selectPortableCursor.get()?.cursor ?? 'null')
  }

  hasPortableReceipt(turnId) {
    return Boolean(this.selectPortableReceipt.get(turnId))
  }

  removePortablePending(turn) {
    this.transaction(() => this.removeRevokedPortableReceipt(turn.turnId))
  }

  removeRevokedPortableReceipt(receiptId) {
    if (this.remove.run(receiptId).changes) this.deletePortableReceipt.run(receiptId)
  }

  portableReceiptAt(taskId, turnSequence = 1) {
    return this.selectPortableSlot.get(`portable:${taskId}`, turnSequence)?.turn_id ?? null
  }

  ingestPortablePage(items, cursor, revokedReceipts = new Set()) {
    let conflictingSlot = false
    this.transaction(() => {
      for (const { receiptId, taskId, turnId, turnSequence = 1 } of items) {
        if (
          typeof receiptId !== 'string' ||
          !receiptId ||
          typeof taskId !== 'string' ||
          !taskId ||
          typeof turnId !== 'string' ||
          !turnId ||
          !Number.isSafeInteger(turnSequence) ||
          turnSequence < 1
        ) {
          throw new Error('Portable history feed returned an invalid receipt')
        }
        if (this.hasPortableReceipt(receiptId)) continue
        const occupiedBy = this.portableReceiptAt(taskId, turnSequence)
        if (occupiedBy) {
          if (!revokedReceipts.has(occupiedBy)) {
            conflictingSlot = true
            continue
          }
          this.removeRevokedPortableReceipt(occupiedBy)
        }
        this.insert.run(
          receiptId,
          taskId,
          turnSequence,
          `portable:${taskId}`,
          taskId,
          turnId,
          '',
          turnSequence - 1,
          turnSequence,
          null,
          null,
          Date.now()
        )
        this.insertPortableReceipt.run(receiptId)
      }
      this.updatePortableCursor.run(JSON.stringify(cursor))
    })
    return conflictingSlot
  }

  preparedPortableSegment(turn) {
    const segment = this.selectPreparedPortableSegment.get(
      turn.turnId,
      turn.transcriptId,
      turn.cloudSequence
    )
    if (!segment) return null
    return {
      ...segment,
      turnId: turn.turnId,
      transcriptId: turn.transcriptId,
      sequence: turn.cloudSequence,
      sizeBytes: segment.bytes.byteLength,
    }
  }

  savePortableSegment(turn, segment) {
    if (
      turn.turnId !== segment.turnId ||
      turn.transcriptId !== segment.transcriptId ||
      turn.cloudSequence !== segment.sequence
    ) {
      throw new Error('Portable segment does not match the pending turn')
    }
    this.insertPreparedPortableSegment.run(
      segment.format,
      segment.sha256,
      segment.bytes,
      segment.encryptedPreview ?? null,
      turn.turnId,
      turn.transcriptId,
      turn.cloudSequence
    )
    const prepared = this.preparedPortableSegment(turn)
    if (!prepared) throw new Error('Pending portable turn is unavailable')
    return prepared
  }

  fork(turn, transcriptId, forkedAtSequence = turn.baseSequence) {
    this.transaction(() => {
      const { changes } = this.updateForkTurns.run(
        transcriptId,
        turn.transcriptId,
        forkedAtSequence,
        turn.sessionId,
        turn.sessionId,
        turn.turnId
      )
      if (!changes) throw new Error(`Pending transcript turn is unavailable: ${turn.turnId}`)
      this.updateForkRoute.run(
        transcriptId,
        turn.transcriptId,
        forkedAtSequence,
        Date.now(),
        turn.sessionId
      )
    })
  }

  acknowledge(turn) {
    this.transaction(() => {
      this.advanceRoute.run(turn.cloudSequence, Date.now(), turn.sessionId)
      this.remove.run(turn.turnId)
    })
  }

  discardTurn(turn) {
    let discarded = false
    this.transaction(() => {
      this.insertDiscardedTurn.run(turn.turnId, Date.now())
      discarded = Boolean(this.remove.run(turn.turnId).changes)
      if (discarded) this.rebaseAfterDiscard.run(turn.sessionId, turn.sequence)
    })
    return discarded
  }

  count() {
    return Number(this.selectCount.get().count)
  }

  list() {
    return this.selectAll.all().map(rowToTurn)
  }

  close() {
    this.database.close()
  }

  transaction(action) {
    this.database.exec('BEGIN IMMEDIATE')
    try {
      action()
      this.database.exec('COMMIT')
    } catch (error) {
      this.database.exec('ROLLBACK')
      throw error
    }
  }
}

export class MemorySyncOutbox {
  constructor(turns = []) {
    this.turns = turns.map(turn => locator(turn, turn.baseSequence ?? 0))
    this.routes = new Map()
    this.discardedTurns = new Set()
    for (const turn of this.turns) {
      this.routes.set(turn.sessionId, {
        transcriptId: turn.transcriptId,
        parentTranscriptId: turn.parentTranscriptId,
        forkedAtSequence: turn.forkedAtSequence,
        acknowledgedSequence: turn.baseSequence,
      })
    }
  }

  target(turn) {
    return this.routes.get(turn.sessionId)?.transcriptId ?? turn.transcriptId
  }

  enqueue(turn, knownSequence = 0) {
    if (this.discardedTurns.has(turn.turnId)) return false
    if (this.turns.some(item => item.turnId === turn.turnId)) return
    let route = this.routes.get(turn.sessionId)
    if (!route) {
      route = {
        transcriptId: turn.transcriptId,
        acknowledgedSequence: knownSequence,
      }
      this.routes.set(turn.sessionId, route)
    } else if (route.transcriptId === turn.transcriptId) {
      route.acknowledgedSequence = Math.max(route.acknowledgedSequence, knownSequence)
    }
    const last = this.turns
      .filter(item => item.sessionId === turn.sessionId)
      .sort((left, right) => right.sequence - left.sequence)[0]
    const baseSequence = last?.cloudSequence ?? route.acknowledgedSequence
    this.turns.push({
      ...locator(turn, baseSequence),
      transcriptId: route.transcriptId,
      ...(route.parentTranscriptId
        ? {
            parentTranscriptId: route.parentTranscriptId,
            forkedAtSequence: route.forkedAtSequence,
          }
        : {}),
    })
    return true
  }

  first() {
    return this.turns[0] ? structuredClone(this.turns[0]) : null
  }

  sessionIds() {
    return [...new Set(this.turns.map(turn => turn.sessionId))]
  }

  firstForSession(sessionId) {
    const turn = this.turns
      .filter(item => item.sessionId === sessionId)
      .sort((left, right) => left.sequence - right.sequence)[0]
    return turn ? structuredClone(turn) : null
  }

  hasPendingTranscript(transcriptId) {
    return this.turns.some(turn => turn.transcriptId === transcriptId)
  }

  fork(turn, transcriptId, forkedAtSequence = turn.baseSequence) {
    const sessionTurns = this.turns
      .filter(item => item.sessionId === turn.sessionId)
      .sort((left, right) => left.sequence - right.sequence)
    const start = sessionTurns.findIndex(item => item.turnId === turn.turnId)
    if (start < 0) throw new Error(`Pending transcript turn is unavailable: ${turn.turnId}`)
    this.routes.set(turn.sessionId, {
      transcriptId,
      parentTranscriptId: turn.transcriptId,
      forkedAtSequence,
      acknowledgedSequence: 0,
    })
    for (const [index, item] of sessionTurns.slice(start).entries()) {
      Object.assign(item, {
        transcriptId,
        baseSequence: index,
        cloudSequence: index + 1,
        parentTranscriptId: turn.transcriptId,
        forkedAtSequence,
      })
    }
  }

  acknowledge(turn) {
    const route = this.routes.get(turn.sessionId)
    if (route) route.acknowledgedSequence = Math.max(route.acknowledgedSequence, turn.cloudSequence)
    const index = this.turns.findIndex(item => item.turnId === turn.turnId)
    if (index >= 0) this.turns.splice(index, 1)
  }

  discardTurn(turn) {
    this.discardedTurns.add(turn.turnId)
    const index = this.turns.findIndex(item => item.turnId === turn.turnId)
    if (index < 0) return false
    this.turns.splice(index, 1)
    for (const item of this.turns) {
      if (item.sessionId !== turn.sessionId || item.sequence <= turn.sequence) continue
      item.baseSequence -= 1
      item.cloudSequence -= 1
    }
    return true
  }

  count() {
    return this.turns.length
  }

  list() {
    return structuredClone(this.turns)
  }

  close() {}
}

function rowToTurn(row) {
  if (!row) return null
  return {
    turnId: row.turn_id,
    transcriptId: row.transcript_id,
    sequence: row.local_sequence,
    sessionId: row.session_id,
    taskId: row.task_id,
    title: row.title,
    baseSequence: row.base_sequence,
    cloudSequence: row.cloud_sequence,
    ...(row.executor_turn_id ? { executorTurnId: row.executor_turn_id } : {}),
    ...(row.parent_transcript_id
      ? {
          parentTranscriptId: row.parent_transcript_id,
          forkedAtSequence: row.forked_at_sequence,
        }
      : {}),
  }
}

function rowToRoute(row) {
  if (!row) return null
  return {
    sessionId: row.session_id,
    transcriptId: row.transcript_id,
    parentTranscriptId: row.parent_transcript_id,
    forkedAtSequence: row.forked_at_sequence,
    acknowledgedSequence: row.acknowledged_sequence,
  }
}

function locator(turn, baseSequence) {
  return {
    turnId: turn.turnId,
    transcriptId: turn.transcriptId,
    sequence: turn.sequence,
    sessionId: turn.sessionId,
    taskId: turn.taskId,
    title: turn.title || '',
    baseSequence,
    cloudSequence: baseSequence + 1,
    ...(turn.executorTurnId ? { executorTurnId: turn.executorTurnId } : {}),
    ...(turn.parentTranscriptId
      ? {
          parentTranscriptId: turn.parentTranscriptId,
          forkedAtSequence: turn.forkedAtSequence,
        }
      : {}),
  }
}
