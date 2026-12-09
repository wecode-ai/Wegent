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
// through a single bounded queue with fixed workers, preserve symlink semantics
// (including UNC shares and dangling links by actual OS link type), and use
// unprivileged NTFS junctions only for local directory targets.
const WINDOWS_COPY_TREE = `async function copyWindowsTree(
  source,
  destination,
  fs,
  path,
  inspectLinkType
) {
  const CONCURRENCY = 32
  const MAX_QUEUE = 64
  const rootSource = path.resolve(source)
  let fileSymlinksUnsupported = false
  let dirSymlinksUnsupported = false
  const materializedTargets = new Set()
  const activeMaterializeChain = new Set()
  const isInside = (parent, child) => {
    const rel = path.relative(parent, child)
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
  }
  const isUncPath = targetPath =>
    /^(?:\\\\\\\\\\?\\\\UNC[\\\\/]|(?:\\\\\\\\|\\/\\/)(?!\\?[\\\\/]))/i.test(targetPath)
  const queue = new Array(MAX_QUEUE)
  let queueHead = 0
  let queueSize = 0
  const idleWorkers = []
  let spaceWaiter = null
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
    wakeSpace()
    while (idleWorkers.length > 0) idleWorkers.pop()()
  }
  const enqueueFileCopy = async (fileSource, fileDestination) => {
    while (queueSize >= MAX_QUEUE && firstError === null) {
      await new Promise(resolve => {
        spaceWaiter = resolve
      })
    }
    if (firstError !== null) return
    queue[(queueHead + queueSize) % MAX_QUEUE] = { src: fileSource, dst: fileDestination }
    queueSize++
    if (idleWorkers.length > 0) idleWorkers.pop()()
  }
  const createUnprivilegedError = message => {
    const error = new Error(message)
    error.code = 'EPERM'
    return error
  }
  const copyLink = async (linkSource, linkDestination) => {
    const [readlinkResult, statResult] = await Promise.allSettled([
      fs.readlink(linkSource),
      fs.stat(linkSource),
    ])
    if (readlinkResult.status === 'rejected') throw readlinkResult.reason
    const linkTarget = readlinkResult.value
    const target = statResult.status === 'fulfilled' ? statResult.value : null
    if (target && !target.isDirectory()) {
      if (fileSymlinksUnsupported) {
        await enqueueFileCopy(linkSource, linkDestination)
        return
      }
      try {
        await fs.symlink(linkTarget, linkDestination, 'file')
      } catch (error) {
        if (error && error.code === 'EPERM') {
          fileSymlinksUnsupported = true
          await enqueueFileCopy(linkSource, linkDestination)
        } else {
          throw error
        }
      }
      return
    }
    if (target && target.isDirectory()) {
      const resolvedTarget = path.resolve(path.dirname(linkSource), linkTarget)
      // Windows NTFS junctions cannot target UNC network shares; preserve symlink semantics.
      if (isUncPath(linkTarget) || isUncPath(resolvedTarget)) {
        await fs.symlink(linkTarget, linkDestination, 'dir')
        return
      }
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
      if (isInside(rootSource, resolvedTarget)) {
        if (isInside(resolvedTarget, linkSource) || activeMaterializeChain.has(resolvedTarget)) {
          throw new Error('Cannot materialize cyclic relative directory symlink')
        }
        if (materializedTargets.has(resolvedTarget)) {
          throw createUnprivilegedError(
            'Cannot duplicate an already-materialized internal directory symlink without symlink privileges'
          )
        }
        const parentDir = path.dirname(linkSource)
        const addedParent = !activeMaterializeChain.has(parentDir)
        if (addedParent) activeMaterializeChain.add(parentDir)
        try {
          await walkDirectory(resolvedTarget, linkDestination, true)
        } finally {
          if (addedParent) activeMaterializeChain.delete(parentDir)
        }
        return
      }
      await fs.symlink(resolvedTarget, linkDestination, 'junction')
      return
    }
    // Dangling link: inspect actual OS reparse point type instead of guessing from linkTarget text.
    const linkKind = inspectLinkType ? await inspectLinkType(linkSource) : 'file'
    if (linkKind === 'junction') {
      if (isUncPath(linkTarget)) {
        await fs.symlink(linkTarget, linkDestination, 'dir')
        return
      }
      await fs.symlink(linkTarget, linkDestination, 'junction')
      return
    }
    if (linkKind === 'dir') {
      const resolvedTarget = path.resolve(path.dirname(linkSource), linkTarget)
      if (isUncPath(linkTarget) || isUncPath(resolvedTarget)) {
        await fs.symlink(linkTarget, linkDestination, 'dir')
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
      if (!isInside(rootSource, resolvedTarget)) {
        await fs.symlink(resolvedTarget, linkDestination, 'junction')
        return
      }
      throw createUnprivilegedError('EPERM: operation not permitted, symlink')
    }
    await fs.symlink(linkTarget, linkDestination, 'file')
  }
  const walkDirectory = async (dirSource, dirDestination, materializing) => {
    if (materializing) {
      if (materializedTargets.has(dirSource)) {
        throw createUnprivilegedError(
          'Cannot duplicate an already-materialized internal directory subtree without symlink privileges'
        )
      }
      materializedTargets.add(dirSource)
    }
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
        if (entry.isSymbolicLink()) {
          await copyLink(childSrc, childDst)
          continue
        }
        if (entry.isDirectory()) {
          await walkDirectory(childSrc, childDst, materializing)
          continue
        }
        if (entry.isFile()) {
          await enqueueFileCopy(childSrc, childDst)
          continue
        }
        const entryStat = await fs.lstat(childSrc)
        if (firstError !== null) break
        if (entryStat.isSymbolicLink()) {
          await copyLink(childSrc, childDst)
        } else if (entryStat.isDirectory()) {
          await walkDirectory(childSrc, childDst, materializing)
        } else {
          await enqueueFileCopy(childSrc, childDst)
        }
      }
    } finally {
      if (dir) await dir.close().catch(() => {})
    }
  }
  const metadata = await fs.lstat(rootSource)
  if (!metadata.isDirectory() && !metadata.isSymbolicLink()) {
    await fs.mkdir(path.dirname(destination), { recursive: true })
    await fs.copyFile(rootSource, destination)
    return
  }
  const producer = async () => {
    try {
      if (metadata.isSymbolicLink()) {
        await fs.mkdir(path.dirname(destination), { recursive: true })
        await copyLink(rootSource, destination)
      } else {
        await walkDirectory(rootSource, destination, false)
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
      try {
        await fs.copyFile(task.src, task.dst)
      } catch (error) {
        fail(error)
      }
    }
  }
  await Promise.all([producer(), ...Array.from({ length: CONCURRENCY }, worker)])
  if (firstError !== null) throw firstError
}`

const WINDOWS_INSPECT_LINK_TYPE = `function createWindowsLinkTypeInspector() {
  const path = require('node:path')
  const execFile = require('node:util').promisify(require('node:child_process').execFile)
  const dirCache = new Map()
  return async linkPath => {
    const dir = path.dirname(linkPath)
    const leaf = path.basename(linkPath).toLowerCase()
    let entries = dirCache.get(dir)
    if (!entries) {
      const systemRoot = process.env.SystemRoot
      if (!systemRoot || !path.isAbsolute(systemRoot)) {
        throw new Error('Windows SystemRoot is unavailable for link inspection')
      }
      const powershell = path.join(
        systemRoot,
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
      )
      const command =
        "Get-ChildItem -LiteralPath $env:WEWORK_LINK_DIR -Attributes ReparsePoint -Force -ErrorAction SilentlyContinue | ForEach-Object { $k = if ($_.LinkType -eq 'Junction') { 'junction' } elseif (($_.Attributes -band [System.IO.FileAttributes]::Directory) -ne 0) { 'dir' } else { 'file' }; $k + ':' + $_.Name }"
      const { stdout } = await execFile(
        powershell,
        ['-NoProfile', '-NonInteractive', '-Command', command],
        {
          env: { ...process.env, WEWORK_LINK_DIR: dir },
          timeout: 30_000,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
        }
      )
      entries = new Map()
      for (const line of stdout.split(/\\r?\\n/)) {
        const colon = line.indexOf(':')
        if (colon <= 0) continue
        const kind = line.slice(0, colon)
        const name = line.slice(colon + 1).toLowerCase()
        if (kind === 'junction' || kind === 'dir' || kind === 'file') entries.set(name, kind)
      }
      dirCache.set(dir, entries)
    }
    const cached = entries.get(leaf)
    if (cached) return cached
    throw new Error('Unable to determine Windows link type for ' + linkPath)
  }
}`

// Electron's patched fs sees app.asar as a virtual directory. Do not disable ASAR
// in the running host: concurrent imports and renderer requests must keep working.
// The isolated child operates on physical archives without loading release code.
const SCRIPT = `
${WINDOWS_COPY_TREE}
${WINDOWS_INSPECT_LINK_TYPE}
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
    await copyWindowsTree(
      source,
      destination,
      fs,
      require('node:path'),
      createWindowsLinkTypeInspector()
    )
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

type WindowsLinkKind = 'junction' | 'dir' | 'file'
type WindowsLinkInspector = (linkPath: string) => Promise<WindowsLinkKind>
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
  path: WindowsCopyPath,
  inspectLinkType?: WindowsLinkInspector
) => Promise<void>

let compiledWindowsCopyTree: WindowsCopyTree | null = null

export const copyWindowsReleaseTree = (
  source: string,
  destination: string,
  fs: WindowsCopyFs = fsPromises,
  path: WindowsCopyPath = pathModule,
  inspectLinkType?: WindowsLinkInspector
): Promise<void> => {
  compiledWindowsCopyTree ??= runInThisContext(`(${WINDOWS_COPY_TREE})`) as WindowsCopyTree
  return compiledWindowsCopyTree(source, destination, fs, path, inspectLinkType)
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
