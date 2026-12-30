import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'

const hash = value => createHash('sha256').update(value).digest('hex')

export async function windowsBuildKey({ cwd = process.cwd(), toolchain }) {
  const git = spawn(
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
      'examples/project-integrations/weibo-editor',
      'examples/project-workbench/customer-service',
      'examples/project-workbench/weibo-hot-editor',
      'frontend/package.json',
      'executor',
      'backend-rs',
      'shared/assets',
      'shared/data/collaboration-templates.json',
      'shared/data/collaboration-templates.en.json',
      'shared/protocol',
      'shared/rust',
      'wework',
      ':(exclude)wework/e2e/**',
      ':(exclude)wework/test-results/**',
    ],
    { cwd, stdio: ['ignore', 'pipe', 'inherit'] }
  )
  const toolchainDigest = hash(toolchain)
  const digest = createHash('sha256').update(`${toolchainDigest}\n`)
  git.stdout.on('data', chunk => digest.update(chunk))
  const [code, signal] = await once(git, 'close')
  if (code !== 0) throw new Error(`git ls-files failed (${signal ?? code})`)
  return {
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
