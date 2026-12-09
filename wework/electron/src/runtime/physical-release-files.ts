import { execFile } from 'node:child_process'
import * as fsPromises from 'node:fs/promises'
import { createRequire } from 'node:module'
import * as pathModule from 'node:path'
import { promisify } from 'node:util'
import { runInThisContext } from 'node:vm'

const execute = promisify(execFile)
const require = createRequire(import.meta.url)

// Node's fs.cp recreates Windows junctions via bare fs.symlink(), which requires
// elevated symlink privileges (EPERM on standard user accounts). Copy trees with
// a fixed DFS worker pool and recreate directory links as unprivileged junctions.
const WINDOWS_COPY_TREE = `async function copyWindowsTree(source, destination, fs, path) {
  let fileSymlinksUnsupported = false
  const copyLink = async (linkSource, linkDestination) => {
    const [linkTarget, target] = await Promise.all([
      fs.readlink(linkSource),
      fs.stat(linkSource).catch(() => null),
    ])
    if (target && !target.isDirectory()) {
      if (fileSymlinksUnsupported) {
        await fs.copyFile(linkSource, linkDestination)
        return
      }
      try {
        await fs.symlink(linkTarget, linkDestination, 'file')
      } catch (error) {
        if (error && error.code === 'EPERM') {
          fileSymlinksUnsupported = true
          await fs.copyFile(linkSource, linkDestination)
        } else {
          throw error
        }
      }
      return
    }
    await fs.symlink(linkTarget, linkDestination, 'junction')
  }
  const metadata = await fs.lstat(source)
  if (metadata.isSymbolicLink()) {
    await fs.mkdir(path.dirname(destination), { recursive: true })
    await copyLink(source, destination)
    return
  }
  if (!metadata.isDirectory()) {
    await fs.mkdir(path.dirname(destination), { recursive: true })
    await fs.copyFile(source, destination)
    return
  }
  const CONCURRENCY = 32
  const stack = [{ kind: 'dir', src: source, dst: destination }]
  const idle = []
  let active = 0
  let firstError = null
  const wake = () => {
    let count =
      firstError !== null || active === 0 ? idle.length : Math.min(idle.length, stack.length)
    while (count-- > 0) idle.pop()()
  }
  const worker = async () => {
    while (true) {
      if (firstError !== null) return
      const task = stack.pop()
      if (!task) {
        if (active === 0) {
          wake()
          return
        }
        await new Promise(resolve => idle.push(resolve))
        continue
      }
      active++
      try {
        if (task.kind === 'dir') {
          const [entries] = await Promise.all([
            fs.readdir(task.src, { withFileTypes: true }),
            fs.mkdir(task.dst, { recursive: true }),
          ])
          if (firstError === null) {
            for (let index = entries.length - 1; index >= 0; index--) {
              const entry = entries[index]
              const kind = entry.isSymbolicLink()
                ? 'link'
                : entry.isDirectory()
                  ? 'dir'
                  : entry.isFile()
                    ? 'file'
                    : 'unknown'
              stack.push({
                kind,
                src: path.join(task.src, entry.name),
                dst: path.join(task.dst, entry.name),
              })
            }
            wake()
          }
        } else if (task.kind === 'link') {
          await copyLink(task.src, task.dst)
        } else if (task.kind === 'file') {
          await fs.copyFile(task.src, task.dst)
        } else {
          const entryStat = await fs.lstat(task.src)
          if (firstError === null) {
            if (entryStat.isSymbolicLink()) await copyLink(task.src, task.dst)
            else if (entryStat.isDirectory()) {
              stack.push({ kind: 'dir', src: task.src, dst: task.dst })
              wake()
            } else await fs.copyFile(task.src, task.dst)
          }
        }
      } catch (error) {
        if (firstError === null) firstError = error
        stack.length = 0
        wake()
      } finally {
        active--
        if (active === 0 && stack.length === 0) wake()
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker))
  if (firstError !== null) throw firstError
}`

// Electron's patched fs sees app.asar as a virtual directory. Do not disable ASAR
// in the running host: concurrent imports and renderer requests must keep working.
// The isolated child operates on physical archives without loading release code.
const SCRIPT = `
${WINDOWS_COPY_TREE}
(async () => {
  const [operation, source, destination, tarModule] = process.argv.slice(1)
  const tar = operation === 'extract' && process.platform !== 'win32' ? require(tarModule) : null
  process.noAsar = true
  const fs = require('node:fs/promises')
  if (operation === 'copy' && process.platform === 'darwin') {
    const metadata = await fs.lstat(source)
    const directory = metadata.isDirectory()
    if (directory) await fs.mkdir(destination, {recursive:true,mode:metadata.mode & 0o777})
    await require('node:util').promisify(require('node:child_process').execFile)(
      '/bin/cp', ['-cRPp', directory ? source + '/.' : source, destination],
      {timeout:290_000,maxBuffer:1024*1024}
    )
  }
  else if (operation === 'copy' && process.platform === 'win32') {
    await copyWindowsTree(source, destination, fs, require('node:path'))
  }
  else if (operation === 'copy') await fs.cp(source, destination, {
    recursive:true,
    verbatimSymlinks:true,
  })
  else if (operation === 'remove') await fs.rm(source, {recursive:true,force:true})
  else if (operation === 'extract' && process.platform === 'win32') {
    const path = require('node:path')
    const systemRoot = process.env.SystemRoot
    if (!systemRoot || !path.isAbsolute(systemRoot)) throw new Error('Windows SystemRoot is unavailable')
    const { stderr } = await require('node:util').promisify(require('node:child_process').execFile)(
      path.join(systemRoot, 'System32', 'tar.exe'), ['-xf', source, '-C', destination],
      {timeout:290_000,maxBuffer:1024*1024,windowsHide:true}
    )
    if (stderr.trim()) throw new Error('Archive extraction warning: ' + stderr.trim())
  }
  else if (operation === 'extract') await tar.extract({file:source,cwd:destination,strict:true})
  else throw new Error('Invalid physical release operation')
})().catch(error => { console.error(error); process.exitCode = 1 })
`

type WindowsCopyFs = Pick<
  typeof fsPromises,
  'copyFile' | 'lstat' | 'mkdir' | 'readdir' | 'readlink' | 'stat' | 'symlink'
>
type WindowsCopyTree = (
  source: string,
  destination: string,
  fs: WindowsCopyFs,
  path: Pick<typeof pathModule, 'dirname' | 'join'>
) => Promise<void>

let compiledWindowsCopyTree: WindowsCopyTree | null = null

export const copyWindowsReleaseTree = (
  source: string,
  destination: string,
  fs: WindowsCopyFs = fsPromises,
  path: Pick<typeof pathModule, 'dirname' | 'join'> = pathModule
): Promise<void> => {
  compiledWindowsCopyTree ??= runInThisContext(`(${WINDOWS_COPY_TREE})`) as WindowsCopyTree
  return compiledWindowsCopyTree(source, destination, fs, path)
}

async function physicalOperation(
  operation: 'copy' | 'extract' | 'remove',
  source: string,
  destination = ''
): Promise<void> {
  await execute(
    process.execPath,
    [
      '--input-type=commonjs',
      '--eval',
      SCRIPT,
      operation,
      source,
      destination,
      require.resolve('tar'),
    ],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      timeout: 300_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    }
  )
}

export const copyPhysicalRelease = (source: string, destination: string): Promise<void> =>
  physicalOperation('copy', source, destination)
export const extractPhysicalRelease = (source: string, destination: string): Promise<void> =>
  physicalOperation('extract', source, destination)
export const removePhysicalRelease = (source: string): Promise<void> =>
  physicalOperation('remove', source)
