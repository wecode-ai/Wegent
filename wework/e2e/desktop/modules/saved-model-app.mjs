import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { isExecutable, runChecked } from './shared.mjs'

/** Keep one immutable test application at the same path for macOS Keychain access. */
export async function savedModelAppBinary(binaryPath) {
  if (process.platform !== 'darwin') return binaryPath

  const source = resolve(binaryPath, '..', '..', '..')
  const [resources, executable] = await Promise.all([
    readFile(join(source, 'Contents', '_CodeSignature', 'CodeResources')),
    readFile(binaryPath),
  ])
  const signature = createHash('sha256')
    .update(createHash('sha256').update(resources).digest())
    .update(executable)
    .digest('hex')
  const cache = join(homedir(), '.wegent', 'cache', 'wework-model-verification', signature)
  const destination = join(cache, 'WeWork.app')
  const binary = join(destination, 'Contents', 'MacOS', basename(binaryPath))
  if (!(await isExecutable(binary))) {
    await mkdir(cache, { recursive: true, mode: 0o700 })
    const staging = await mkdtemp(join(cache, 'staging-'))
    try {
      const app = join(staging, 'WeWork.app')
      await runChecked('/bin/cp', ['-cR', source, app])
      try {
        await rename(app, destination)
      } catch (error) {
        if (!(await isExecutable(binary))) throw error
      }
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  }
  await runChecked('/usr/bin/codesign', ['--verify', '--deep', '--strict', destination])
  return binary
}
