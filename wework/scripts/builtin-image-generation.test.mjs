// @vitest-environment node

import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, test } from 'vitest'

const execute = promisify(execFile)
const pluginRoot = fileURLToPath(
  new URL(
    '../resources/bundled-plugins/wework-personal/plugins/wework-image-generation-builtin/',
    import.meta.url
  )
)

test('bundled image plugin passes real stdio, model protocol and local settings contracts', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'wework-image-contract-'))
  const names = [
    'PATH',
    'LANG',
    'LC_ALL',
    'SYSTEMROOT',
    'SystemRoot',
    'WINDIR',
    'COMSPEC',
    'PATHEXT',
    'TEMP',
    'TMP',
    'TMPDIR',
  ]
  const env = Object.fromEntries(
    names.filter(name => process.env[name]).map(name => [name, process.env[name]])
  )
  try {
    const { stdout } = await execute(
      process.execPath,
      ['--test', '--test-reporter=tap', 'scripts/settings.test.mjs', 'tests/runtime.test.mjs'],
      {
        cwd: pluginRoot,
        env: {
          ...env,
          HOME: temporary,
          USERPROFILE: temporary,
          WEWORK_IMAGE_CONFIG: join(temporary, 'config.json'),
        },
        timeout: 20_000,
        maxBuffer: 1024 * 1024,
      }
    )
    expect(stdout).toMatch(/# fail 0\b/)
    expect(stdout).toMatch(/# skipped 0\b/)
    expect(Number(stdout.match(/# tests (\d+)/)?.[1])).toBeGreaterThanOrEqual(11)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}, 30_000)
