import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { requestExecutor } from './executor-rpc.mjs'
import { findRuntimeWorkTask } from './runtime-task-evidence.mjs'

function isIndexed(codexSqliteHome, threadId) {
  const database = new DatabaseSync(join(codexSqliteHome, 'state_5.sqlite'), { readOnly: true })
  try {
    return Boolean(database.prepare('SELECT 1 FROM threads WHERE id = ?').get(threadId))
  } finally {
    database.close()
  }
}

export async function verifyHandoffArchive(
  control,
  { taskId, threadId, codexSqliteHome, timeoutMs }
) {
  const runtimeBurst = Symbol()
  const rpc = (method, params) =>
    requestExecutor(control, method, params, timeoutMs, { runtimeBurst })
  const history = await rpc('runtime.tasks.handoff.segments', { taskId })
  assert.equal(history.taskId, taskId)
  assert.deepEqual(
    history.segments.map(segment => segment.runtime),
    ['claude_code', 'codex', 'claude_code']
  )
  assert.equal(history.segments[1].nativeSessionId, threadId)
  assert.equal((await rpc('runtime.tasks.archive', { taskId })).accepted, true)
  assert.ok(isIndexed(codexSqliteHome, threadId), 'Archiving must retain the frozen Codex thread')

  await deleteArchivedHandoff(control, rpc, taskId, timeoutMs)
  // A task tombstone can hide a surviving thread even when the catalog appears empty.
  assert.equal(
    isIndexed(codexSqliteHome, threadId),
    false,
    'The frozen Codex thread survived deletion'
  )
  const catalog = await rpc('runtime.tasks.list', {})
  assert.equal(catalog.coverage.authorized_index_complete, true)
  assert.equal(findRuntimeWorkTask(catalog, taskId), undefined)
  assert.equal(findRuntimeWorkTask(catalog, threadId), undefined)
}

export async function deleteArchivedHandoff(control, rpc, taskId, timeoutMs) {
  const taskIds = [taskId]
  await control.command('startRuntimeCleanupRecorder', 'body', {
    value: JSON.stringify({ taskIds }),
  })
  const deleted = await rpc('runtime.archived_conversations.delete', { taskId })
  assert.equal(deleted.accepted, true)
  assert.equal(deleted.deleted, true)
  const cleanup = JSON.parse(
    await control.command('waitForRuntimeCleanupEvents', 'body', {
      value: JSON.stringify({ taskIds, timeoutMs }),
      timeoutMs,
    })
  )
  assert.deepEqual(cleanup.cleanupByTaskId[taskId].errors, [])
}
