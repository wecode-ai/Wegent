const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { mkdtemp, readFile, rm, rmdir } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

async function verifyWindowsMigrationExecutorChecksum(context) {
  if (context.electronPlatformName !== 'win32') return
  const resources = join(context.appOutDir, 'resources')
  const executor = join(resources, 'bin', 'wegent-executor.exe')
  const manifest = JSON.parse(await readFile(join(resources, 'components.json'), 'utf8'))
  const digest = createHash('sha256')
    .update(await readFile(executor))
    .digest('hex')
  if (digest !== manifest.components?.executor?.sha256) {
    throw new Error('Packaged Windows migration executor checksum mismatch')
  }
}

// Probe the shared staged executor once before the builders copy it into each package.
async function verifyWindowsMigrationLock(executor) {
  const directory = await mkdtemp(join(tmpdir(), 'wework-packaged-migration-'))
  const lockFile = join(directory, 'startup.lock')
  try {
    const startedAt = performance.now()
    const result = spawnSync(
      executor,
      ['--workbench-lock', JSON.stringify([lockFile]), '--version', '--workbench-lock-wait'],
      {
        input: '',
        encoding: 'utf8',
        timeout: 5_000,
        windowsHide: true,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
        },
      }
    )
    if (
      result.error ||
      result.status !== 0 ||
      result.stdout.trim() !== '{"protocol_version":1,"locked":true}'
    ) {
      const details = {
        elapsedMs: Math.round(performance.now() - startedAt),
        error: result.error?.code,
        status: result.status,
        signal: result.signal,
        stdout: result.stdout?.trim().slice(0, 512),
        stderr: result.stderr?.trim().slice(0, 512),
      }
      throw new Error(
        `Staged Windows migration executor failed the startup lock check: ${JSON.stringify(details)}`
      )
    }
    console.log('Verified staged Windows startup migration lock')
  } finally {
    await rm(lockFile, { force: true })
    await rmdir(directory)
  }
}

module.exports = { verifyWindowsMigrationExecutorChecksum, verifyWindowsMigrationLock }
