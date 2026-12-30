import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { finished } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'

export async function windowsBuildKey({ cwd = process.cwd(), toolchain }) {
  // Both native binaries keep dev assertions. The E2E package does not ship PDBs.
  const devDebug = '0'
  const toolchainDigest = createHash('sha256')
    .update(JSON.stringify({ toolchain, devDebug }))
    .digest('hex')
  const digest = createHash('sha256').update(`${toolchainDigest}\n`)
  // The packaged client imports this build config from the otherwise excluded test tree.
  const mobileConfig = 'wework/e2e/desktop/modules/mobile-local-payload-builders.mjs'
  digest.update(execFileSync('git', ['ls-files', '-s', '--', mobileConfig], { cwd }))
  const mobileInputs = '.github/scripts/wework-desktop-mobile-inputs.txt'
  // An extensionless import can resolve to the bare file or a sibling extension.
  const mobileModules = readFileSync(join(cwd, mobileInputs), 'utf8')
    .trimEnd()
    .split(/\r?\n/)
    .flatMap(file => {
      const stem = file.slice(0, file.length - posix.extname(file).length)
      return [stem, `${stem}.*`]
    })
  const manifest = spawn(
    'git',
    [
      'ls-files',
      '-s',
      '--',
      '.github/actions/build-wework-windows-e2e',
      '.github/actions/setup-node-workspace',
      '.github/actions/setup-sccache',
      '.github/scripts/wework-windows-e2e-build-key.mjs',
      '.cargo',
      '.npmrc',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'packages',
      'patches',
      'LICENSES/Apache-2.0.txt',
      'docs/en/wework',
      'docs/zh/wework',
      'examples/project-integrations/weibo-editor',
      'examples/project-workbench/customer-service',
      'examples/project-workbench/weibo-hot-editor',
      'frontend/package.json',
      'executor',
      'backend-rs',
      'sdk/plugin-auth',
      'sdk/plugin-creator',
      'shared/assets',
      'shared/data',
      'shared/protocol',
      'shared/rust',
      'wework-mobile/package.json',
      mobileInputs,
      ...mobileModules,
      ':(exclude,glob)wework-mobile/src/**/*.test.*',
      ':(exclude,glob)wework-mobile/src/**/*.spec.*',
      ':(exclude,glob)wework-mobile/src/**/__tests__/**',
      'wework',
      ':(exclude)wework/e2e/**',
      ':(exclude)wework/test-results/**',
    ],
    { cwd, stdio: ['ignore', 'pipe', 'inherit'] }
  )
  // The index exceeds execFileSync's buffer. Never emit a key for partial output.
  manifest.stdout.setEncoding('utf8').on('data', chunk => digest.update(chunk))
  const [[code, signal]] = await Promise.all([once(manifest, 'close'), finished(manifest.stdout)])
  if (code !== 0) throw new Error(`git ls-files failed (${signal ?? code})`)
  return {
    devDebug,
    key: `Windows-wework-desktop-e2e-v1-${digest.digest('hex')}`,
    toolchain: toolchainDigest,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await windowsBuildKey({
    toolchain: JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      imageOS: process.env.ImageOS,
      imageVersion: process.env.ImageVersion,
      rust: execFileSync('rustc', ['-vV'], { encoding: 'utf8' }),
      executorProfile: 'debug',
    }),
  })
  for (const [name, value] of Object.entries(result)) console.log(`${name}=${value}`)
}
