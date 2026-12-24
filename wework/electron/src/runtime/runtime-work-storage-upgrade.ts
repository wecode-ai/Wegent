import { execFile, spawn } from 'node:child_process'
import { chmod, lstat, readdir, readFile, readlink, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'
import { terminateProcessTree } from './runtime-supervisor.js'
import {
  executorMigrationLock,
  type WorkbenchMigrationLockAdapter,
} from './workbench-migration-lock.js'

const execute = promisify(execFile)
const SQLITE_PROBE_BUSY_TIMEOUT_MS = 250
const SQLITE_PROBE_WORKER_TIMEOUT_MS = 2_000
const IDLE_HOME_PROBE_TIMEOUT_MS = 5_000
const LINUX_PROC_SCAN_CONCURRENCY = 16
const STORAGE_COMMAND_MAX_STDOUT_BYTES = 16 * 1024
const LINUX_HOME_WRITER_COMMS = ['wegent-executor', 'codex', 'wework', 'electron']
const EXECUTOR_HELPER_FLAGS = [
  '--workbench-lock',
  '--workbench-schema',
  '--runtime-work-storage',
  '--codex-home-migration',
]

const SQLITE_MIGRATION_PROBE_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads')
const { DatabaseSync } = require('node:sqlite')
let result
try {
  const db = new DatabaseSync(workerData.path, { readOnly: true, timeout: workerData.timeoutMs })
  try {
    const migrated = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'runtime_work_import'")
      .get()
    if (!migrated) {
      result = { status: 'unmigrated' }
    } else {
      const marker = db.prepare('SELECT version FROM runtime_work_import').get()
      if (marker?.version !== 1) {
        result = { status: 'error', message: 'Unsupported runtime work database format' }
      } else {
        result = { status: 'migrated' }
      }
    }
  } finally {
    db.close()
  }
} catch (error) {
  result = {
    status: 'error',
    message: error instanceof Error ? error.message : String(error),
  }
}
parentPort.postMessage(result)
`

export type StartupRuntimeWorkMigrationStatus =
  | 'skipped'
  | 'already_migrated'
  | 'migrated'
  | 'lock_unavailable'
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

async function existingHomeActivityFiles(executorHome: string): Promise<string[]> {
  const candidates = [
    join(executorHome, 'app-ipc.sock'),
    join(executorHome, 'data', 'tasks.sqlite'),
    join(executorHome, 'data', 'tasks.sqlite-wal'),
    join(executorHome, 'data', 'tasks.sqlite-shm'),
    join(executorHome, 'codex', 'state_5.sqlite'),
    join(executorHome, 'runtime-work', 'index.json'),
  ]
  const resolved = await Promise.all(
    candidates.map(async candidate => {
      try {
        await lstat(candidate)
        return await realpath(candidate).catch(() => candidate)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        return candidate
      }
    })
  )
  return resolved.filter((item): item is string => Boolean(item))
}

function isCandidateLinuxHomeWriter(comm: string): boolean {
  const normalized = comm.trim().toLowerCase()
  return LINUX_HOME_WRITER_COMMS.some(prefix => normalized.includes(prefix))
}

function isExecutorHelperCommandLine(commandLine: string): boolean {
  return EXECUTOR_HELPER_FLAGS.some(flag => commandLine.includes(flag))
}

function extractPsEnvVar(line: string, name: string): string | null {
  const match = new RegExp(`(?:^|\\s)${name}=(.+?)(?=\\s+[A-Za-z_][A-Za-z0-9_]*=|$)`).exec(line)
  const value = match?.[1]?.trim()
  return value ? value : null
}

async function resolveNormalizedHome(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path))
}

async function assertNoLiveMacosExecutorForHome(
  executorHome: string,
  signal?: AbortSignal
): Promise<void> {
  const selfPid = String(process.pid)
  const { stdout: processList } = await execute('/bin/ps', ['-axo', 'pid=,comm='], {
    timeout: IDLE_HOME_PROBE_TIMEOUT_MS,
    signal,
    maxBuffer: 2 * 1024 * 1024,
  })
  const executorPids: string[] = []
  for (const line of processList.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/)
    if (!match) continue
    const [, pid, comm] = match
    if (pid === selfPid) continue
    if (basename(comm.trim()) === 'wegent-executor') {
      executorPids.push(pid)
    }
  }
  if (!executorPids.length) return
  let envOutput: string
  try {
    const { stdout } = await execute(
      '/bin/ps',
      ['eww', '-p', executorPids.join(','), '-o', 'pid=,command='],
      {
        timeout: IDLE_HOME_PROBE_TIMEOUT_MS,
        signal,
        maxBuffer: 4 * 1024 * 1024,
      }
    )
    envOutput = stdout
  } catch (error) {
    // ps exits with code 1 when all matched PIDs exited before the second call.
    if ((error as { code?: unknown }).code === 1) return
    throw error
  }
  const targetHome = await resolveNormalizedHome(executorHome)
  const defaultHome = join(homedir(), '.wegent-executor')
  for (const line of envOutput.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || isExecutorHelperCommandLine(trimmed)) continue
    const configuredHome = extractPsEnvVar(trimmed, 'WEGENT_EXECUTOR_HOME')
    const candidate = configuredHome || defaultHome
    if ((await resolveNormalizedHome(candidate)) === targetHome) {
      throw new Error('Runtime work Home is actively held by another process')
    }
  }
}

async function linuxExecutorTargetsHome(
  pid: string,
  targetHome: string,
  defaultHome: string
): Promise<boolean> {
  let cmdline: string
  try {
    cmdline = await readFile(`/proc/${pid}/cmdline`, 'utf8')
  } catch {
    return false
  }
  const args = cmdline.split('\0').filter(Boolean)
  if (!args.length || isExecutorHelperCommandLine(args.join(' '))) return false
  let environ: string
  try {
    environ = await readFile(`/proc/${pid}/environ`, 'utf8')
  } catch {
    return false
  }
  let configuredHome: string | null = null
  for (const entry of environ.split('\0')) {
    if (entry.startsWith('WEGENT_EXECUTOR_HOME=')) {
      const value = entry.slice('WEGENT_EXECUTOR_HOME='.length).trim()
      if (value) configuredHome = value
      break
    }
  }
  return (await resolveNormalizedHome(configuredHome || defaultHome)) === targetHome
}

/**
 * Refuse startup migration when another process still holds Home files open.
 * Windows writer exclusion is enforced natively in the executor migrate command.
 */
export async function assertRuntimeWorkHomeIdle(
  executorHome: string,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) {
    throw new Error('Runtime work Home idle check aborted')
  }
  if (process.platform === 'darwin') {
    const files = await existingHomeActivityFiles(executorHome)
    if (files.length) {
      try {
        const { stdout } = await execute('/usr/sbin/lsof', ['-n', '-P', '-t', '--', ...files], {
          timeout: IDLE_HOME_PROBE_TIMEOUT_MS,
          signal,
        })
        const otherPids = stdout
          .split(/\s+/)
          .map(entry => entry.trim())
          .filter(entry => entry && entry !== String(process.pid))
        if (otherPids.length > 0) {
          throw new Error('Runtime work Home is actively held by another process')
        }
      } catch (error) {
        const stdout = (error as { stdout?: string }).stdout ?? ''
        const otherPids = stdout
          .split(/\s+/)
          .map(entry => entry.trim())
          .filter(entry => entry && entry !== String(process.pid))
        if (otherPids.length > 0) {
          throw new Error('Runtime work Home is actively held by another process', { cause: error })
        }
        if (!((error as { code?: unknown }).code === 1 && !stdout.trim())) {
          throw error
        }
      }
    }
    await assertNoLiveMacosExecutorForHome(executorHome, signal)
    return
  }
  if (process.platform === 'linux') {
    const files = new Set(await existingHomeActivityFiles(executorHome))
    const targetHome = await resolveNormalizedHome(executorHome)
    const defaultHome = join(homedir(), '.wegent-executor')
    const deadline = Date.now() + IDLE_HOME_PROBE_TIMEOUT_MS
    const selfPid = String(process.pid)
    let entries: string[]
    try {
      entries = await readdir('/proc')
    } catch {
      return
    }
    const pids = entries.filter(entry => entry !== selfPid && /^\d+$/.test(entry))
    const candidates: Array<{ pid: string; isExecutor: boolean }> = []
    for (let index = 0; index < pids.length; index += LINUX_PROC_SCAN_CONCURRENCY) {
      if (signal?.aborted) throw new Error('Runtime work Home idle check aborted')
      if (Date.now() > deadline) {
        throw new Error('Runtime work Home idle check timed out')
      }
      const batch = pids.slice(index, index + LINUX_PROC_SCAN_CONCURRENCY)
      const matched = await Promise.all(
        batch.map(async pid => {
          try {
            const comm = await readFile(`/proc/${pid}/comm`, 'utf8')
            if (!isCandidateLinuxHomeWriter(comm)) return null
            return { pid, isExecutor: basename(comm.trim()) === 'wegent-executor' }
          } catch {
            return null
          }
        })
      )
      for (const item of matched) {
        if (item) candidates.push(item)
      }
    }
    for (const { pid, isExecutor } of candidates) {
      if (signal?.aborted) throw new Error('Runtime work Home idle check aborted')
      if (Date.now() > deadline) {
        throw new Error('Runtime work Home idle check timed out')
      }
      if (isExecutor && (await linuxExecutorTargetsHome(pid, targetHome, defaultHome))) {
        throw new Error('Runtime work Home is actively held by another process')
      }
      if (!files.size) continue
      let fds: string[]
      try {
        fds = await readdir(`/proc/${pid}/fd`)
      } catch {
        continue
      }
      for (let index = 0; index < fds.length; index += LINUX_PROC_SCAN_CONCURRENCY) {
        if (signal?.aborted) throw new Error('Runtime work Home idle check aborted')
        if (Date.now() > deadline) {
          throw new Error('Runtime work Home idle check timed out')
        }
        const batch = fds.slice(index, index + LINUX_PROC_SCAN_CONCURRENCY)
        const held = await Promise.all(
          batch.map(async fd => {
            try {
              const target = await readlink(`/proc/${pid}/fd/${fd}`)
              return files.has(target)
            } catch {
              return false
            }
          })
        )
        if (held.some(Boolean)) {
          throw new Error('Runtime work Home is actively held by another process')
        }
      }
    }
  }
}

/**
 * Migrate an existing legacy runtime-work index to SQLite before starting the
 * local Executor when an overwrite install bypassed the release-after-stop
 * handoff. Failures and active-writer conflicts are isolated so startup stays safe.
 */
export async function ensureStartupRuntimeWorkStorageMigrated(options: {
  executorPath: string
  environment: NodeJS.ProcessEnv
  signal?: AbortSignal
  beforeMigrate?: () => Promise<void>
  migrate?: (executor: string, executorHome: string, signal?: AbortSignal) => Promise<void>
  acquireLock?: WorkbenchMigrationLockAdapter
  assertHomeIdle?: (executorHome: string, signal?: AbortSignal) => Promise<void>
  onMigrationAttempt?: (phase: 'started' | 'completed' | 'failed') => void
}): Promise<StartupRuntimeWorkMigrationStatus> {
  const {
    executorPath,
    environment,
    signal,
    beforeMigrate,
    migrate = migrateRuntimeWorkStorage,
    acquireLock,
    assertHomeIdle = assertRuntimeWorkHomeIdle,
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
    const migrated = await migratedRuntimeWorkDatabase(executorHome, signal)
    if (migrated) return 'already_migrated'
  } catch (error) {
    if (signal?.aborted) return 'skipped'
    console.warn(
      '[runtime-work-storage] Skipping startup migration because existing SQLite database is unreadable',
      {
        reason: error instanceof Error ? error.message : String(error),
      }
    )
    return 'failed'
  }

  if (beforeMigrate) {
    await beforeMigrate()
  }
  if (signal?.aborted) return 'skipped'

  const lockHome = acquireLock ?? executorMigrationLock(executorPath, { wait: true, signal })
  onMigrationAttempt?.('started')
  let lock
  try {
    lock = await lockHome([executorHome])
  } catch (error) {
    onMigrationAttempt?.('failed')
    if (signal?.aborted) return 'skipped'
    console.warn(
      '[runtime-work-storage] Unable to acquire Home migration lock; deferring local Executor',
      {
        reason: error instanceof Error ? error.message : String(error),
      }
    )
    return 'lock_unavailable'
  }
  try {
    try {
      if (signal?.aborted) {
        onMigrationAttempt?.('failed')
        return 'skipped'
      }
      lock.assertHeld()
      // Double-check under the Home lock in case another instance completed migration while we raced.
      if (await migratedRuntimeWorkDatabase(executorHome, signal)) {
        onMigrationAttempt?.('completed')
        return 'already_migrated'
      }
      // Never migrate while a legacy Executor or writer still holds files open in this Home.
      await assertHomeIdle(executorHome, signal)
      if (signal?.aborted) {
        onMigrationAttempt?.('failed')
        return 'skipped'
      }
      lock.assertHeld()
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
  if (signal?.aborted) {
    throw new Error('Runtime work storage upgrade is incomplete')
  }
  let result: { runtime_work_storage?: number; complete?: boolean }
  try {
    const child = spawn(
      executor,
      ['--workbench-runtime-work-storage', verb, executorHome, ...args],
      {
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
        },
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      }
    )
    let stdout = ''
    let stdoutOverflow = false
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdoutOverflow) return
      if (Buffer.byteLength(stdout) + Buffer.byteLength(chunk) > STORAGE_COMMAND_MAX_STDOUT_BYTES) {
        stdoutOverflow = true
        void terminateProcessTree(child, 5_000).catch(() => {})
        return
      }
      stdout += chunk
    })
    let aborted = false
    const onAbort = () => {
      aborted = true
      if (child.pid !== undefined) {
        void terminateProcessTree(child, 5_000).catch(() => {})
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      let settled = false
      const settle = (fn: () => void) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        fn()
      }
      child.once('error', error => settle(() => reject(error)))
      child.once('close', (code, exitSignal) =>
        settle(() => {
          if (aborted || stdoutOverflow || exitSignal !== null) {
            reject(new Error('Runtime work storage upgrade interrupted'))
          } else {
            resolve(code)
          }
        })
      )
    })
    if (exitCode !== 0) {
      throw new Error(`Runtime work storage command exited with code ${exitCode}`)
    }
    result = JSON.parse(stdout)
  } catch {
    throw new Error('Runtime work storage upgrade is incomplete')
  }
  if (result?.runtime_work_storage !== 1 || result.complete !== true) {
    throw new Error('The selected executor did not complete the runtime work storage upgrade')
  }
}

function probeRuntimeWorkDatabaseInWorker(
  path: string,
  signal?: AbortSignal
): Promise<'migrated' | 'unmigrated'> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Runtime work SQLite probe aborted'))
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(SQLITE_MIGRATION_PROBE_WORKER_SOURCE, {
      eval: true,
      workerData: { path, timeoutMs: SQLITE_PROBE_BUSY_TIMEOUT_MS },
    })
    let settled = false
    let outcome: { status: 'migrated' | 'unmigrated' } | { status: 'error'; error: Error } | null =
      null
    const finalize = (result: typeof outcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (result?.status === 'migrated' || result?.status === 'unmigrated') {
        resolve(result.status)
      } else if (result?.status === 'error') {
        reject(result.error)
      } else {
        reject(new Error('Runtime work SQLite probe failed'))
      }
    }
    const terminateAndReject = (error: Error) => {
      if (settled) return
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      void worker
        .terminate()
        .catch(() => {})
        .finally(() => finalize({ status: 'error', error }))
    }
    const onAbort = () => {
      terminateAndReject(new Error('Runtime work SQLite probe aborted'))
    }
    const timer = setTimeout(() => {
      terminateAndReject(new Error('Runtime work SQLite probe timed out'))
    }, SQLITE_PROBE_WORKER_TIMEOUT_MS)
    timer.unref()
    signal?.addEventListener('abort', onAbort, { once: true })
    worker.once('message', (message: { status?: string; message?: string }) => {
      if (message?.status === 'migrated' || message?.status === 'unmigrated') {
        outcome = { status: message.status }
      } else {
        outcome = {
          status: 'error',
          error: new Error(message?.message || 'Runtime work SQLite probe failed'),
        }
      }
      // The worker closes SQLite synchronously inside finally before posting its result.
      worker.unref()
      finalize(outcome)
    })
    worker.once('error', error => {
      finalize({ status: 'error', error })
    })
    worker.once('exit', code => {
      if (outcome) {
        finalize(outcome)
      } else {
        finalize({
          status: 'error',
          error: new Error(`Runtime work SQLite probe exited unexpectedly (${code})`),
        })
      }
    })
  })
}

export async function migratedRuntimeWorkDatabase(
  home: string,
  signal?: AbortSignal
): Promise<string | null> {
  if (signal?.aborted) return null
  const dataDir = join(home, 'data')
  const path = join(dataDir, 'tasks.sqlite')
  try {
    const [homeStat, dataStat, dbStat] = await Promise.all([
      lstat(home),
      lstat(dataDir),
      lstat(path),
    ])
    if (!homeStat.isDirectory() || !dataStat.isDirectory() || !dbStat.isFile()) {
      throw new Error('Runtime work requires a regular SQLite database')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const [homeReal, dbReal] = await Promise.all([realpath(home), realpath(path)])
  if (!isWithinRealPath(homeReal, dbReal)) {
    throw new Error('Runtime work SQLite database resolves outside executor Home')
  }
  const status = await probeRuntimeWorkDatabaseInWorker(dbReal, signal)
  return status === 'migrated' ? path : null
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
