import { execFile } from 'node:child_process'
import * as fsPromises from 'node:fs/promises'
import { createRequire } from 'node:module'
import * as pathModule from 'node:path'
import { promisify } from 'node:util'
import { runInThisContext } from 'node:vm'

const execute = promisify(execFile)
const require = createRequire(import.meta.url)

// Node's fs.cp recreates Windows junctions via bare fs.symlink(), which requires
// elevated symlink privileges (EPERM on standard user accounts). Stream directories
// through a bounded queue with fixed workers, preserving relative/file link semantics
// and using unprivileged NTFS junctions for external/absolute directory links.
const WINDOWS_COPY_TREE = `async function copyWindowsTree(source, destination, fs, path) {
  const CONCURRENCY = 32
  const MAX_QUEUE = 64
  const rootSource = path.resolve(source)
  let fileSymlinksUnsupported = false
  let dirSymlinksUnsupported = false
  const isInside = (parent, child) => {
    const rel = path.relative(parent, child)
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
  }
  const deferredDirs = []
  let producerWaiter = null
  const wakeProducer = () => {
    if (!producerWaiter) return
    const wake = producerWaiter
    producerWaiter = null
    wake()
  }
  const copyLink = async (linkSource, linkDestination, ancestors) => {
    const [readlinkResult, statResult] = await Promise.allSettled([
      fs.readlink(linkSource),
      fs.stat(linkSource),
    ])
    if (readlinkResult.status === 'rejected') throw readlinkResult.reason
    const linkTarget = readlinkResult.value
    const target = statResult.status === 'fulfilled' ? statResult.value : null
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
    if (target && target.isDirectory()) {
      if (path.isAbsolute(linkTarget)) {
        await fs.symlink(linkTarget, linkDestination, 'junction')
        return
      }
      if (!dirSymlinksUnsupported) {
        try {
          await fs.symlink(linkTarget, linkDestination, 'dir')
          return
        } catch (error) {
          if (error && error.code === 'EPERM') dirSymlinksUnsupported = true
          else throw error
        }
      }
      const resolvedTarget = path.resolve(path.dirname(linkSource), linkTarget)
      if (isInside(rootSource, resolvedTarget)) {
        if (
          isInside(resolvedTarget, linkSource) ||
          (ancestors !== null && ancestors.has(resolvedTarget))
        ) {
          throw new Error('Cannot materialize cyclic relative directory symlink')
        }
        const nextAncestors = new Set(ancestors || undefined)
        nextAncestors.add(path.dirname(linkSource))
        nextAncestors.add(resolvedTarget)
        deferredDirs.push({ src: resolvedTarget, dst: linkDestination, ancestors: nextAncestors })
        wakeProducer()
        return
      }
      await fs.symlink(resolvedTarget, linkDestination, 'junction')
      return
    }
    // Dangling link: only treat paths with a trailing separator as directory links/junctions
    // so dangling file symlinks are never miscreated as directory junctions.
    if (/[\\\\/]$/.test(linkTarget)) {
      if (path.isAbsolute(linkTarget)) {
        await fs.symlink(linkTarget, linkDestination, 'junction')
        return
      }
      if (!dirSymlinksUnsupported) {
        try {
          await fs.symlink(linkTarget, linkDestination, 'dir')
          return
        } catch (error) {
          if (error && error.code === 'EPERM') dirSymlinksUnsupported = true
          else throw error
        }
      }
      const resolvedTarget = path.resolve(path.dirname(linkSource), linkTarget)
      if (!isInside(rootSource, resolvedTarget)) {
        await fs.symlink(resolvedTarget, linkDestination, 'junction')
        return
      }
      const error = new Error('EPERM: operation not permitted, symlink')
      error.code = 'EPERM'
      throw error
    }
    await fs.symlink(linkTarget, linkDestination, 'file')
  }
  const metadata = await fs.lstat(rootSource)
  if (metadata.isSymbolicLink()) {
    await fs.mkdir(path.dirname(destination), { recursive: true })
    await copyLink(rootSource, destination, null)
    return
  }
  if (!metadata.isDirectory()) {
    await fs.mkdir(path.dirname(destination), { recursive: true })
    await fs.copyFile(rootSource, destination)
    return
  }
  const queue = new Array(MAX_QUEUE)
  let queueHead = 0
  let queueSize = 0
  const idleWorkers = []
  let spaceWaiter = null
  let activeWorkers = 0
  let producerDone = false
  let firstError = null
  const wakeSpace = () => {
    if (!spaceWaiter) return
    const wake = spaceWaiter
    spaceWaiter = null
    wake()
  }
  const fail = error => {
    if (firstError === null) firstError = error
    while (queueSize > 0) {
      queue[queueHead] = undefined
      queueHead = (queueHead + 1) % MAX_QUEUE
      queueSize--
    }
    deferredDirs.length = 0
    wakeSpace()
    wakeProducer()
    while (idleWorkers.length > 0) idleWorkers.pop()()
  }
  const enqueue = async task => {
    while (queueSize >= MAX_QUEUE && firstError === null) {
      await new Promise(resolve => {
        spaceWaiter = resolve
      })
    }
    if (firstError !== null) return
    queue[(queueHead + queueSize) % MAX_QUEUE] = task
    queueSize++
    if (idleWorkers.length > 0) idleWorkers.pop()()
  }
  const walkDirectory = async (dirSource, dirDestination, ancestors) => {
    const [dirResult, mkdirResult] = await Promise.allSettled([
      fs.opendir(dirSource, { bufferSize: 128 }),
      fs.mkdir(dirDestination, { recursive: true }),
    ])
    const dir = dirResult.status === 'fulfilled' ? dirResult.value : null
    try {
      if (dirResult.status === 'rejected') throw dirResult.reason
      if (mkdirResult.status === 'rejected') throw mkdirResult.reason
      while (firstError === null) {
        const entry = await dir.read()
        if (!entry || firstError !== null) break
        const childSrc = path.join(dirSource, entry.name)
        const childDst = path.join(dirDestination, entry.name)
        if (entry.isDirectory()) {
          await walkDirectory(childSrc, childDst, ancestors)
          continue
        }
        const kind = entry.isSymbolicLink() ? 'link' : entry.isFile() ? 'file' : 'unknown'
        await enqueue({ kind, src: childSrc, dst: childDst, ancestors })
      }
    } finally {
      if (dir) await dir.close().catch(() => {})
    }
  }
  const producer = async () => {
    try {
      await walkDirectory(rootSource, destination, null)
      while (firstError === null) {
        if (deferredDirs.length > 0) {
          const nextDir = deferredDirs.pop()
          await walkDirectory(nextDir.src, nextDir.dst, nextDir.ancestors)
          continue
        }
        if (queueSize === 0 && activeWorkers === 0) break
        await new Promise(resolve => {
          producerWaiter = resolve
        })
      }
    } catch (error) {
      fail(error)
    } finally {
      producerDone = true
      while (idleWorkers.length > 0) idleWorkers.pop()()
    }
  }
  const worker = async () => {
    while (true) {
      if (firstError !== null) return
      if (queueSize === 0) {
        if (producerDone) return
        await new Promise(resolve => idleWorkers.push(resolve))
        continue
      }
      const task = queue[queueHead]
      queue[queueHead] = undefined
      queueHead = (queueHead + 1) % MAX_QUEUE
      queueSize--
      wakeSpace()
      activeWorkers++
      try {
        if (task.kind === 'link') {
          await copyLink(task.src, task.dst, task.ancestors)
        } else if (task.kind === 'file') {
          await fs.copyFile(task.src, task.dst)
        } else {
          const entryStat = await fs.lstat(task.src)
          if (firstError === null) {
            if (entryStat.isSymbolicLink()) await copyLink(task.src, task.dst, task.ancestors)
            else if (entryStat.isDirectory()) {
              deferredDirs.push({ src: task.src, dst: task.dst, ancestors: task.ancestors })
              wakeProducer()
            } else {
              await fs.copyFile(task.src, task.dst)
            }
          }
        }
      } catch (error) {
        fail(error)
      } finally {
        activeWorkers--
        if (deferredDirs.length > 0 || (queueSize === 0 && activeWorkers === 0)) wakeProducer()
      }
    }
  }
  await Promise.all([producer(), ...Array.from({ length: CONCURRENCY }, worker)])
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
  'copyFile' | 'lstat' | 'mkdir' | 'opendir' | 'readlink' | 'stat' | 'symlink'
>
type WindowsCopyPath = Pick<
  typeof pathModule,
  'dirname' | 'isAbsolute' | 'join' | 'relative' | 'resolve' | 'sep'
>
type WindowsCopyTree = (
  source: string,
  destination: string,
  fs: WindowsCopyFs,
  path: WindowsCopyPath
) => Promise<void>

let compiledWindowsCopyTree: WindowsCopyTree | null = null

export const copyWindowsReleaseTree = (
  source: string,
  destination: string,
  fs: WindowsCopyFs = fsPromises,
  path: WindowsCopyPath = pathModule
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
