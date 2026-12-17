import { execFile } from 'node:child_process'
import { chmod, lstat, readFile, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { promisify } from 'node:util'
import {
  executorMigrationLock,
  type WorkbenchMigrationLockAdapter,
} from './workbench-migration-lock.js'

const execute = promisify(execFile)
const SQLITE_READ_BUSY_TIMEOUT_MS = 5_000

export type StartupRuntimeWorkMigrationStatus =
  | 'skipped'
  | 'already_migrated'
  | 'migrated'
  | 'failed'

/** The caller owns stopped-release activation and has retained the source data. */
export async function migrateRuntimeWorkStorage(
  executor: string,
  executorHome: string,
  signal?: AbortSignal
): Promise<void> {
  return runStorageCommand(
    executor,
    executorHome,
    'migrate',
    ['--executor-stopped', '--version'],
    signal
  )
}

function isWithinRealPath(root: string, target: string): boolean {
  const suffix = relative(root, target)
  return Boolean(suffix) && !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`)
}

function hasWrapperExecutorArgs(environment: NodeJS.ProcessEnv): boolean {
  const raw = environment.WEWORK_EXECUTOR_ARGS_JSON?.trim()
  if (!raw) return false
  try {
    const parsed: unknown = JSON.parse(raw)
    return !Array.isArray(parsed) || parsed.length > 0
  } catch {
    return true
  }
}

async function hasRegularLegacyRuntimeWorkIndex(executorHome: string): Promise<boolean> {
  const runtimeWorkDir = join(executorHome, 'runtime-work')
  const indexPath = join(runtimeWorkDir, 'index.json')
  try {
    const [homeStat, runtimeWorkStat, indexStat] = await Promise.all([
      lstat(executorHome),
      lstat(runtimeWorkDir),
      lstat(indexPath),
    ])
    if (!homeStat.isDirectory() || !runtimeWorkStat.isDirectory() || !indexStat.isFile()) {
      throw new Error('Runtime work legacy index must be a regular file inside executor Home')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  const [homeReal, indexReal] = await Promise.all([realpath(executorHome), realpath(indexPath)])
  if (!isWithinRealPath(homeReal, indexReal)) {
    throw new Error('Runtime work legacy index resolves outside executor Home')
  }
  return true
}

/**
 * Migrate an existing legacy runtime-work index to SQLite before starting the
 * local Executor when an overwrite install bypassed the release-after-stop
 * handoff. Failures are isolated so startup remains available.
 */
export async function ensureStartupRuntimeWorkStorageMigrated(options: {
  executorPath: string
  environment: NodeJS.ProcessEnv
  signal?: AbortSignal
  migrate?: (executor: string, executorHome: string, signal?: AbortSignal) => Promise<void>
  acquireLock?: WorkbenchMigrationLockAdapter
  onMigrationAttempt?: (phase: 'started' | 'completed' | 'failed') => void
}): Promise<StartupRuntimeWorkMigrationStatus> {
  const {
    executorPath,
    environment,
    signal,
    migrate = migrateRuntimeWorkStorage,
    acquireLock,
    onMigrationAttempt,
  } = options
  if (signal?.aborted) return 'skipped'
  const dataSchema = Number(environment.WEWORK_DESKTOP_DATA_SCHEMA)
  if (!Number.isFinite(dataSchema) || dataSchema < 3) return 'skipped'
  if (hasWrapperExecutorArgs(environment)) return 'skipped'
  const executorHome = environment.WEGENT_EXECUTOR_HOME?.trim()
  if (!executorHome || !isAbsolute(executorHome) || !isAbsolute(executorPath)) return 'skipped'

  let hasLegacyIndex: boolean
  try {
    hasLegacyIndex = await hasRegularLegacyRuntimeWorkIndex(executorHome)
  } catch (error) {
    console.warn('[runtime-work-storage] Skipping startup migration due to invalid legacy layout', {
      reason: error instanceof Error ? error.message : String(error),
    })
    return 'failed'
  }
  if (!hasLegacyIndex || signal?.aborted) return 'skipped'

  try {
    const migrated = await migratedRuntimeWorkDatabase(executorHome)
    if (migrated) return 'already_migrated'
  } catch (error) {
    console.warn(
      '[runtime-work-storage] Skipping startup migration because existing SQLite database is unreadable',
      {
        reason: error instanceof Error ? error.message : String(error),
      }
    )
    return 'failed'
  }

  if (signal?.aborted) return 'skipped'

  const lockHome = acquireLock ?? executorMigrationLock(executorPath, { wait: true })
  onMigrationAttempt?.('started')
  try {
    const lock = await lockHome([executorHome])
    try {
      if (signal?.aborted) {
        onMigrationAttempt?.('failed')
        return 'skipped'
      }
      lock.assertHeld()
      // Double-check under the Home lock in case another instance completed migration while we waited.
      if (await migratedRuntimeWorkDatabase(executorHome)) {
        onMigrationAttempt?.('completed')
        return 'already_migrated'
      }
      await migrate(executorPath, executorHome, signal)
      lock.assertHeld()
      onMigrationAttempt?.('completed')
      return 'migrated'
    } finally {
      await lock.release().catch(releaseError => {
        console.warn('[runtime-work-storage] Migration lock release warning', {
          reason: releaseError instanceof Error ? releaseError.message : String(releaseError),
        })
      })
    }
  } catch (error) {
    onMigrationAttempt?.('failed')
    if (signal?.aborted) return 'skipped'
    console.warn(
      '[runtime-work-storage] Startup SQLite migration failed; continuing with legacy storage',
      {
        reason: error instanceof Error ? error.message : String(error),
      }
    )
    return 'failed'
  }
}

async function runStorageCommand(
  executor: string,
  executorHome: string,
  verb: 'migrate' | 'replace-staged' | 'export',
  args: string[],
  signal?: AbortSignal
): Promise<void> {
  if (!isAbsolute(executor) || !isAbsolute(executorHome)) {
    throw new Error('Runtime work migration requires the selected executor and its absolute Home')
  }
  let result: { runtime_work_storage?: number; complete?: boolean }
  try {
    const execution = execute(
      executor,
      ['--workbench-runtime-work-storage', verb, executorHome, ...args],
      {
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
        },
        // Work scales with legacy history size; only lifecycle shutdown may interrupt it.
        timeout: 0,
        signal,
        maxBuffer: 16 * 1024,
        windowsHide: true,
        encoding: 'utf8',
      }
    )
    const closed = new Promise<void>(resolve => execution.child.once('close', () => resolve()))
    try {
      const { stdout } = await execution
      result = JSON.parse(stdout)
    } finally {
      // Abort rejects before exit. Wait until the child closes SQLite handles and leases.
      await closed
    }
  } catch {
    throw new Error('Runtime work storage upgrade is incomplete')
  }
  if (result?.runtime_work_storage !== 1 || result.complete !== true) {
    throw new Error('The selected executor did not complete the runtime work storage upgrade')
  }
}

export async function migratedRuntimeWorkDatabase(home: string): Promise<string | null> {
  const dataDir = join(home, 'data')
  const path = join(dataDir, 'tasks.sqlite')
  try {
    const [dataStat, dbStat] = await Promise.all([lstat(dataDir), lstat(path)])
    if (!dataStat.isDirectory() || !dbStat.isFile()) {
      throw new Error('Runtime work requires a regular SQLite database')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const db = new DatabaseSync(path, { readOnly: true, timeout: SQLITE_READ_BUSY_TIMEOUT_MS })
  try {
    const migrated = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'runtime_work_import'")
      .get()
    if (!migrated) return null
    const marker = db.prepare('SELECT version FROM runtime_work_import').get()
    if (marker?.version !== 1) throw new Error('Unsupported runtime work database format')
    return path
  } finally {
    db.close()
  }
}

export async function exportDevelopmentRuntimeWork(
  executor: string,
  source: string,
  destination: string
): Promise<Record<string, unknown>> {
  await runStorageCommand(executor, source, 'export', [destination, '--version'])
  try {
    const value: unknown = JSON.parse(await readFile(destination, 'utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Invalid runtime work export')
    }
    return value as Record<string, unknown>
  } finally {
    await rm(destination)
  }
}

export async function stageDevelopmentRuntimeWork(
  executor: string,
  currentDatabase: string,
  stage: string
): Promise<void> {
  const source = new DatabaseSync(currentDatabase, { readOnly: true })
  try {
    await backup(source, join(stage, 'data', 'tasks.sqlite'))
  } finally {
    source.close()
  }
  await chmod(join(stage, 'data', 'tasks.sqlite'), 0o600)
  await runStorageCommand(executor, stage, 'replace-staged', ['--executor-stopped', '--version'])
  await rm(join(stage, 'runtime-work', 'index.json'))
}
