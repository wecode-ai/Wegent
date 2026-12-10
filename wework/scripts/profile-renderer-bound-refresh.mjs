import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createReadStream, watch } from 'node:fs'
import { stat } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// The incident database contained 2,633 Issue rows across projects. The measured
// board stays the same size so listing it does not measure a larger RPC response.
const incidentIssueCount = 2633

export async function seedIssueHistory(rpc, executorHome) {
  const project = await rpc('projects.create', { name: 'Bound refresh history' })
  const db = new DatabaseSync(join(executorHome, 'data', 'tasks.sqlite'))
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE')
    const countIssues = db.prepare(
      "SELECT count(*) AS n FROM loop_items WHERE resource_type = 'task'"
    )
    const historyCount = incidentIssueCount - countIssues.get().n
    assert.ok(historyCount > 0, 'Expected an isolated profile database')
    db.prepare(
      `
      WITH RECURSIVE seq(n) AS (
        VALUES (1) UNION ALL SELECT n + 1 FROM seq WHERE n < ?
      )
      INSERT INTO loop_items
        (id, resource_type, cloud_project_id, title, sequence_number, status,
         metadata, created_at, updated_at, completed_at)
      SELECT project_key || '-' || n, 'task', id, 'Completed issue ' || n, n,
             'completed', '{}', created_at, updated_at, updated_at
      FROM loop_items CROSS JOIN seq WHERE id = ?
    `
    ).run(historyCount, project.id)
    db.prepare('UPDATE loop_items SET next_item_number = ? WHERE id = ?').run(
      historyCount + 1,
      project.id
    )
    const count = countIssues.get().n
    assert.equal(count, incidentIssueCount)
    db.exec('COMMIT')
    return count
  } finally {
    db.close()
  }
}

function taskStoreSqliteProfiles(contents) {
  return new Map(
    [
      ...contents.matchAll(
        /app IPC local Issue SQLite profile request_id=(\S+) method=\S+ sqlite_statements=(\d+) sqlite_vm_steps=(\d+)(?=\r?\n)/g
      ),
    ].map(([, requestId, statements, vmSteps]) => [
      requestId,
      { statements: Number(statements), vmSteps: Number(vmSteps) },
    ])
  )
}

/** RPC completion can precede the asynchronous process-output writer. Wait for the
 * actual profile records outside the measured workload. */
export async function readTaskStoreSqliteEvents(executorLog, start, requestIds, timeoutMs = 5000) {
  let changed = false
  let wake
  let failure
  const pending = new Set(requestIds)
  const decoder = new StringDecoder('utf8')
  const chunks = []
  let cursor = start
  let partialLine = ''
  const watcher = watch(executorLog, () => {
    changed = true
    wake?.()
  })
  const fail = error => {
    failure = error
    wake?.()
  }
  watcher.on('error', fail)
  const timeout = setTimeout(() => {
    fail(new Error('Timed out waiting for SQLite profiles: ' + [...pending].join(', ')))
  }, timeoutMs)
  try {
    while (!failure) {
      changed = false
      for await (const chunk of createReadStream(executorLog, { start: cursor })) {
        cursor += chunk.length
        const decoded = decoder.write(chunk)
        chunks.push(decoded)
        const lastNewline = decoded.lastIndexOf('\n')
        if (lastNewline === -1) {
          partialLine += decoded
          continue
        }
        const completed = partialLine + decoded.slice(0, lastNewline + 1)
        partialLine = decoded.slice(lastNewline + 1)
        for (const requestId of taskStoreSqliteProfiles(completed).keys()) pending.delete(requestId)
      }
      if (!pending.size) return chunks.join('') + decoder.end()
      if (!changed && !failure)
        await new Promise(resolve => {
          wake = resolve
        })
      wake = undefined
    }
    throw failure
  } finally {
    clearTimeout(timeout)
    watcher.close()
  }
}

export function summarizeTaskStoreSqlite(contents, requestIds) {
  const profiles = taskStoreSqliteProfiles(contents)
  const work = requestIds.map(requestId => {
    assert.ok(profiles.has(requestId), `Missing SQLite profile for ${requestId}`)
    return profiles.get(requestId)
  })
  return {
    total: work.reduce((sum, request) => sum + request.statements, 0),
    maxPerRequest: Math.max(...work.map(request => request.statements)),
    vmSteps: work.reduce((sum, request) => sum + request.vmSteps, 0),
  }
}

export async function measureBoundRefresh(rpc, projectId, taskIds, issueIds, executorLog) {
  const { size: start } = await stat(executorLog)
  const requestId = `desktop-e2e-todos.list-${randomUUID()}`
  const rows = await rpc('todos.list', { project_id: projectId }, requestId)
  const runningIssues = new Set(rows.filter(row => row.status === 'in_progress').map(row => row.id))
  assert.ok(
    issueIds.every(id => runningIssues.has(id)),
    'Refresh did not return the running bound Issues'
  )
  const events = await readTaskStoreSqliteEvents(executorLog, start, [requestId])
  const { total: taskStoreSqliteStatements, vmSteps: taskStoreSqliteVmSteps } =
    summarizeTaskStoreSqlite(events, [requestId])
  assert.ok(taskStoreSqliteVmSteps > 0, 'Refresh must execute SQLite instructions')
  const batchPattern =
    /bound task status observation batch request_id=(\S+) sqlite_statements=(\d+) sqlite_vm_steps=(\d+) running_task_ids=(\S*)/g
  const batches = [...events.matchAll(batchPattern)].filter(([, batchId]) => batchId === requestId)
  if (batches.length) {
    const [, , statements, vmSteps, runningIds] = batches[0]
    const ids = new Set(runningIds.split(','))
    assert.equal(batches.length, 1, 'Expected one measured binding status batch')
    assert.ok(
      taskIds.every(taskId => ids.has(taskId)),
      'Batch must reconcile every running binding'
    )
    return {
      taskStoreSqliteStatements,
      taskStoreSqliteVmSteps,
      runningBindings: taskIds.length,
      sqliteStatements: Number(statements),
      batchSqliteVmSteps: Number(vmSteps),
    }
  }

  const probePattern =
    /bound task status observation probe request_id=(\S+) sqlite_statements=(\d+) sqlite_vm_steps=(\d+)/g
  const pattern =
    /bound task status lookup request_id=(\S+) task_id=(\S+) execution_status=(\S+) sqlite_vm_steps=(\d+)/g
  const byTask = new Map()
  let sqliteStatements = 0
  let probeSqliteVmSteps = 0
  for (const [, probeId, statementCount, steps] of events.matchAll(probePattern)) {
    if (probeId !== requestId) continue
    sqliteStatements += Number(statementCount)
    probeSqliteVmSteps += Number(steps)
  }
  for (const [, lookupId, taskId, executionStatus, steps] of events.matchAll(pattern)) {
    if (lookupId !== requestId) continue
    sqliteStatements++
    if (executionStatus === 'running' && taskIds.includes(taskId)) {
      byTask.set(taskId, Math.max(byTask.get(taskId) ?? 0, Number(steps)))
    }
  }
  assert.equal(byTask.size, taskIds.length, 'Refresh must reconcile every running task binding')
  return {
    taskStoreSqliteStatements,
    taskStoreSqliteVmSteps,
    runningBindings: byTask.size,
    sqliteStatements,
    maxSqliteVmSteps: Math.max(...byTask.values()),
    batchSqliteVmSteps: probeSqliteVmSteps,
  }
}
