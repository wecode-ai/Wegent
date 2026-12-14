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
// reparse type), and rewrite unprivileged internal relative directory links as
// NTFS junctions anchored to the post-rename finalDestination.
const WINDOWS_COPY_TREE = `async function copyWindowsTree(
  source,
  destination,
  fs,
  path,
  windowsProbe,
  finalDestination
) {
  const CONCURRENCY = 32
  const MAX_QUEUE = 64
  const normalizeLocalPath = targetPath =>
    /^\\\\\\\\\\?\\\\[A-Za-z]:[\\\\/]/.test(targetPath) ? targetPath.slice(4) : targetPath
  const rootSource = path.resolve(normalizeLocalPath(source))
  const rootDestination = path.resolve(normalizeLocalPath(destination))
  const rootFinalDestination = path.resolve(normalizeLocalPath(finalDestination || destination))
  const realRootSource = path.resolve(
    normalizeLocalPath(await fs.realpath(rootSource).catch(() => rootSource))
  )
  let fileSymlinksUnsupported = false
  let dirSymlinksUnsupported = false
  const networkDriveCache = new Map()
  const isInside = (parent, child) => {
    const rel = path.relative(parent, child)
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
  }
  const relocateIfInside = (targetPath, rootDir) => {
    const normalizedPath = normalizeLocalPath(targetPath)
    if (!path.isAbsolute(normalizedPath)) return null
    const resolved = path.resolve(normalizedPath)
    if (!isInside(rootDir, resolved)) return null
    const rel = path.relative(rootDir, resolved)
    return rel ? path.join(rootFinalDestination, rel) : rootFinalDestination
  }
  const relocateInternalTarget = targetPath =>
    relocateIfInside(targetPath, rootSource) ??
    (realRootSource !== rootSource ? relocateIfInside(targetPath, realRootSource) : null)
  const relocateDanglingTarget = async targetPath => {
    const direct = relocateInternalTarget(targetPath)
    if (direct) return direct
    const normalizedPath = normalizeLocalPath(targetPath)
    if (!path.isAbsolute(normalizedPath)) return null
    const resolved = path.resolve(normalizedPath)
    const parent = path.dirname(resolved)
    if (parent === resolved) return null
    const realParent = await fs.realpath(parent).catch(() => null)
    if (!realParent) return null
    return relocateInternalTarget(path.join(realParent, path.basename(resolved)))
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
  const createLocalJunction = async (targetPath, linkDestination) => {
    if (await isRemoteTarget(targetPath)) {
      throw createUnprivilegedError('EPERM: operation not permitted, symlink')
    }
    await fs.symlink(targetPath, linkDestination, 'junction')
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
      // Windows NTFS junctions cannot target UNC shares or mapped network drives.
      if ((await isRemoteTarget(linkTarget)) || (await isRemoteTarget(resolvedTarget))) {
        await fs.symlink(linkTarget, linkDestination, 'dir')
        return
      }
      if (path.isAbsolute(linkTarget)) {
        const relocated =
          relocateInternalTarget(linkTarget) ??
          relocateInternalTarget(await fs.realpath(linkSource).catch(() => linkTarget))
        await fs.symlink(relocated ?? linkTarget, linkDestination, 'junction')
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
      // Unprivileged fallback for relative directory links: resolve through any intermediate
      // junctions, anchoring targets inside source to finalDestination so staging->target
      // rename keeps every alias (including duplicate aliases and multi-layer DAGs) live.
      const realTarget = await fs.realpath(linkSource).catch(() => resolvedTarget)
      const junctionTarget = relocateInternalTarget(realTarget) ?? realTarget
      await createLocalJunction(junctionTarget, linkDestination)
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
      const relocated = await relocateDanglingTarget(linkTarget)
      await fs.symlink(relocated ?? linkTarget, linkDestination, 'junction')
      return
    }
    if (linkKind === 'dir') {
      const resolvedTarget = path.resolve(path.dirname(linkSource), linkTarget)
      if ((await isRemoteTarget(linkTarget)) || (await isRemoteTarget(resolvedTarget))) {
        await fs.symlink(linkTarget, linkDestination, 'dir')
        return
      }
      const relocatedTarget = await relocateDanglingTarget(resolvedTarget)
      if (!dirSymlinksUnsupported) {
        try {
          await fs.symlink(
            path.isAbsolute(linkTarget) ? (relocatedTarget ?? linkTarget) : linkTarget,
            linkDestination,
            'dir'
          )
          return
        } catch (error) {
          if (error && error.code === 'EPERM') dirSymlinksUnsupported = true
          else throw error
        }
      }
      await createLocalJunction(relocatedTarget ?? resolvedTarget, linkDestination)
      return
    }
    await fs.symlink(linkTarget, linkDestination, 'file')
  }
  const walkDirectory = async (dirSource, dirDestination) => {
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
          await walkDirectory(childSrc, childDst)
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
          await walkDirectory(childSrc, childDst)
        } else {
          await enqueueFileCopy(childSrc, childDst)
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
          await copyLink(rootSource, rootDestination)
        } else {
          await walkDirectory(rootSource, rootDestination)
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
      stdio: ['pipe', 'pipe', 'ignore'],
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
    child.on('error', error => {
      child = null
      rejectPending(error)
    })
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
      const systemDrive = /^[A-Za-z]:/.test(process.env.SystemDrive || '')
        ? process.env.SystemDrive[0].toUpperCase()
        : null
      if (systemDrive && driveLetter.toUpperCase() === systemDrive) return false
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
  const [operation, source, destination, tarModule, finalDestination] = process.argv.slice(1)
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
      createWindowsProbe(),
      finalDestination || destination
    )
  }
  else if (operation === 'copy') await fs.cp(source, destination, {
    recursive:true,
    verbatimSymlinks:true,
  })
  else if (operation === 'remove') {
    const budgetMs = Number(finalDestination)
    const retryDeadline = Date.now() + (Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : 1_000)
    const retryable = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM'])
    for (let attempt = 1; ; attempt += 1) {
      try {
        await fs.rm(source, {recursive:true,force:true,maxRetries:0})
        break
      } catch (error) {
        const delayMs = 100 * attempt
        if (!retryable.has(error?.code) || attempt > 3 || Date.now() + delayMs > retryDeadline)
          throw error
        await new Promise(resolve => setTimeout(resolve, delayMs))
      }
    }
  }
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
  'copyFile' | 'lstat' | 'mkdir' | 'opendir' | 'readlink' | 'realpath' | 'stat' | 'symlink'
>
type WindowsCopyPath = Pick<
  typeof pathModule,
  'basename' | 'dirname' | 'isAbsolute' | 'join' | 'relative' | 'resolve' | 'sep'
>
type WindowsCopyTree = (
  source: string,
  destination: string,
  fs: WindowsCopyFs,
  path: WindowsCopyPath,
  windowsProbe?: WindowsProbe,
  finalDestination?: string
) => Promise<void>

let compiledWindowsCopyTree: WindowsCopyTree | null = null

export const copyWindowsReleaseTree = (
  source: string,
  destination: string,
  fs: WindowsCopyFs = fsPromises,
  path: WindowsCopyPath = pathModule,
  windowsProbe?: WindowsProbe,
  finalDestination?: string
): Promise<void> => {
  compiledWindowsCopyTree ??= runInThisContext(`(${WINDOWS_COPY_TREE})`) as WindowsCopyTree
  return compiledWindowsCopyTree(source, destination, fs, path, windowsProbe, finalDestination)
}

interface ExecFileFailure extends Error {
  code?: number | string | null
  signal?: NodeJS.Signals | null
  killed?: boolean
  stdout?: string
  stderr?: string
}

function formatPhysicalOperationError(
  operation: 'copy' | 'extract' | 'remove',
  source: string,
  destination: string,
  error: unknown,
  timeoutMs: number
): Error {
  const target = destination ? `${source} -> ${destination}` : source
  const failure = error as ExecFileFailure | null
  const stderr = typeof failure?.stderr === 'string' ? failure.stderr.trim() : ''
  const stdout = typeof failure?.stdout === 'string' ? failure.stdout.trim() : ''
  let detail = stderr || stdout
  if (!detail) {
    if (failure?.killed && failure.signal === 'SIGTERM')
      detail = `process timed out after ${timeoutMs}ms`
    else if (failure?.killed && failure.signal) detail = `process terminated (${failure.signal})`
    else if (failure?.signal) detail = `process exited with signal ${failure.signal}`
    else if (typeof failure?.code === 'number') detail = `process exited with code ${failure.code}`
    else if (failure instanceof Error && !failure.message.includes('--eval'))
      detail = failure.message
    else detail = 'unknown error'
  }
  return new Error(`Physical release ${operation} failed for ${target}: ${detail}`, {
    cause: error,
  })
}

async function physicalOperation(
  operation: 'copy' | 'extract' | 'remove',
  source: string,
  destination = '',
  finalDestination = '',
  timeoutMs = 300_000
): Promise<void> {
  const boundedTimeoutMs = Math.max(1, Math.ceil(timeoutMs))
  try {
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
        finalDestination,
      ],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        timeout: boundedTimeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      }
    )
  } catch (error) {
    throw formatPhysicalOperationError(operation, source, destination, error, boundedTimeoutMs)
  }
}

export const copyPhysicalRelease = (
  source: string,
  destination: string,
  options: { finalDestination?: string } = {}
): Promise<void> => physicalOperation('copy', source, destination, options.finalDestination ?? '')
export const extractPhysicalRelease = (source: string, destination: string): Promise<void> =>
  physicalOperation('extract', source, destination)
export const removePhysicalRelease = (
  source: string,
  options: { timeoutMs?: number; retryBudgetMs?: number } = {}
): Promise<void> => {
  const timeoutMs = options.timeoutMs ?? 300_000
  const retryBudgetMs =
    options.retryBudgetMs ?? Math.min(1_000, Math.max(0, Math.floor(timeoutMs - 200)))
  return physicalOperation('remove', source, '', String(retryBudgetMs), timeoutMs)
}
