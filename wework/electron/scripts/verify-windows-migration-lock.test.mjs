import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'

import migrationLock from './verify-windows-migration-lock.cjs'

const { verifyWindowsMigrationExecutorChecksum, verifyWindowsMigrationLock } = migrationLock

const directories = []
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

async function packagedApp() {
  const directory = await mkdtemp(join(tmpdir(), 'wework-lock-package-test-'))
  directories.push(directory)
  const resources = join(directory, 'resources')
  await mkdir(join(resources, 'bin'), { recursive: true })
  const manifestPath = join(resources, 'components.json')
  const executor = join(resources, 'bin', 'wegent-executor.exe')
  const context = { appOutDir: directory, electronPlatformName: 'win32' }
  await writeFile(manifestPath, JSON.stringify({ components: { executor: { sha256: 'missing' } } }))
  return { executor, manifestPath, context }
}

test('rejects a Windows update missing the pre-ready migration executor', async () => {
  const { context } = await packagedApp()
  await expect(verifyWindowsMigrationExecutorChecksum(context)).rejects.toMatchObject({
    code: 'ENOENT',
  })
})

test('rejects a Windows bootstrap binary that differs from the release manifest', async () => {
  const { executor, context } = await packagedApp()
  await writeFile(executor, 'wrong executor')
  await expect(verifyWindowsMigrationExecutorChecksum(context)).rejects.toThrow('checksum mismatch')
})

test('checks packaged bytes without launching another executor', async () => {
  const { executor, manifestPath, context } = await packagedApp()
  await writeFile(executor, 'executor bytes')
  const sha256 = createHash('sha256')
    .update(await readFile(executor))
    .digest('hex')
  await writeFile(manifestPath, JSON.stringify({ components: { executor: { sha256 } } }))
  await expect(verifyWindowsMigrationExecutorChecksum(context)).resolves.toBeUndefined()
})

test('rejects a staged executable without the migration lock protocol', async () => {
  await expect(verifyWindowsMigrationLock(process.execPath)).rejects.toThrow(
    'failed the startup lock check'
  )
})

test.runIf(process.platform !== 'win32')(
  'rejects an invalid acknowledgement from a successful process',
  async () => {
    const { executor } = await packagedApp()
    await writeFile(
      executor,
      '#!/bin/sh\nprintf \'%s\\n\' \'{"protocol_version":0,"locked":false}\'\n',
      { mode: 0o755 }
    )
    await expect(verifyWindowsMigrationLock(executor)).rejects.toThrow('"status":0')
  }
)

test.each(['darwin', 'linux'])('leaves %s package verification unchanged', async platform => {
  await expect(
    verifyWindowsMigrationExecutorChecksum({ appOutDir: 'unused', electronPlatformName: platform })
  ).resolves.toBeUndefined()
})
