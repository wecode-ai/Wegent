import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { requestExecutor } from './executor-rpc.mjs'

function hasSqliteMigrationMarker(executorHome) {
  const dbPath = join(executorHome, 'data', 'tasks.sqlite')
  if (!existsSync(dbPath)) return false
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 })
  try {
    const table = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'runtime_work_import'")
      .get()
    if (!table) return false
    const marker = db.prepare('SELECT version FROM runtime_work_import').get()
    return marker?.version === 1
  } finally {
    db.close()
  }
}

function readSqliteTaskIds(executorHome) {
  const dbPath = join(executorHome, 'data', 'tasks.sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 })
  try {
    return db
      .prepare('SELECT task_id FROM runtime_work_tasks')
      .all()
      .map(row => row.task_id)
  } finally {
    db.close()
  }
}

function flattenRuntimeTaskIds(listResponse) {
  const ids = new Set()
  const addWorkspaces = workspaces => {
    if (!workspaces) return
    const items = Array.isArray(workspaces) ? workspaces : Object.values(workspaces)
    for (const workspace of items) {
      for (const task of workspace?.tasks ?? []) {
        const id = task?.taskId ?? task?.task_id
        if (id) ids.add(id)
      }
    }
  }
  addWorkspaces(listResponse?.workspaces)
  addWorkspaces(listResponse?.chats)
  for (const project of listResponse?.projects ?? []) {
    addWorkspaces(project?.deviceWorkspaces)
  }
  return [...ids]
}

function seedLegacyRuntimeWorkIndex(taskId, workspacePath) {
  const now = Date.now()
  return JSON.stringify({
    version: 1,
    workspace_last_unlinked: {},
    workspaces: {},
    issue_conversations: {},
    identity_conversations: {},
    identity_conversation_instances: {},
    deleted_issue_wakeups: {},
    deleted_role_attempts: {},
    deleted_archived_task_ids: {},
    tasks: {
      [taskId]: {
        local_task_id: taskId,
        workspace_path: workspacePath,
        title: 'Legacy startup migration history',
        runtime: 'codex',
        archived: false,
        continuable: true,
        created_at: now,
        updated_at: now,
        recency_at: now,
        runtime_handle: { runtime: 'codex' },
      },
    },
  })
}

/**
 * Verify overwrite-install startup SQLite migration under both blocked-writer
 * fallback and stopped-Home migration in the CI-covered desktop fault suite.
 */
export async function verifyStartupSqliteMigration({
  control,
  executorHome,
  workspacePath,
  resultDir,
  restartDesktopApp,
  timeoutMs,
}) {
  const legacyTaskId = 'startup-legacy-migration-task'
  const indexPath = join(executorHome, 'runtime-work', 'index.json')
  const dataDir = join(executorHome, 'data')
  const dbPath = join(dataDir, 'tasks.sqlite')
  let heldWalDb = null
  let legacyBefore = ''

  try {
    // Phase 1: An active SQLite WAL reader blocks migration, opens usable UI, and keeps legacy history readable.
    await restartDesktopApp({
      afterStop: async () => {
        await rm(dataDir, { recursive: true, force: true })
        await rm(join(executorHome, 'runtime-work'), { recursive: true, force: true })
        await mkdir(join(executorHome, 'runtime-work'), { recursive: true })
        await mkdir(dataDir, { recursive: true })
        await writeFile(indexPath, seedLegacyRuntimeWorkIndex(legacyTaskId, workspacePath))
        heldWalDb = new DatabaseSync(dbPath, { timeout: 5_000 })
        heldWalDb.exec('PRAGMA journal_mode = WAL;')
        heldWalDb.prepare('SELECT count(*) FROM sqlite_schema').get()
      },
    })
    await control.command('waitFor', '[data-testid="app-shell"]', { timeoutMs })
    assert.equal(
      hasSqliteMigrationMarker(executorHome),
      false,
      'Active WAL holder must block startup SQLite migration'
    )
    const blockedTasks = flattenRuntimeTaskIds(
      await requestExecutor(control, 'runtime.tasks.list', {}, timeoutMs)
    )
    assert.ok(
      blockedTasks.includes(legacyTaskId),
      'Legacy task must remain readable when startup migration is blocked by an active writer'
    )
    heldWalDb?.close()
    heldWalDb = null

    // Phase 2: Once the Home is idle, startup automatically migrates to SQLite while preserving index.json.
    await restartDesktopApp({
      afterStop: async () => {
        legacyBefore = await readFile(indexPath, 'utf8')
      },
    })
    await control.command('waitFor', '[data-testid="app-shell"]', { timeoutMs })
    assert.equal(
      hasSqliteMigrationMarker(executorHome),
      true,
      'Idle Home startup must automatically migrate legacy runtime-work/index.json to SQLite'
    )
    assert.equal(
      await readFile(indexPath, 'utf8'),
      legacyBefore,
      'Startup SQLite migration must preserve runtime-work/index.json intact for rollback'
    )
    assert.ok(
      readSqliteTaskIds(executorHome).includes(legacyTaskId),
      'Migrated SQLite database must contain the historical legacy task'
    )
    const migratedTasks = flattenRuntimeTaskIds(
      await requestExecutor(control, 'runtime.tasks.list', {}, timeoutMs)
    )
    assert.ok(
      migratedTasks.includes(legacyTaskId),
      'Migrated SQLite task must be readable via runtime.tasks.list'
    )

    await writeFile(
      join(resultDir, 'startup-sqlite-migration-result.json'),
      JSON.stringify({
        legacyTaskId,
        blockedWriterFallbackPassed: true,
        stoppedHomeMigrated: true,
        legacyIndexPreserved: true,
      })
    )
  } finally {
    try {
      heldWalDb?.close()
    } catch {
      /* Ignore close errors during cleanup. */
    }
    heldWalDb = null
  }
}
