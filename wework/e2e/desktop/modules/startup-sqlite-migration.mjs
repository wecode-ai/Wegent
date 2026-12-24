import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { requestExecutor } from './executor-rpc.mjs'
import { inspectRunningApp } from './inspect-before-start.mjs'
import { fetchLocalRuntime } from './runtime-request.mjs'
import { CHECKPOINT_TASK_PROMPT } from './shared.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'

const DEFERRED_ATTACH_SENTINEL = 'deferred-hot-attach-window-alive'
const WAIT_BUDGET_LOWER_BOUND_MS = 7_500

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

function homeMigrationLockPath(executorHome) {
  return join(dirname(executorHome), `.wework-home-migration-${basename(executorHome)}.lock`)
}

async function resetUnmigratedHome(executorHome, legacyTaskId, workspacePath) {
  const dataDir = join(executorHome, 'data')
  const runtimeWorkDir = join(executorHome, 'runtime-work')
  const indexPath = join(runtimeWorkDir, 'index.json')
  await rm(dataDir, { recursive: true, force: true })
  await rm(runtimeWorkDir, { recursive: true, force: true })
  await mkdir(runtimeWorkDir, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const content = seedLegacyRuntimeWorkIndex(legacyTaskId, workspacePath)
  await writeFile(indexPath, content)
  return { dataDir, indexPath, dbPath: join(dataDir, 'tasks.sqlite'), content }
}

async function acquireExternalHomeMigrationLock(executorPath, lockPath) {
  assert.ok(executorPath, 'Executor binary path is required to hold the Home migration lock')
  const child = spawn(executorPath, ['--workbench-lock', JSON.stringify([lockPath]), '--version'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => {
    stderr += chunk
  })
  const closed = new Promise(resolveClose => {
    child.once('error', () => resolveClose(null))
    child.once('close', code => resolveClose(code))
  })
  try {
    await new Promise((resolveReady, rejectReady) => {
      let stdout = ''
      let settled = false
      const fail = error => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        rejectReady(error)
      }
      const timer = setTimeout(
        () => fail(new Error(`Timed out acquiring Home migration lock (${stderr})`)),
        10_000
      )
      timer.unref()
      child.once('error', fail)
      void closed.then(code =>
        fail(new Error(`External migration lock exited early (${code}): ${stderr}`))
      )
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', chunk => {
        stdout += chunk
        if (!stdout.includes('\n')) return
        try {
          const parsed = JSON.parse(stdout.trim())
          if (parsed?.protocol_version !== 1 || parsed?.locked !== true) {
            return fail(new Error(`Unexpected migration lock payload: ${stdout.trim()}`))
          }
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolveReady()
        } catch (error) {
          fail(error)
        }
      })
    })
  } catch (error) {
    try {
      child.kill('SIGKILL')
    } catch {
      /* Ignore cleanup error. */
    }
    child.stdin.destroy()
    await closed
    throw error
  }
  return {
    async release() {
      child.stdin.end()
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* Ignore. */
        }
      }, 5_000)
      killTimer.unref()
      try {
        const code = await closed
        assert.equal(code, 0, `External migration lock release failed (${code}): ${stderr}`)
      } finally {
        clearTimeout(killTimer)
      }
    },
    async forceStop() {
      try {
        child.stdin.destroy()
      } catch {
        /* Ignore. */
      }
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL')
        } catch {
          /* Ignore. */
        }
      }
      await closed
    },
  }
}

async function readDesktopDiagnostics(control) {
  return JSON.parse(await control.command('getDesktopRuntimeDiagnostics', 'body'))
}

async function assertExecutorEndpointsNotReady(control, origin, timeoutMs, contextLabel) {
  const describeResponse = await fetchLocalRuntime(control, `${origin}/wework/executor/v1`, {
    headers: { accept: 'application/json' },
    timeoutMs,
  })
  assert.equal(
    describeResponse.status,
    503,
    `${contextLabel}: expected GET /wework/executor/v1 to return 503`
  )
  const describeBody = await describeResponse.json()
  assert.equal(
    describeBody?.error?.code,
    'runtime_not_ready',
    `${contextLabel}: expected GET /wework/executor/v1 runtime_not_ready`
  )

  const eventsResponse = await fetchLocalRuntime(control, `${origin}/wework/executor/v1/events`, {
    headers: { accept: 'text/event-stream' },
    timeoutMs,
  })
  assert.equal(
    eventsResponse.status,
    503,
    `${contextLabel}: expected GET /wework/executor/v1/events to return 503`
  )
  const eventsBody = await eventsResponse.json()
  assert.equal(
    eventsBody?.error?.code,
    'runtime_not_ready',
    `${contextLabel}: expected GET /wework/executor/v1/events runtime_not_ready`
  )

  const rpcResponse = await fetchLocalRuntime(control, `${origin}/wework/executor/v1/rpc`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({
      id: `startup-migration-probe-${Date.now()}`,
      method: 'runtime.tasks.list',
      params: {},
    }),
    timeoutMs,
  })
  assert.equal(
    rpcResponse.status,
    503,
    `${contextLabel}: expected POST /wework/executor/v1/rpc to return 503`
  )
  const rpcBody = await rpcResponse.json()
  assert.equal(
    rpcBody?.error?.code,
    'runtime_not_ready',
    `${contextLabel}: expected POST /wework/executor/v1/rpc runtime_not_ready`
  )
}

async function readWorkbenchWindows(inspectorPort, appPid, expectedOrigin, markSentinel = false) {
  return inspectRunningApp(
    inspectorPort,
    appPid,
    `
      (async () => {
        const require = process.getBuiltinModule('module').createRequire(process.execPath)
        const { BrowserWindow } = require('electron')
        const windows = BrowserWindow.getAllWindows().filter(window => !window.isDestroyed())
        const results = []
        for (const window of windows) {
          const url = window.webContents.getURL()
          let sentinel = null
          let matchesOrigin = false
          try {
            matchesOrigin = new URL(url).origin === ${JSON.stringify(expectedOrigin)}
          } catch {
            matchesOrigin = false
          }
          if (matchesOrigin) {
            sentinel = await window.webContents.executeJavaScript(
              ${
                markSentinel
                  ? JSON.stringify(
                      `(() => { window.__weworkDeferredAttachSentinel = ${JSON.stringify(DEFERRED_ATTACH_SENTINEL)}; return window.__weworkDeferredAttachSentinel })()`
                    )
                  : JSON.stringify('(() => window.__weworkDeferredAttachSentinel ?? null)()')
              }
            )
          }
          results.push({ id: window.id, webContentsId: window.webContents.id, url, sentinel })
        }
        return results
      })()
    `
  )
}

async function readLogTail(logPath, fromOffset) {
  const content = await readFile(logPath, 'utf8').catch(() => '')
  return content.slice(fromOffset)
}

async function readCombinedLogs(paths, offsets) {
  const chunks = await Promise.all(paths.map((path, index) => readLogTail(path, offsets[index])))
  return chunks.join('\n')
}

async function captureLogOffsets(paths) {
  return Promise.all(paths.map(async path => (await readFile(path, 'utf8').catch(() => '')).length))
}

/**
 * Verify overwrite-install startup SQLite migration across all three real runtime paths
 * in the CI-covered desktop fault suite:
 *   1. Active WAL writer blocks migration -> fast fallback to legacy storage.
 *   2. Unusable Home migration lock -> workbench stays open while local execution remains unavailable.
 *   3. Migration blocked beyond the 8s wait budget -> deferred workbench open -> lock release
 *      -> hot Executor attach without restarting Core DSH or reloading windows -> local read & create.
 */
export async function verifyStartupSqliteMigration({
  control,
  electronUserDataDirectory,
  executorHome,
  executorPath,
  workspacePath,
  resultDir,
  restartDesktopApp,
  getInspectorPort,
  getAppPid,
  timeoutMs,
}) {
  const legacyTaskId = 'startup-legacy-migration-task'
  const deferredCreatedTaskId = `startup-deferred-attach-task-${Date.now()}`
  const lockPath = homeMigrationLockPath(executorHome)
  const logPaths = [
    join(resultDir, 'app.log'),
    ...(electronUserDataDirectory
      ? [join(electronUserDataDirectory, 'logs', 'wework-main.log')]
      : []),
  ]
  let heldWalDb = null
  let externalLock = null
  let lockObstructed = false

  try {
    // Phase 1: An active SQLite WAL reader blocks migration, opens usable UI, and keeps legacy history readable.
    await restartDesktopApp({
      afterStop: async () => {
        const { dbPath } = await resetUnmigratedHome(executorHome, legacyTaskId, workspacePath)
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

    // Phase 2: An unusable Home migration lock keeps workbench open and refuses to start a competing Executor.
    let phase2LogOffsets = []
    await restartDesktopApp({
      afterStop: async () => {
        phase2LogOffsets = await captureLogOffsets(logPaths)
        await resetUnmigratedHome(executorHome, legacyTaskId, workspacePath)
        await rm(lockPath, { recursive: true, force: true })
        await mkdir(lockPath)
        lockObstructed = true
      },
    })
    await control.command('waitFor', '[data-testid="app-shell"]', { timeoutMs })
    await waitForValue(
      () => readCombinedLogs(logPaths, phase2LogOffsets),
      log =>
        log.includes(
          '[runtime-work-storage] Home migration lock unavailable; refusing to start competing local Executor'
        ),
      'Lock-unavailable startup did not record refusing to start a competing local Executor',
      timeoutMs
    )
    assert.equal(
      hasSqliteMigrationMarker(executorHome),
      false,
      'Obstructed migration lock must prevent SQLite migration'
    )
    const lockUnavailableOrigin = await control.command('getLocationOrigin', 'body')
    const lockUnavailableDiag = await readDesktopDiagnostics(control)
    assert.ok(
      Number.isInteger(lockUnavailableDiag.coreDshPid) && lockUnavailableDiag.coreDshPid > 0,
      'Core DSH must remain running when migration lock is unavailable'
    )
    assert.equal(
      lockUnavailableDiag.executorPid,
      null,
      'Lock-unavailable startup must refuse to start a competing local Executor'
    )
    await assertExecutorEndpointsNotReady(
      control,
      lockUnavailableOrigin,
      timeoutMs,
      'lock_unavailable startup'
    )

    // Phase 3: Deterministically block migration beyond the 8s wait budget, verify deferred
    // workbench startup & readiness gates, release lock, and verify non-disruptive hot attach.
    let legacyBefore = ''
    let deferredRestartStartedAt = 0
    let phase3LogOffsets = []
    await restartDesktopApp({
      afterStop: async () => {
        phase3LogOffsets = await captureLogOffsets(logPaths)
        await rm(lockPath, { recursive: true, force: true })
        lockObstructed = false
        const { content } = await resetUnmigratedHome(executorHome, legacyTaskId, workspacePath)
        legacyBefore = content
        externalLock = await acquireExternalHomeMigrationLock(executorPath, lockPath)
        deferredRestartStartedAt = Date.now()
      },
    })
    await control.command('waitFor', '[data-testid="app-shell"]', { timeoutMs })
    await waitForValue(
      () => readCombinedLogs(logPaths, phase3LogOffsets),
      log =>
        log.includes(
          '[runtime-work-storage] Startup migration exceeded wait budget; opening workbench with local execution deferred'
        ),
      'Deferred startup did not record exceeding the 8s migration wait budget',
      timeoutMs
    )
    const deferredOpenedElapsedMs = Date.now() - deferredRestartStartedAt
    assert.ok(
      deferredOpenedElapsedMs >= WAIT_BUDGET_LOWER_BOUND_MS,
      `Expected deferred startup to hit the 8s wait budget before opening (elapsed=${deferredOpenedElapsedMs}ms)`
    )
    assert.equal(
      hasSqliteMigrationMarker(executorHome),
      false,
      'SQLite migration must remain pending while external Home migration lock is held'
    )
    const diagnosticsBefore = await readDesktopDiagnostics(control)
    assert.ok(
      Number.isInteger(diagnosticsBefore.coreDshPid) && diagnosticsBefore.coreDshPid > 0,
      'Core DSH must start in deferred mode after wait budget expires'
    )
    assert.equal(
      diagnosticsBefore.executorPid,
      null,
      'Executor must stay deferred (not started) while migration is still pending'
    )
    const originBefore = await control.command('getLocationOrigin', 'body')
    const readyCountBefore = control.readyCount
    const windowsBefore = await readWorkbenchWindows(
      getInspectorPort(),
      getAppPid(),
      originBefore,
      true
    )
    const primaryWindowBefore = windowsBefore.find(
      window => window.sentinel === DEFERRED_ATTACH_SENTINEL
    )
    assert.ok(
      primaryWindowBefore,
      `Expected an open workbench window at ${originBefore} before deferred attach (windows=${JSON.stringify(windowsBefore)})`
    )
    await assertExecutorEndpointsNotReady(control, originBefore, timeoutMs, 'deferred pending')

    // Release the Home migration lock so migration finishes and hot-attaches Executor without restarting Core DSH.
    await externalLock.release()
    externalLock = null

    const attached = await waitForValue(
      async () => {
        if (!hasSqliteMigrationMarker(executorHome)) return null
        const diagnostics = await readDesktopDiagnostics(control)
        if (!Number.isInteger(diagnostics.executorPid) || diagnostics.executorPid <= 0) return null
        const describe = await fetchLocalRuntime(control, `${originBefore}/wework/executor/v1`, {
          headers: { accept: 'application/json' },
          timeoutMs: Math.min(timeoutMs, 5_000),
        })
        if (!describe.ok) return null
        const payload = await describe.json()
        return { diagnostics, describe: payload }
      },
      Boolean,
      'Deferred local Executor did not hot-attach after the Home migration lock was released',
      timeoutMs
    )

    assert.equal(
      attached.diagnostics.coreDshPid,
      diagnosticsBefore.coreDshPid,
      'Hot-attaching deferred Executor must not restart Core DSH'
    )
    assert.equal(
      await control.command('getLocationOrigin', 'body'),
      originBefore,
      'Hot-attaching deferred Executor must preserve Core DSH origin'
    )
    assert.equal(
      control.readyCount,
      readyCountBefore,
      'Hot-attaching deferred Executor must not reload the workbench renderer'
    )
    const windowsAfter = await readWorkbenchWindows(
      getInspectorPort(),
      getAppPid(),
      originBefore,
      false
    )
    const primaryWindowAfter = windowsAfter.find(
      window =>
        window.id === primaryWindowBefore.id &&
        window.webContentsId === primaryWindowBefore.webContentsId
    )
    assert.ok(
      primaryWindowAfter,
      'Hot-attaching deferred Executor must keep the original BrowserWindow and WebContents alive'
    )
    assert.equal(
      primaryWindowAfter.sentinel,
      DEFERRED_ATTACH_SENTINEL,
      'Hot-attaching deferred Executor must not reload or recreate the renderer document'
    )

    const indexPath = join(executorHome, 'runtime-work', 'index.json')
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
      'Migrated SQLite task must be readable via runtime.tasks.list after deferred attach'
    )

    // Verify local conversation creation & SQLite persistence work immediately after hot-attach.
    const defaultCodexModel = await waitForValue(
      async () => {
        const catalog = await requestExecutor(control, 'runtime.runner.catalog', {}, timeoutMs)
        return catalog.models?.find(entry => entry.runtime === 'codex' && entry.is_default) ?? null
      },
      Boolean,
      'Hot-attached Executor did not receive synchronized local Codex model catalog',
      timeoutMs
    )
    const deferredPrompt = `${CHECKPOINT_TASK_PROMPT} (deferred-hot-attach)`
    control.setScenario('checkpoint_task')
    try {
      const created = await requestExecutor(
        control,
        'runtime.tasks.create',
        {
          taskId: deferredCreatedTaskId,
          title: 'Deferred hot-attach local conversation',
          workspacePath,
          runtime: 'codex',
          message: deferredPrompt,
          executionRequest: {
            task_id: deferredCreatedTaskId,
            subtask_id: `${deferredCreatedTaskId}-initial`,
            user_id: 9001,
            prompt: deferredPrompt,
            new_session: true,
            bot: [{ shell_type: 'Codex', name: 'Deferred hot-attach' }],
            model_config: {
              model_id: defaultCodexModel.local_model_id,
              model_provider: defaultCodexModel.provider,
              runtime_config: { codex: { use_user_config: true, configured: true } },
            },
          },
        },
        timeoutMs
      )
      assert.equal(
        created.accepted,
        true,
        'Hot-attached Executor must accept creating a new local conversation'
      )
      await waitForValue(
        async () => {
          const state = await requestExecutor(
            control,
            'runtime.tasks.get',
            { taskId: deferredCreatedTaskId },
            timeoutMs
          )
          const status = state?.task?.status ?? state?.status
          assert.notEqual(status, 'failed', 'Hot-attached local conversation failed')
          return status === 'done' || status === 'completed' ? state : null
        },
        Boolean,
        'Hot-attached local conversation did not complete',
        timeoutMs
      )
    } finally {
      control.setScenario('initial')
    }
    assert.ok(
      readSqliteTaskIds(executorHome).includes(deferredCreatedTaskId),
      'Conversation created after deferred hot-attach must persist to data/tasks.sqlite'
    )
    const afterCreateTasks = flattenRuntimeTaskIds(
      await requestExecutor(control, 'runtime.tasks.list', {}, timeoutMs)
    )
    assert.ok(
      afterCreateTasks.includes(legacyTaskId) && afterCreateTasks.includes(deferredCreatedTaskId),
      'runtime.tasks.list must include both migrated history and newly created task after hot-attach'
    )

    await writeFile(
      join(resultDir, 'startup-sqlite-migration-result.json'),
      JSON.stringify(
        {
          legacyTaskId,
          deferredCreatedTaskId,
          blockedWriterFallbackPassed: true,
          lockUnavailableKeptExecutorStopped: true,
          deferredWaitBudgetExceededMs: deferredOpenedElapsedMs,
          coreDshPidPreserved: diagnosticsBefore.coreDshPid,
          hotAttachedExecutorPid: attached.diagnostics.executorPid,
          rendererWindowUnreloaded: true,
          stoppedHomeMigrated: true,
          legacyIndexPreserved: true,
          postAttachLocalConversationCreated: true,
        },
        null,
        2
      )
    )
  } finally {
    if (externalLock) {
      await externalLock.forceStop().catch(() => {})
      externalLock = null
    }
    if (lockObstructed) {
      await rm(lockPath, { recursive: true, force: true }).catch(() => {})
      lockObstructed = false
    }
    try {
      heldWalDb?.close()
    } catch {
      /* Ignore close errors during cleanup. */
    }
    heldWalDb = null
  }
}
