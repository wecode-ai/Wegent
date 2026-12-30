import { afterEach, describe, expect, test, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  ensureStartupRuntimeWorkStorageMigrated,
  migratedRuntimeWorkDatabase,
} from './runtime-work-storage-upgrade.js'
import type { WorkbenchMigrationLockAdapter } from './workbench-migration-lock.js'

const tempDirectories: string[] = []

async function createTempHome(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'wework-runtime-storage-upgrade-'))
  tempDirectories.push(root)
  return root
}

async function seedLegacyIndex(home: string): Promise<void> {
  await mkdir(join(home, 'runtime-work'), { recursive: true })
  await writeFile(join(home, 'runtime-work', 'index.json'), '{"tasks":{},"workspaces":{}}')
}

async function seedSqliteDatabase(home: string, sql: string): Promise<string> {
  const dataDir = join(home, 'data')
  await mkdir(dataDir, { recursive: true })
  const dbPath = join(dataDir, 'tasks.sqlite')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(sql)
  } finally {
    db.close()
  }
  return dbPath
}

function createFakeLock(): {
  acquireLock: WorkbenchMigrationLockAdapter
  acquireSpy: ReturnType<typeof vi.fn>
  releaseSpy: ReturnType<typeof vi.fn>
} {
  const releaseSpy = vi.fn().mockResolvedValue(undefined)
  const acquireSpy = vi.fn().mockResolvedValue({
    assertHeld: () => {},
    release: releaseSpy,
  })
  return {
    acquireLock: resources => acquireSpy(resources),
    acquireSpy,
    releaseSpy,
  }
}

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('ensureStartupRuntimeWorkStorageMigrated', () => {
  test('migrates unmigrated legacy index under the Home lock on schema 3 overwrite install', async () => {
    const home = await createTempHome()
    await seedLegacyIndex(home)
    const migrate = vi.fn().mockResolvedValue(undefined)
    const { acquireLock, acquireSpy, releaseSpy } = createFakeLock()
    const phases: string[] = []

    const status = await ensureStartupRuntimeWorkStorageMigrated({
      executorPath: '/usr/local/bin/wegent-executor',
      environment: {
        WEWORK_DESKTOP_DATA_SCHEMA: '3',
        WEGENT_EXECUTOR_HOME: home,
      },
      migrate,
      acquireLock,
      onMigrationAttempt: phase => phases.push(phase),
    })

    expect(status).toBe('migrated')
    expect(acquireSpy).toHaveBeenCalledWith([home])
    expect(migrate).toHaveBeenCalledWith('/usr/local/bin/wegent-executor', home, undefined)
    expect(releaseSpy).toHaveBeenCalledOnce()
    expect(phases).toEqual(['started', 'completed'])
  })

  test('migrates when tasks.sqlite exists without runtime_work_import marker', async () => {
    const home = await createTempHome()
    await seedLegacyIndex(home)
    await seedSqliteDatabase(home, 'CREATE TABLE local_tasks (id TEXT PRIMARY KEY);')
    const migrate = vi.fn().mockResolvedValue(undefined)
    const { acquireLock, releaseSpy } = createFakeLock()

    const status = await ensureStartupRuntimeWorkStorageMigrated({
      executorPath: '/usr/local/bin/wegent-executor',
      environment: {
        WEWORK_DESKTOP_DATA_SCHEMA: '3',
        WEGENT_EXECUTOR_HOME: home,
      },
      migrate,
      acquireLock,
    })

    expect(status).toBe('migrated')
    expect(migrate).toHaveBeenCalledOnce()
    expect(releaseSpy).toHaveBeenCalledOnce()
  })

  test('skips without acquiring a lock when tasks.sqlite already has runtime_work_import version 1', async () => {
    const home = await createTempHome()
    await seedLegacyIndex(home)
    await seedSqliteDatabase(
      home,
      'CREATE TABLE runtime_work_import (version INTEGER NOT NULL); INSERT INTO runtime_work_import (version) VALUES (1);'
    )
    const migrate = vi.fn().mockResolvedValue(undefined)
    const { acquireLock, acquireSpy } = createFakeLock()

    const status = await ensureStartupRuntimeWorkStorageMigrated({
      executorPath: '/usr/local/bin/wegent-executor',
      environment: {
        WEWORK_DESKTOP_DATA_SCHEMA: '3',
        WEGENT_EXECUTOR_HOME: home,
      },
      migrate,
      acquireLock,
    })

    expect(status).toBe('already_migrated')
    expect(acquireSpy).not.toHaveBeenCalled()
    expect(migrate).not.toHaveBeenCalled()
  })

  test('re-checks under the Home lock and skips if another instance completed migration while waiting', async () => {
    const home = await createTempHome()
    await seedLegacyIndex(home)
    const migrate = vi.fn().mockResolvedValue(undefined)
    const releaseSpy = vi.fn().mockResolvedValue(undefined)
    const acquireLock: WorkbenchMigrationLockAdapter = async () => {
      await seedSqliteDatabase(
        home,
        'CREATE TABLE runtime_work_import (version INTEGER NOT NULL); INSERT INTO runtime_work_import (version) VALUES (1);'
      )
      return { assertHeld: () => {}, release: releaseSpy }
    }

    const status = await ensureStartupRuntimeWorkStorageMigrated({
      executorPath: '/usr/local/bin/wegent-executor',
      environment: {
        WEWORK_DESKTOP_DATA_SCHEMA: '3',
        WEGENT_EXECUTOR_HOME: home,
      },
      migrate,
      acquireLock,
    })

    expect(status).toBe('already_migrated')
    expect(migrate).not.toHaveBeenCalled()
    expect(releaseSpy).toHaveBeenCalledOnce()
  })

  test('skips on schema 2, fresh install without index.json, or wrapper executor args', async () => {
    const home = await createTempHome()
    const migrate = vi.fn().mockResolvedValue(undefined)
    const { acquireLock, acquireSpy } = createFakeLock()

    expect(
      await ensureStartupRuntimeWorkStorageMigrated({
        executorPath: '/usr/local/bin/wegent-executor',
        environment: { WEWORK_DESKTOP_DATA_SCHEMA: '3', WEGENT_EXECUTOR_HOME: home },
        migrate,
        acquireLock,
      })
    ).toBe('skipped')

    await seedLegacyIndex(home)

    expect(
      await ensureStartupRuntimeWorkStorageMigrated({
        executorPath: '/usr/local/bin/wegent-executor',
        environment: { WEWORK_DESKTOP_DATA_SCHEMA: '2', WEGENT_EXECUTOR_HOME: home },
        migrate,
        acquireLock,
      })
    ).toBe('skipped')

    expect(
      await ensureStartupRuntimeWorkStorageMigrated({
        executorPath: '/usr/local/bin/node',
        environment: {
          WEWORK_DESKTOP_DATA_SCHEMA: '3',
          WEGENT_EXECUTOR_HOME: home,
          WEWORK_EXECUTOR_ARGS_JSON: JSON.stringify(['mock-executor.js']),
        },
        migrate,
        acquireLock,
      })
    ).toBe('skipped')

    expect(acquireSpy).not.toHaveBeenCalled()
    expect(migrate).not.toHaveBeenCalled()
  })

  test('refuses symlink legacy index and preserves corrupted sqlite without overwriting', async () => {
    const outside = await createTempHome()
    const outsideIndex = join(outside, 'external-index.json')
    await writeFile(outsideIndex, '{"tasks":{},"workspaces":{}}')

    const symlinkHome = await createTempHome()
    await mkdir(join(symlinkHome, 'runtime-work'), { recursive: true })
    await symlink(outsideIndex, join(symlinkHome, 'runtime-work', 'index.json'))

    const migrate = vi.fn().mockResolvedValue(undefined)
    const { acquireLock, acquireSpy } = createFakeLock()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(
        await ensureStartupRuntimeWorkStorageMigrated({
          executorPath: '/usr/local/bin/wegent-executor',
          environment: { WEWORK_DESKTOP_DATA_SCHEMA: '3', WEGENT_EXECUTOR_HOME: symlinkHome },
          migrate,
          acquireLock,
        })
      ).toBe('failed')

      const corruptHome = await createTempHome()
      await seedLegacyIndex(corruptHome)
      await mkdir(join(corruptHome, 'data'), { recursive: true })
      const corruptDb = join(corruptHome, 'data', 'tasks.sqlite')
      await writeFile(corruptDb, 'corrupted-sqlite-bytes')

      expect(
        await ensureStartupRuntimeWorkStorageMigrated({
          executorPath: '/usr/local/bin/wegent-executor',
          environment: { WEWORK_DESKTOP_DATA_SCHEMA: '3', WEGENT_EXECUTOR_HOME: corruptHome },
          migrate,
          acquireLock,
        })
      ).toBe('failed')
      expect(await readFile(corruptDb, 'utf8')).toBe('corrupted-sqlite-bytes')
      expect(acquireSpy).not.toHaveBeenCalled()
      expect(migrate).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  test('isolates migration subprocess failure and always releases the Home lock', async () => {
    const home = await createTempHome()
    await seedLegacyIndex(home)
    const migrate = vi
      .fn()
      .mockRejectedValue(new Error('Runtime work storage upgrade is incomplete'))
    const { acquireLock, releaseSpy } = createFakeLock()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const status = await ensureStartupRuntimeWorkStorageMigrated({
        executorPath: '/usr/local/bin/wegent-executor',
        environment: { WEWORK_DESKTOP_DATA_SCHEMA: '3', WEGENT_EXECUTOR_HOME: home },
        migrate,
        acquireLock,
        assertHomeIdle: vi.fn().mockResolvedValue(undefined),
      })

      expect(status).toBe('failed')
      expect(migrate).toHaveBeenCalledOnce()
      expect(releaseSpy).toHaveBeenCalledOnce()
    } finally {
      warn.mockRestore()
    }
  })

  test('returns lock_unavailable without starting migration when the Home lock cannot be acquired', async () => {
    const home = await createTempHome()
    await seedLegacyIndex(home)
    const migrate = vi.fn().mockResolvedValue(undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const status = await ensureStartupRuntimeWorkStorageMigrated({
        executorPath: '/usr/local/bin/wegent-executor',
        environment: { WEWORK_DESKTOP_DATA_SCHEMA: '3', WEGENT_EXECUTOR_HOME: home },
        migrate,
        acquireLock: vi
          .fn()
          .mockRejectedValue(new Error('Workbench Home migration lock unavailable')),
      })

      expect(status).toBe('lock_unavailable')
      expect(migrate).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  test('refuses to migrate when a live writer holds the Home and preserves legacy data', async () => {
    const home = await createTempHome()
    await seedLegacyIndex(home)
    const migrate = vi.fn().mockResolvedValue(undefined)
    const { acquireLock, releaseSpy } = createFakeLock()
    const assertHomeIdle = vi
      .fn()
      .mockRejectedValue(new Error('Runtime work Home is actively held by another process'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const status = await ensureStartupRuntimeWorkStorageMigrated({
        executorPath: '/usr/local/bin/wegent-executor',
        environment: { WEWORK_DESKTOP_DATA_SCHEMA: '3', WEGENT_EXECUTOR_HOME: home },
        migrate,
        acquireLock,
        assertHomeIdle,
      })

      expect(status).toBe('failed')
      expect(assertHomeIdle).toHaveBeenCalledOnce()
      expect(migrate).not.toHaveBeenCalled()
      expect(releaseSpy).toHaveBeenCalledOnce()
      expect(await readFile(join(home, 'runtime-work', 'index.json'), 'utf8')).toBe(
        '{"tasks":{},"workspaces":{}}'
      )
    } finally {
      warn.mockRestore()
    }
  })

  test('probes SQLite off the main thread so a locked database never stalls event loop timers', async () => {
    const home = await createTempHome()
    await seedSqliteDatabase(home, 'CREATE TABLE loop_items (id TEXT)')
    const holder = new DatabaseSync(join(home, 'data', 'tasks.sqlite'))
    holder.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;')
    let timerTicks = 0
    const interval = setInterval(() => {
      timerTicks += 1
    }, 25)
    try {
      await expect(migratedRuntimeWorkDatabase(home)).rejects.toThrow()
      expect(timerTicks).toBeGreaterThan(0)
    } finally {
      clearInterval(interval)
      holder.exec('ROLLBACK')
      holder.close()
    }
  })
})
