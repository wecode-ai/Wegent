import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { waitForValue } from './collaboration-cloud-story-checks.mjs'
import { requestExecutor } from './executor-rpc.mjs'

function seedMigratedInventory(executorHome, tasks) {
  const databasePath = join(executorHome, 'data', 'tasks.sqlite')
  if (!statSync(databasePath, { throwIfNoEntry: false })) return false
  const database = new DatabaseSync(databasePath)
  try {
    if (
      !database
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runtime_work_import'"
        )
        .get()
    )
      return false
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE')
    assert.equal(
      database.prepare('SELECT 1 FROM runtime_work_tasks LIMIT 1').get(),
      undefined,
      'The pending inventory fixture must be isolated'
    )
    // The running Executor reads the affected task IDs from the generation journal.
    const marker = database
      .prepare(
        'UPDATE runtime_work_import SET generation = generation + 1 WHERE version = 1 RETURNING generation'
      )
      .get()
    assert.ok(marker, 'The owning Executor has an incomplete runtime-work migration')
    const insert = database.prepare(
      'INSERT INTO runtime_work_tasks (task_id, metadata) VALUES (?, ?)'
    )
    for (const [id, task] of Object.entries(tasks))
      insert.run(id, Buffer.from(JSON.stringify(task)))
    database
      .prepare(
        'INSERT INTO runtime_work_changes (generation, task_ids, metadata_changed) VALUES (?, ?, 0)'
      )
      .run(marker.generation, Buffer.from(JSON.stringify(Object.keys(tasks))))
    database.exec('COMMIT')
    return true
  } finally {
    database.close()
  }
}

async function seedLegacyInventory(executorHome, tasks) {
  const runtimeWork = join(executorHome, 'runtime-work')
  const indexPath = join(runtimeWork, 'index.json')
  await mkdir(runtimeWork, { recursive: true })
  const index = await readFile(indexPath, 'utf8').then(JSON.parse, error => {
    if (error.code !== 'ENOENT') throw error
    return { version: 1 }
  })
  assert.deepEqual(
    Object.keys(index.tasks ?? {}),
    [],
    'The pending inventory fixture must be isolated'
  )
  const temporaryIndex = join(runtimeWork, 'pending-inventory-fixture.json')
  await writeFile(temporaryIndex, JSON.stringify({ ...index, tasks }))
  await rename(temporaryIndex, indexPath)
}

export async function verifyPendingInventoryProjection(control, { executorHome, resultDir }) {
  const workspacePath = join(executorHome, 'pending-inventory-workspace')
  await mkdir(workspacePath, { recursive: true })
  const entries = [
    ['inventory-ordinary', null, false],
    ['inventory-waiting', 'waitingForUserInput', false],
    ['inventory-reply', 'awaitingUserReply', false],
    ['inventory-archived', 'awaitingUserReply', true],
    ['inventory-ephemeral', 'awaitingUserReply', false, true],
  ]
  const tasks = Object.fromEntries(
    entries.map(([id, status, archived, ephemeral = false]) => [
      id,
      {
        local_task_id: id,
        title: id,
        workspace_path: workspacePath,
        runtime: 'codex',
        archived,
        ephemeral,
        interaction_status: status,
      },
    ])
  )
  if (!seedMigratedInventory(executorHome, tasks)) await seedLegacyInventory(executorHome, tasks)

  const logPath = join(resultDir, 'executor.log')
  const logOffset = (await readFile(logPath, 'utf8')).length
  const list = params => requestExecutor(control, 'runtime.tasks.list', params, 10_000)
  const taskIds = response =>
    response.workspaces.flatMap(row => row.tasks.map(task => task.taskId)).sort()
  const pending = await list({ preferCached: true, pendingOnly: true })
  // A cold Codex index cannot restore a native input request.
  assert.deepEqual(taskIds(pending), ['inventory-reply'])
  const finished = await waitForValue(
    async () =>
      (await readFile(logPath, 'utf8'))
        .slice(logOffset)
        .split('\n')
        .find(
          line =>
            line.includes('runtime work list finished') &&
            line.includes('pending_only=true') &&
            /\btasks=1\b/.test(line)
        ),
    Boolean,
    'Executor did not record the one restorable pending reply',
    10_000
  )
  assert.match(finished, /\bcandidate_tasks=1\b/, 'Unrelated tasks reached the summary stage')
  assert.deepEqual(taskIds(await list({ preferCached: true })), [
    'inventory-ordinary',
    'inventory-reply',
    'inventory-waiting',
  ])
}
