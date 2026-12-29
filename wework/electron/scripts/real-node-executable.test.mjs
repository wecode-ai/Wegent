import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { resolveRealNodeExecutable } from './real-node-executable.mjs'

// Stubs are POSIX shell scripts; the Windows host contamination this covers
// does not exist (the Electron-helper shim is a macOS artifact).
const describePosix = process.platform === 'win32' ? test.skip : test

let root

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'real-node-executable-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

// Keep the executable stable. Only the probe data varies between candidates.
const launcher = new URL('./fixtures/node-probe.sh', import.meta.url)
const electron = ['43.0.0', '24.0.0', 'helper', 'strip']

async function stubNode(directory, response) {
  await mkdir(directory)
  await writeFile(join(directory, 'response.json'), JSON.stringify(response) + '\n')
  await symlink(launcher, join(directory, 'node'))
}

// The resolver skips launch errors, so an unexecutable stub could mask a regression.
async function expectProbes(...directories) {
  const probes = await readFile(join(root, 'probes'), 'utf8')
  expect(probes).toBe(directories.join('\n') + '\n')
}

describePosix('returns the executable reported by Node, not the PATH shim', async () => {
  const electronDir = join(root, 'electron')
  const shimDir = join(root, 'shim')
  const real = join(root, 'real', 'node')
  await stubNode(electronDir, electron)
  await stubNode(shimDir, ['', '26.0.0', real, 'strip'])
  const resolved = await resolveRealNodeExecutable({
    pathValue: [electronDir, shimDir].join(delimiter),
    fallbackDirectories: [],
  })
  expect(resolved).toEqual({ executable: real, nodeVersion: '26.0.0' })
  await expectProbes(electronDir, shimDir)
})

describePosix('rejects a candidate that cannot run unflagged TypeScript', async () => {
  const directory = join(root, 'without-typescript')
  await stubNode(directory, ['', '22.15.0', 'node', ''])
  await expect(
    resolveRealNodeExecutable({ pathValue: directory, fallbackDirectories: [] })
  ).rejects.toThrow('real Node.js executable is required')
  await expectProbes(directory)
})

describePosix('fails with a descriptive error when no real Node.js exists', async () => {
  const electronDir = join(root, 'electron')
  await stubNode(electronDir, electron)
  await expect(
    resolveRealNodeExecutable({ pathValue: electronDir, fallbackDirectories: [] })
  ).rejects.toThrow('real Node.js executable is required')
  await expectProbes(electronDir)
})
