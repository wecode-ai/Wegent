import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { gzipSync } from 'node:zlib'
import { waitForValue } from './wait.mjs'

const DAY = 86400

async function seedTransferSnapshots(executorHome, threadId) {
  const address = value => createHash('sha256').update(value).digest('hex')
  const scope = address(JSON.stringify([threadId, threadId]))
  const oldPage = gzipSync(JSON.stringify({ turns: [] }))
  const freshTransfer = gzipSync(
    JSON.stringify({ transcript: { messages: [] }, references: [], strings: [] })
  )
  const old = `${address(oldPage)}.native.gz`
  const fresh = `${address(freshTransfer)}.gz`
  const unrelated = 'unrelated.gz'
  const at = Date.now() / 1000 - DAY * 2
  const snapshots = []
  for (const root of ['data', 'runtime-work']) {
    const transfers = join(executorHome, root, 'transcript-transfers')
    const directory = join(transfers, scope)
    await mkdir(transfers, { recursive: true })
    // Maintenance removes empty scopes. Publish the complete set under its address in one rename.
    const staging = await mkdtemp(join(transfers, '.retention-'))
    try {
      await writeFile(join(staging, old), oldPage)
      await writeFile(join(staging, fresh), freshTransfer)
      await writeFile(join(staging, unrelated), oldPage)
      await utimes(join(staging, old), at, at)
      await utimes(join(staging, unrelated), at, at)
      await rename(staging, directory)
    } catch (error) {
      await rm(staging, { recursive: true, force: true })
      throw error
    }
    snapshots.push({
      old: join(directory, old),
      fresh: join(directory, fresh),
      unrelated: join(directory, unrelated),
    })
  }
  return snapshots
}

// Seed the historical on-disk format in the isolated running Codex home.
export async function seedHistoryRetention(executorHome, sqliteHome, parent) {
  const db = new DatabaseSync(join(sqliteHome, 'state_5.sqlite'))
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    const row = db.prepare('SELECT * FROM threads WHERE id = ?').get(parent)
    assert.ok(row, 'The native parent must be indexed before seeding retention history')
    const template = JSON.parse((await readFile(row.rollout_path, 'utf8')).split('\n', 1)[0])
    const seed = async (parentId, days, completed) => {
      const id = randomUUID()
      const turnId = randomUUID()
      const at = Math.floor(Date.now() / 1000) - days * DAY
      const timestamp = new Date(at * 1000).toISOString()
      const stamp = timestamp.slice(0, 19).replaceAll(':', '-')
      const path = join(
        executorHome,
        'codex',
        'sessions',
        ...stamp.slice(0, 10).split('-'),
        `rollout-${stamp}-${id}.jsonl`
      )
      const source = { subagent: { other: 'guardian' } }
      const meta = {
        ...template.payload,
        id,
        session_id: parentId ?? id,
        parent_thread_id: parentId,
        timestamp,
        history_mode: 'paginated',
        source,
        thread_source: 'guardian_review',
      }
      const events = [
        { type: 'session_meta', payload: meta },
        { type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } },
        {
          type: 'event_msg',
          payload: {
            type: 'user_message',
            message: 'review',
            images: [],
            local_images: [],
            text_elements: [],
          },
        },
      ]
      if (completed)
        events.push({ type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId } })
      await mkdir(dirname(path), { recursive: true })
      await writeFile(
        path,
        events
          .map((event, ordinal) => JSON.stringify({ timestamp, ordinal, ...event }))
          .join('\n') + '\n'
      )
      await utimes(path, at, at)
      db.prepare(
        `INSERT INTO threads (id,rollout_path,created_at,updated_at,source,thread_source,
        model_provider,cwd,title,sandbox_policy,approval_mode,history_mode)
        VALUES(?,?,?,?,?,'guardian_review',?,?,?,?,?,'paginated')`
      ).run(
        id,
        path,
        at,
        at,
        JSON.stringify(source),
        row.model_provider,
        row.cwd,
        'Guardian',
        row.sandbox_policy,
        row.approval_mode
      )
      return { id, path }
    }
    const linked = await seed(parent, 0, true)
    const expired = await seed(null, 31, true)
    const recent = await seed(null, 29, true)
    const unfinished = await seed(null, 31, false)
    const orphan = randomUUID()
    const projected = randomUUID()
    const bound = randomUUID()
    const active = randomUUID()
    const materialized = randomUUID()
    const oldHome = join(executorHome, 'previous-codex-home', 'archived_sessions')
    await mkdir(oldHome, { recursive: true })
    const plain = join(oldHome, `rollout-2025-01-01T00-00-00-${materialized}.jsonl`)
    await writeFile(
      plain,
      JSON.stringify({ ...template, payload: { ...template.payload, id: materialized } }) + '\n'
    )
    await writeFile(join(executorHome, 'codex', 'sessions', 'diagnostics.jsonl'), '{}\n')
    db.prepare('ATTACH DATABASE ? AS history').run(join(sqliteHome, 'thread_history_1.sqlite'))
    db.prepare('ATTACH DATABASE ? AS tasks').run(join(executorHome, 'data', 'tasks.sqlite'))
    db.exec('BEGIN IMMEDIATE')
    try {
      const insert = db.prepare(`INSERT INTO threads
        (id, rollout_path, archived, created_at, updated_at, source, model_provider, cwd,
         title, sandbox_policy, approval_mode, first_user_message, preview)
        SELECT ?, ?, ?, created_at, updated_at, source, model_provider, cwd, title,
               sandbox_policy, approval_mode, 'first message', 'preview' FROM threads WHERE id=?`)
      for (const id of [orphan, projected, bound, active]) {
        insert.run(
          id,
          join(executorHome, 'codex', 'archived_sessions', `missing-${id}.jsonl`),
          Number(id !== active),
          parent
        )
      }
      insert.run(materialized, plain + '.zst', 1, parent)
      db.prepare(
        `INSERT INTO history.thread_history_projection_state
        (thread_id, next_rollout_byte_offset, next_rollout_ordinal)
        VALUES (?, 128, 1)`
      ).run(projected)
      db.prepare(
        `INSERT INTO tasks.loop_items
        (id, resource_type, task_id, created_at, updated_at)
        VALUES (?, 'task_binding', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
      ).run(randomUUID(), bound)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    const indexed = id => Boolean(db.prepare('SELECT 1 FROM threads WHERE id=?').get(id))
    // Use the new Guardian's own scope so publishing cannot replace the live parent's snapshots.
    const snapshots = await seedTransferSnapshots(executorHome, linked.id)
    const exists = item =>
      existsSync(item.path) || db.prepare('SELECT 1 FROM threads WHERE id=?').get(item.id)
    return {
      async verifyExpired() {
        await waitForValue(
          () =>
            !indexed(orphan) && !exists(expired) && snapshots.every(({ old }) => !existsSync(old)),
          Boolean,
          'The empty archive, expired Guardian and both expired snapshots must be collected',
          20000
        )
        for (const id of [projected, bound, active, materialized]) assert.ok(indexed(id), id)
        for (const item of [linked, recent, unfinished]) assert.ok(existsSync(item.path))
        for (const { fresh, unrelated } of snapshots) {
          assert.ok(existsSync(fresh), 'Fresh transfer snapshot must survive')
          assert.ok(existsSync(unrelated), 'Unrelated gzip file must survive')
        }
      },
      async verifyDeleted() {
        try {
          await waitForValue(
            () => !exists(linked),
            Boolean,
            'Deleting the parent must collect its Guardian',
            20000
          )
          for (const item of [recent, unfinished]) assert.ok(existsSync(item.path))
        } finally {
          db.close()
        }
      },
    }
  } catch (error) {
    db.close()
    throw error
  }
}
