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
// (including UNC shares, mapped network drives, and dangling links by actual OS
// reparse type), and hard-link deduplicated files when materializing internal
// relative directory aliases on unprivileged Windows.
const WINDOWS_COPY_TREE = `async function copyWindowsTree(
  source,
  destination,
  fs,
  path,
  windowsProbe
) {
  const CONCURRENCY = 32
  const MAX_QUEUE = 64
  const MAX_MATERIALIZE_DEPTH = 4
  const MAX_MATERIALIZED_ENTRIES = 10_000
  const rootSource = path.resolve(source)
  const rootDestination = path.resolve(destination)
  let fileSymlinksUnsupported = false
  let dirSymlinksUnsupported = false
  let materializedEntryCount = 0
  const activeMaterializeChain = new Set()
  const networkDriveCache = new Map()
  const isInside = (parent, child) => {
    const rel = path.relative(parent, child)
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
  }
  const isUncPath = targetPath =>
    /^(?:\\\\\\\\\\?\\\\UNC[\\\\/]|(?:\\\\\\\\|\\/\\/)(?!\\?[\\\\/]))/i.test(targetPath)
  const extractDriveLetter = targetPath => {
    const match = /^(?:\\\\\\\\\\?\\\\)?([A-Za-z]):[\\\\/]/.exec(targetPath)
    return match ? match[1].toUpperCase() : null
  }
  const isRemoteTarget = async targetPath => {
    if (isUncPath(targetPath)) return true
    const drive = extractDriveLetter(targetPath)
    if (!drive || !windowsProbe || !windowsProbe.isNetworkDrive) return false
    let cached = networkDriveCache.get(drive)
    if (cached === undefined) {
      cached = await windowsProbe.isNetworkDrive(drive)
      networkDriveCache.set(drive, cached)
    }
    return cached
  }
  const copyFileOnce = async (src, dst) => {
    const excl = fs.constants && fs.constants.COPYFILE_EXCL ? fs.constants.COPYFILE_EXCL : 0
    if (!excl) {
      await fs.copyFile(src, dst)
      return
    }
    try {
      await fs.copyFile(src, dst, excl)
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error
    }
  }
  const copyOrHardlinkFile = async task => {
    if (!task.canonicalDst || task.canonicalDst === task.dst || !fs.link) {
      await copyFileOnce(task.src, task.dst)
      return
    }
    try {
      await fs.link(task.canonicalDst, task.dst)
      return
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        await fs.mkdir(path.dirname(task.canonicalDst), { recursive: true })
        await copyFileOnce(task.src, task.canonicalDst)
        try {
          await fs.link(task.canonicalDst, task.dst)
          return
        } catch (linkError) {
          if (linkError && (linkError.code === 'EXDEV' || linkError.code === 'EPERM' || linkError.code === 'ENOSYS')) {
            await fs.copyFile(task.src, task.dst)
            return
          }
          throw linkError
        }
      }
      if (error && (error.code === 'EXDEV' || error.code === 'EPERM' || error.code === 'ENOSYS')) {
        await fs.copyFile(task.src, task.dst)
        return
      }
      throw error
    }
  }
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
  const enqueueFileCopy = async (fileSource, fileDestination, canonicalDestination) => {
    while (queueSize >= MAX_QUEUE && firstError === null) {
      await new Promise(resolve => {
        spaceWaiter = resolve
      })
    }
    if (firstError !== null) return
    queue[(queueHead + queueSize) % MAX_QUEUE] = {
      src: fileSource,
      dst: fileDestination,
      canonicalDst: canonicalDestination,
    }
    queueSize++
    if (idleWorkers.length > 0) idleWorkers.pop()()
  }
  const createUnprivilegedError = message => {
    const error = new Error(message)
    error.code = 'EPERM'
    return error
  }
  const copyLink = async (linkSource, linkDestination, materializeDepth) => {
    const [readlinkResult, statResult] = await Promise.allSettled([
      fs.readlink(linkSource),
      fs.stat(linkSource),
    ])
    if (readlinkResult.status === 'rejected') throw readlinkResult.reason
    const linkTarget = readlinkResult.value
    const target = statResult.status === 'fulfilled' ? statResult.value : null
    if (target && !target.isDirectory()) {
      if (fileSymlinksUnsupported) {
        await enqueueFileCopy(linkSource, linkDestination, null)
        return
      }
      try {
        await fs.symlink(linkTarget, linkDestination, 'file')
      } catch (error) {
        if (error && error.code === 'EPERM') {
          fileSymlinksUnsupported = true
          await enqueueFileCopy(linkSource, linkDestination, null)
        } else {
          throw error
        }
      }
      return
    }
    if (target && target.isDirectory()) {
      const resolvedTarget = path.resolve(path.dirname(linkSource), linkTarget)
      // Windows NTFS junctions cannot target UNC shares or mapped network drives.
      if ((await isRemoteTarget(linkTarget)) || (await isRemoteTarget(resolvedTarget))) {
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
        if (materializeDepth >= MAX_MATERIALIZE_DEPTH) {
          throw createUnprivilegedError(
            'Exceeded maximum nested directory symlink materialization depth without symlink privileges'
          )
        }
        const parentDir = path.dirname(linkSource)
        const addedParent = !activeMaterializeChain.has(parentDir)
        if (addedParent) activeMaterializeChain.add(parentDir)
        try {
          await walkDirectory(resolvedTarget, linkDestination, materializeDepth + 1)
        } finally {
          if (addedParent) activeMaterializeChain.delete(parentDir)
        }
        return
      }
      await fs.symlink(resolvedTarget, linkDestination, 'junction')
      return
    }
    // Dangling link: inspect actual OS reparse point type instead of guessing from linkTarget text.
    const linkKind =
      windowsProbe && windowsProbe.inspectLinkType
        ? await windowsProbe.inspectLinkType(linkSource)
        : 'file'
    if (linkKind === 'junction') {
      if (await isRemoteTarget(linkTarget)) {
        await fs.symlink(linkTarget, linkDestination, 'dir')
        return
      }
      await fs.symlink(linkTarget, linkDestination, 'junction')
      return
    }
    if (linkKind === 'dir') {
      const resolvedTarget = path.resolve(path.dirname(linkSource), linkTarget)
      if ((await isRemoteTarget(linkTarget)) || (await isRemoteTarget(resolvedTarget))) {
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
  const walkDirectory = async (dirSource, dirDestination, materializeDepth) => {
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
        if (materializeDepth > 0 && ++materializedEntryCount > MAX_MATERIALIZED_ENTRIES) {
          throw createUnprivilegedError(
            'Exceeded materialized directory alias entry limit without symlink privileges'
          )
        }
        const childSrc = path.join(dirSource, entry.name)
        const childDst = path.join(dirDestination, entry.name)
        const canonicalDst =
          materializeDepth > 0 && isInside(rootSource, childSrc)
            ? path.join(rootDestination, path.relative(rootSource, childSrc))
            : null
        if (entry.isSymbolicLink()) {
          await copyLink(childSrc, childDst, materializeDepth)
          continue
        }
        if (entry.isDirectory()) {
          await walkDirectory(childSrc, childDst, materializeDepth)
          continue
        }
        if (entry.isFile()) {
          await enqueueFileCopy(childSrc, childDst, canonicalDst)
          continue
        }
        const entryStat = await fs.lstat(childSrc)
        if (firstError !== null) break
        if (entryStat.isSymbolicLink()) {
          await copyLink(childSrc, childDst, materializeDepth)
        } else if (entryStat.isDirectory()) {
          await walkDirectory(childSrc, childDst, materializeDepth)
        } else {
          await enqueueFileCopy(childSrc, childDst, canonicalDst)
        }
      }
    } finally {
      if (dir) await dir.close().catch(() => {})
    }
  }
  try {
    const metadata = await fs.lstat(rootSource)
    if (!metadata.isDirectory() && !metadata.isSymbolicLink()) {
      await fs.mkdir(path.dirname(rootDestination), { recursive: true })
      await fs.copyFile(rootSource, rootDestination)
      return
    }
    const producer = async () => {
      try {
        if (metadata.isSymbolicLink()) {
          await fs.mkdir(path.dirname(rootDestination), { recursive: true })
          await copyLink(rootSource, rootDestination, 0)
        } else {
          await walkDirectory(rootSource, rootDestination, 0)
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
          await copyOrHardlinkFile(task)
        } catch (error) {
          fail(error)
        }
      }
    }
    await Promise.all([producer(), ...Array.from({ length: CONCURRENCY }, worker)])
    if (firstError !== null) throw firstError
  } finally {
    if (windowsProbe && windowsProbe.close) await windowsProbe.close().catch(() => {})
  }
}`

const WINDOWS_PROBE = `function createWindowsProbe() {
  const path = require('node:path')
  const { spawn } = require('node:child_process')
  let child = null
  let buffer = ''
  let pending = null
  let closed = false
  const ensureChild = () => {
    if (child) return child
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
    const command = [
      '$utf8 = [System.Text.Encoding]::UTF8',
      'while ($null -ne ($line = [Console]::In.ReadLine())) {',
      "  if ($line -eq 'Q') { break }",
      "  $parts = $line.Split(' ')",
      "  if ($parts[0] -eq 'D') {",
      "    $t = [System.IO.DriveInfo]::new($parts[1]).DriveType",
      "    if ($t -eq [System.IO.DriveType]::Network) { [Console]::Out.WriteLine('network') } else { [Console]::Out.WriteLine('local') }",
      "  } elseif ($parts[0] -eq 'L') {",
      '    $d = $utf8.GetString([Convert]::FromBase64String($parts[1]))',
      '    $n = $utf8.GetString([Convert]::FromBase64String($parts[2]))',
      '    $p = $utf8.GetString([Convert]::FromBase64String($parts[3]))',
      '    $e = Get-ChildItem -LiteralPath $d -Filter $n -Force -ErrorAction SilentlyContinue | Select-Object -First 1',
      "    if ($e -and $e.LinkType -eq 'Junction') { [Console]::Out.WriteLine('junction') }",
      "    elseif ($e -and (($e.Attributes -band [System.IO.FileAttributes]::Directory) -ne 0)) { [Console]::Out.WriteLine('dir') }",
      "    elseif ($e) { [Console]::Out.WriteLine('file') }",
      "    elseif (([System.IO.File]::GetAttributes($p) -band [System.IO.FileAttributes]::Directory) -ne 0) { [Console]::Out.WriteLine('dir') }",
      "    else { [Console]::Out.WriteLine('file') }",
      '  }',
      '  [Console]::Out.Flush()',
      '}',
    ].join('\\n')
    child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      buffer += chunk
      const newline = buffer.indexOf('\\n')
      if (newline < 0) return
      const line = buffer.slice(0, newline).replace(/\\r$/, '')
      buffer = buffer.slice(newline + 1)
      if (pending) {
        const current = pending
        pending = null
        clearTimeout(current.timer)
        current.resolve(line)
      }
    })
    const rejectPending = error => {
      if (!pending) return
      const current = pending
      pending = null
      clearTimeout(current.timer)
      current.reject(error)
    }
    child.on('error', rejectPending)
    child.on('exit', code => {
      child = null
      rejectPending(new Error('Windows link probe exited unexpectedly with code ' + code))
    })
    return child
  }
  const query = payload =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error('Windows link probe is closed'))
        return
      }
      const proc = ensureChild()
      const timer = setTimeout(() => {
        if (pending && pending.resolve === resolve) {
          pending = null
          try { proc.kill() } catch {}
          reject(new Error('Windows link probe timed out'))
        }
      }, 30_000)
      pending = { resolve, reject, timer }
      proc.stdin.write(payload + '\\n')
    })
  const b64 = value => Buffer.from(value, 'utf8').toString('base64')
  return {
    async inspectLinkType(linkPath) {
      const kind = await query(
        'L ' + b64(path.dirname(linkPath)) + ' ' + b64(path.basename(linkPath)) + ' ' + b64(linkPath)
      )
      if (kind === 'junction' || kind === 'dir' || kind === 'file') return kind
      throw new Error('Unable to determine Windows link type: ' + kind)
    },
    async isNetworkDrive(driveLetter) {
      const result = await query('D ' + driveLetter)
      return result === 'network'
    },
    async close() {
      closed = true
      if (!child) return
      const proc = child
      child = null
      await new Promise(resolve => {
        const timer = setTimeout(() => {
          try { proc.kill() } catch {}
          resolve()
        }, 2_000)
        proc.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
        try {
          proc.stdin.end('Q\\n')
        } catch {
          try { proc.kill() } catch {}
          clearTimeout(timer)
          resolve()
        }
      })
    },
  }
}`

// Electron's patched fs sees app.asar as a virtual directory. Do not disable ASAR
// in the running host: concurrent imports and renderer requests must keep working.
// The isolated child operates on physical archives without loading release code.
const SCRIPT = `
${WINDOWS_COPY_TREE}
${WINDOWS_PROBE}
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
    await copyWindowsTree(source, destination, fs, require('node:path'), createWindowsProbe())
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
interface WindowsProbe {
  inspectLinkType?: (linkPath: string) => Promise<WindowsLinkKind>
  isNetworkDrive?: (driveLetter: string) => Promise<boolean>
  close?: () => Promise<void>
}
type WindowsCopyFs = Pick<
  typeof fsPromises,
  | 'constants'
  | 'copyFile'
  | 'link'
  | 'lstat'
  | 'mkdir'
  | 'opendir'
  | 'readlink'
  | 'stat'
  | 'symlink'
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
  windowsProbe?: WindowsProbe
) => Promise<void>

let compiledWindowsCopyTree: WindowsCopyTree | null = null

export const copyWindowsReleaseTree = (
  source: string,
  destination: string,
  fs: WindowsCopyFs = fsPromises,
  path: WindowsCopyPath = pathModule,
  windowsProbe?: WindowsProbe
): Promise<void> => {
  compiledWindowsCopyTree ??= runInThisContext(`(${WINDOWS_COPY_TREE})`) as WindowsCopyTree
  return compiledWindowsCopyTree(source, destination, fs, path, windowsProbe)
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
