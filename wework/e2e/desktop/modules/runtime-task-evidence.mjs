import assert from 'node:assert/strict'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { until } from './plugin-regression-fixture.mjs'
import { waitForValue } from './wait.mjs'

export function waitForArchivedRuntimeTasks(readArchive, taskIds, timeoutMs) {
  return waitForValue(
    readArchive,
    ({ items }) => {
      const archivedIds = new Set(items.map(item => item.taskId))
      return taskIds.every(id => archivedIds.has(id))
    },
    `The Executor did not archive conversations: ${taskIds.join(', ')}`,
    timeoutMs
  )
}

export function waitForSettledRuntimeSequence(readSequence, taskId, timeoutMs) {
  return waitForValue(
    readSequence,
    snapshot => snapshot.steps.length === 0 && snapshot.stopReason === null,
    `The Executor did not settle the message sequence for ${taskId}`,
    timeoutMs
  )
}

export function waitForBackendRuntimeTerminal(cloud, deviceId, taskId, timeoutMs) {
  return until(
    async () => {
      const directory = join(dirname(cloud.backendLogPath), 'backend-rs-logs')
      const files = (await readdir(directory)).filter(name => name.startsWith('info.log'))
      return (await Promise.all(files.map(name => readFile(join(directory, name), 'utf8')))).join(
        '\n'
      )
    },
    log =>
      log
        .split('\n')
        .some(
          line =>
            line.includes('runtime terminal relay') &&
            line.includes(taskId) &&
            line.includes(JSON.stringify(deviceId)) &&
            /phase["\s:=]*forwarded/.test(line)
        ),
    `Rust Backend did not finish terminal processing: ${taskId}`,
    timeoutMs
  )
}

export function runtimeCompletionReceiptPatterns(taskId) {
  const task = JSON.stringify(taskId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const receipt = fields =>
    new RegExp(
      `^.*Runtime task create diagnostic (?=[^\\n]*"taskId":${task}(?:,|}))${fields.map(field => `(?=[^\\n]*${field})`).join('')}[^\\n]*$`,
      'm'
    )
  return [
    receipt([
      '"stage":"runtime-terminal-received"',
      '"event":"response.completed"',
      '"matchedSubscriptionCount":[1-9][0-9]*(?:,|})',
    ]),
    receipt([
      '"stage":"runtime-stream-owner"',
      '"action":"assistant-settled"',
      '"activeRegistrations":[1-9][0-9]*(?:,|})',
    ]),
  ]
}

export function findRuntimeWorkTask(runtimeWork, taskId) {
  const workspaces = Array.isArray(runtimeWork.workspaces)
    ? runtimeWork.workspaces
    : Object.values(runtimeWork.workspaces ?? {})
  const matches = workspaces
    .flatMap(workspace => (Array.isArray(workspace.tasks) ? workspace.tasks : []))
    .filter(task => task.taskId === taskId || task.task_id === taskId)
  if (matches.length > 1) throw new Error(`Duplicate owning executor task ID: ${taskId}`)
  return matches[0]
}

function withMigratedRuntimeWorkDatabase(executorHome, operation, { readOnly = true } = {}) {
  const databasePath = join(executorHome, 'data', 'tasks.sqlite')
  if (!statSync(databasePath, { throwIfNoEntry: false })) return { migrated: false }
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const database = new DatabaseSync(databasePath, { readOnly, timeout: 5_000 })
  try {
    // Executor selects SQLite only when its runtime-work migration marker exists.
    const migrated = database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runtime_work_import'")
      .get()
    if (!migrated) return { migrated: false }
    if (!database.prepare('SELECT generation FROM runtime_work_import WHERE version = 1').get())
      throw new Error('The owning Executor has an incomplete runtime-work migration')
    return { migrated: true, value: operation(database) }
  } finally {
    database.close()
  }
}

function readTaskMetadata(database, taskId) {
  const row = database
    .prepare('SELECT CAST(metadata AS TEXT) AS metadata FROM runtime_work_tasks WHERE task_id = ?')
    .get(taskId)
  return row ? JSON.parse(row.metadata) : null
}

// Only mutate restart fixtures while their owning Executor is stopped.
export function mutatePersistedRuntimeWorkTask(executorHome, taskId, update) {
  const sqlite = withMigratedRuntimeWorkDatabase(
    executorHome,
    database => {
      const metadata = readTaskMetadata(database, taskId)
      assert.ok(metadata, `Persisted runtime_work_tasks row missing for ${taskId}`)
      update(metadata)
      const result = database
        .prepare('UPDATE runtime_work_tasks SET metadata = ? WHERE task_id = ?')
        .run(Buffer.from(JSON.stringify(metadata)), taskId)
      assert.equal(result.changes, 1)
    },
    { readOnly: false }
  )
  if (sqlite.migrated) return

  const indexPath = join(executorHome, 'runtime-work/index.json')
  const index = JSON.parse(readFileSync(indexPath, 'utf8'))
  const metadata = index.tasks?.[taskId]
  assert.ok(metadata, `Persisted runtime-work/index.json entry missing for ${taskId}`)
  update(metadata)
  writeFileSync(indexPath, JSON.stringify(index, null, 2))
}

export function readPersistedRuntimeWorkTask(executorHome, taskId) {
  const sqlite = withMigratedRuntimeWorkDatabase(executorHome, database =>
    readTaskMetadata(database, taskId)
  )
  if (sqlite.migrated) return sqlite.value
  try {
    const index = JSON.parse(readFileSync(join(executorHome, 'runtime-work/index.json'), 'utf8'))
    return index.tasks?.[taskId] ?? null
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export function readPersistedRuntimeWorkTasks(executorHome) {
  const sqlite = withMigratedRuntimeWorkDatabase(executorHome, database => {
    const rows = database
      .prepare('SELECT task_id, CAST(metadata AS TEXT) AS metadata FROM runtime_work_tasks')
      .all()
    return Object.fromEntries(rows.map(row => [row.task_id, JSON.parse(row.metadata)]))
  })
  if (sqlite.migrated) return sqlite.value
  try {
    const index = JSON.parse(readFileSync(join(executorHome, 'runtime-work/index.json'), 'utf8'))
    return index.tasks ?? {}
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
}

export function readPersistedRuntimeWorkPresentations(executorHome, taskIds) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const database = new DatabaseSync(join(executorHome, 'data', 'tasks.sqlite'), { readOnly: true })
  try {
    const select = database.prepare(
      'SELECT CAST(payload AS TEXT) AS payload FROM runtime_work_presentations WHERE task_id = ? ORDER BY ordinal'
    )
    return taskIds.map(taskId => ({
      taskId,
      presentations: select.all(taskId).map(row => JSON.parse(row.payload)),
    }))
  } finally {
    database.close()
  }
}

export async function waitForForkTaskRow(control, sourceTaskId, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let activeTaskId = null
  while (Date.now() < deadline) {
    const debug = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
    activeTaskId = debug.workbench?.currentRuntimeTask?.taskId ?? null
    if (activeTaskId && activeTaskId !== sourceTaskId) {
      const rowTestId = `runtime-local-task-row-${activeTaskId}`
      const snapshot = JSON.parse(await control.command('snapshot', 'body'))
      if (snapshot.testIds.includes(rowTestId)) return rowTestId
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(100, deadline - Date.now())))
  }
  throw new Error(
    `The fork of ${sourceTaskId} did not open a task with a sidebar row within ${timeoutMs}ms; active task: ${activeTaskId}`
  )
}

export async function waitForCompletedRuntimeTaskThread(control, taskId, timeoutMs) {
  return waitForCompletedOwnerTaskThread(
    async id =>
      findRuntimeWorkTask(JSON.parse(await control.command('getLocalRuntimeWork', 'body')), id),
    taskId,
    timeoutMs
  )
}

export async function waitForCompletedOwnerTaskThread(readTask, taskId, timeoutMs) {
  const { threadId } = await waitForCompletedOwnerTask(readTask, taskId, timeoutMs)
  return threadId
}

export async function waitForCompletedOwnerTask(readTask, taskId, timeoutMs) {
  const task = await waitForOwnerTask(
    readTask,
    taskId,
    task =>
      (task?.taskId ?? task?.task_id) === taskId &&
      typeof task.threadId === 'string' &&
      task.threadId.trim() &&
      task.running === false,
    `The owning executor did not expose a completed Codex thread for task ${taskId} within ${timeoutMs}ms`,
    timeoutMs
  )
  return { task, threadId: task.threadId.trim() }
}

export function waitForRunningRuntimeTask(readTask, taskId, timeoutMs) {
  return waitForOwnerTask(
    readTask,
    taskId,
    task => (task?.taskId ?? task?.task_id) === taskId && task.running === true,
    `The owning executor did not expose running task ${taskId} within ${timeoutMs}ms`,
    timeoutMs
  )
}

async function waitForOwnerTask(readTask, taskId, ready, message, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let observedTask = null
  const timeoutError = () => new Error(`${message}: ${JSON.stringify(observedTask)}`)

  while (Date.now() < deadline) {
    let requestTimer
    let task
    try {
      task = await Promise.race([
        readTask(taskId),
        new Promise((_, reject) => {
          requestTimer = setTimeout(() => reject(timeoutError()), deadline - Date.now())
        }),
      ])
    } finally {
      clearTimeout(requestTimer)
    }
    if (Date.now() >= deadline) throw timeoutError()
    const threadId = typeof task?.threadId === 'string' ? task.threadId.trim() : null
    observedTask = {
      taskId: task?.taskId ?? task?.task_id ?? null,
      threadId,
      running: task?.running ?? null,
      completedAt: task?.completedAt ?? null,
      updatedAt: task?.updatedAt ?? null,
    }
    if (ready(task)) return task
    await new Promise(resolve => setTimeout(resolve, Math.min(100, deadline - Date.now())))
  }
  throw timeoutError()
}
