import { execFile } from 'node:child_process'
import { chmod, lstat, readFile, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { promisify } from 'node:util'

const execute = promisify(execFile)

/** The caller owns stopped-release activation and has retained the source data. */
export async function migrateRuntimeWorkStorage(
  executor: string,
  executorHome: string
): Promise<void> {
  return runStorageCommand(executor, executorHome, 'migrate', ['--executor-stopped', '--version'])
}

async function runStorageCommand(
  executor: string,
  executorHome: string,
  verb: 'migrate' | 'replace-staged' | 'export',
  args: string[]
): Promise<void> {
  if (!isAbsolute(executor) || !isAbsolute(executorHome)) {
    throw new Error('Runtime work migration requires the selected executor and its absolute Home')
  }
  let result: { runtime_work_storage?: number; complete?: boolean }
  try {
    const { stdout } = await execute(
      executor,
      ['--workbench-runtime-work-storage', verb, executorHome, ...args],
      {
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
        },
        maxBuffer: 16 * 1024,
        windowsHide: true,
        encoding: 'utf8',
      }
    )
    result = JSON.parse(stdout)
  } catch {
    throw new Error('Runtime work storage upgrade is incomplete')
  }
  if (result?.runtime_work_storage !== 1 || result.complete !== true) {
    throw new Error('The selected executor did not complete the runtime work storage upgrade')
  }
}

export async function migratedRuntimeWorkDatabase(home: string): Promise<string | null> {
  const path = join(home, 'data', 'tasks.sqlite')
  try {
    if (!(await lstat(join(home, 'data'))).isDirectory() || !(await lstat(path)).isFile()) {
      throw new Error('Runtime work requires a regular SQLite database')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const db = new DatabaseSync(path, { readOnly: true })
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
