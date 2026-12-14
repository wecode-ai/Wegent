import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  copyFile,
  lstat,
  mkdir,
  opendir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { atomicReleaseWrite, optionalText } from './release-store.js'
import { copyPhysicalRelease, removePhysicalRelease } from './physical-release-files.js'
import { recordReleaseDiagnostic } from './release-diagnostics.js'

const PROFILE_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'cordis.patch.yml',
  '.wework-core-plugins.json',
]

export function currentCoreProfile(dataDirectory: string): string {
  return join(dataDirectory, 'dsh-core', 'profiles', 'wework-core')
}

export async function profileRevision(profile: string): Promise<string> {
  const hash = createHash('sha256')
  for (const name of PROFILE_FILES)
    hash
      .update(name)
      .update('\0')
      .update((await optionalText(join(profile, name))) ?? '')
      .update('\0')
  return hash.digest('hex')
}

export async function cloneReleaseProfile(
  source: string,
  target: string,
  options: { finalDestination?: string } = {}
): Promise<string> {
  const realSource = await realpath(source)
  await resumePendingProfileRelocation(realSource)
  const before = await profileRevision(source)
  await removePhysicalRelease(target)
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  await copyPhysicalRelease(realSource, target, options)
  if (before !== (await profileRevision(source)))
    throw new Error('Plugins changed while preparing the update; prepare again')
  return before
}

const RELOCATION_JOURNAL = '.wework-profile-relocation.json'
const RELOCATION_TX_PREFIX = '.wework-profile-relocation-'

interface RelocationJournal {
  version: 2
  oldRoots: string[]
  target: string
  txDir: string
}

const isValidTxDirName = (name: string): boolean =>
  name.startsWith(RELOCATION_TX_PREFIX) &&
  name.length > RELOCATION_TX_PREFIX.length &&
  !/[\\/]/.test(name) &&
  !name.includes('..')

const comparePath = (value: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? value.toLowerCase() : value

const pathsEqual = (a: string, b: string, platform: NodeJS.Platform): boolean =>
  comparePath(resolve(normalizeLocalPath(a)), platform) ===
  comparePath(resolve(normalizeLocalPath(b)), platform)

const isStrictlyInside = (root: string, candidate: string, platform: NodeJS.Platform): boolean => {
  const rel = relative(
    comparePath(resolve(normalizeLocalPath(root)), platform),
    comparePath(resolve(normalizeLocalPath(candidate)), platform)
  )
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

const normalizeLocalPath = (targetPath: string): string =>
  /^\\\\\?\\[A-Za-z]:[\\/]/.test(targetPath) ? targetPath.slice(4) : targetPath

const isUncPath = (targetPath: string): boolean =>
  /^(?:\\\\\?\\UNC[\\/]|(?:\\\\|\/\/)(?!\?[\\/]))/i.test(targetPath)

function normalizeRoots(roots: string[], exclude: string): string[] {
  const seen = new Set<string>([exclude])
  const result: string[] = []
  for (const root of roots) {
    const normalized = resolve(normalizeLocalPath(root))
    if (seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

async function collectOldProfileRoots(pointer: string, realSource: string): Promise<string[]> {
  const roots = [realSource, pointer]
  const realPointerParent = await realpath(dirname(pointer)).catch(() => null)
  if (realPointerParent) roots.push(join(realPointerParent, basename(pointer)))
  const metadata = await lstat(pointer).catch(() => null)
  if (metadata?.isSymbolicLink()) {
    const linkTarget = await readlink(pointer).catch(() => null)
    if (linkTarget) roots.push(resolve(dirname(pointer), normalizeLocalPath(linkTarget)))
  }
  return roots
}

interface DanglingLinkProbe {
  inspect: (linkPath: string) => Promise<'junction' | 'dir' | 'file'>
  close: () => Promise<void>
}

function createWindowsDanglingLinkProbe(): DanglingLinkProbe {
  let child: ReturnType<typeof spawn> | null = null
  let buffer = ''
  let pending: {
    resolve: (value: string) => void
    reject: (error: Error) => void
    timer: NodeJS.Timeout
  } | null = null
  let closed = false

  const ensureChild = () => {
    if (child) return child
    const systemRoot = process.env.SystemRoot
    if (!systemRoot || !isAbsolute(systemRoot)) return null
    const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const command = [
      '$utf8 = [System.Text.Encoding]::UTF8',
      'while ($null -ne ($line = [Console]::In.ReadLine())) {',
      "  if ($line -eq 'Q') { break }",
      "  $parts = $line.Split(' ')",
      '  $d = $utf8.GetString([Convert]::FromBase64String($parts[0]))',
      '  $n = $utf8.GetString([Convert]::FromBase64String($parts[1]))',
      '  $e = Get-ChildItem -LiteralPath $d -Filter $n -Force -ErrorAction SilentlyContinue | Select-Object -First 1',
      "  if ($e -and $e.LinkType -eq 'Junction') { [Console]::Out.WriteLine('junction') }",
      "  elseif ($e -and (($e.Attributes -band [System.IO.FileAttributes]::Directory) -ne 0)) { [Console]::Out.WriteLine('dir') }",
      "  elseif ($e) { [Console]::Out.WriteLine('file') }",
      "  else { [Console]::Out.WriteLine('junction') }",
      '  [Console]::Out.Flush()',
      '}',
    ].join('\n')
    const proc = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    })
    proc.stdin?.on('error', () => {})
    proc.stdout?.setEncoding('utf8')
    proc.stdout?.on('data', (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const line = buffer.slice(0, newline).replace(/\r$/, '')
      buffer = buffer.slice(newline + 1)
      if (pending) {
        const current = pending
        pending = null
        clearTimeout(current.timer)
        current.resolve(line)
      }
    })
    const rejectPending = (error: Error) => {
      if (!pending) return
      const current = pending
      pending = null
      clearTimeout(current.timer)
      current.reject(error)
    }
    proc.on('error', error => {
      child = null
      rejectPending(error)
    })
    proc.on('exit', code => {
      child = null
      rejectPending(new Error(`Windows dangling link probe exited with code ${code}`))
    })
    child = proc
    return proc
  }

  const terminate = (proc: ReturnType<typeof spawn>) => {
    try {
      proc.kill()
    } catch {
      // Process already exited.
    }
  }
  const b64 = (value: string) => Buffer.from(value, 'utf8').toString('base64')
  let inspectChain: Promise<unknown> = Promise.resolve()
  const runInspect = async (linkPath: string): Promise<'junction' | 'dir' | 'file'> => {
    if (closed) return 'junction'
    const proc = ensureChild()
    if (!proc || !proc.stdin) return 'junction'
    const kind = await new Promise<string>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (pending && pending.resolve === resolvePromise) {
          pending = null
          terminate(proc)
          rejectPromise(new Error('Windows dangling link probe timed out'))
        }
      }, 30_000)
      pending = { resolve: resolvePromise, reject: rejectPromise, timer }
      proc.stdin!.write(`${b64(dirname(linkPath))} ${b64(basename(linkPath))}\n`)
    })
    return kind === 'dir' || kind === 'file' ? kind : 'junction'
  }
  return {
    inspect(linkPath) {
      const next = inspectChain.then(
        () => runInspect(linkPath),
        () => runInspect(linkPath)
      )
      inspectChain = next.catch(() => {})
      return next
    },
    async close() {
      closed = true
      const proc = child
      child = null
      if (!proc) return
      await new Promise<void>(resolvePromise => {
        const timer = setTimeout(() => {
          terminate(proc)
          resolvePromise()
        }, 2_000)
        proc.once('exit', () => {
          clearTimeout(timer)
          resolvePromise()
        })
        try {
          proc.stdin?.end('Q\n')
        } catch {
          terminate(proc)
          clearTimeout(timer)
          resolvePromise()
        }
      })
    },
  }
}

interface LinkPrivilegeState {
  dirSymlinksUnsupported: boolean
  fileSymlinksUnsupported: boolean
}

export interface RelocateProfileLinkOps {
  copyFile: typeof copyFile
  lstat: typeof lstat
  mkdir: typeof mkdir
  opendir: typeof opendir
  readFile: typeof readFile
  readlink: typeof readlink
  realpath: typeof realpath
  rename: typeof rename
  rm: typeof rm
  symlink: typeof symlink
  unlink: typeof unlink
  writeFile: typeof writeFile
}

const defaultRelocateOps = (): RelocateProfileLinkOps => ({
  copyFile,
  lstat,
  mkdir,
  opendir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
})

async function statOptional(
  path: string,
  ops: Pick<RelocateProfileLinkOps, 'lstat'>
): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await ops.lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function readRegularFileUtf8(
  path: string,
  ops: Pick<RelocateProfileLinkOps, 'lstat' | 'readFile'>,
  label: string
): Promise<string | null> {
  const stat = await statOptional(path, ops)
  if (!stat) return null
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`${label} is not a regular file`)
  }
  try {
    return await ops.readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function unlinkIfPresent(path: string, ops: RelocateProfileLinkOps): Promise<void> {
  try {
    await ops.unlink(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function verifyTxDirWithinRoot(
  realTargetRoot: string,
  txDirName: string,
  txDirPath: string,
  ops: RelocateProfileLinkOps,
  platform: NodeJS.Platform
): Promise<boolean> {
  const txStat = await statOptional(txDirPath, ops)
  if (!txStat) return false
  if (txStat.isSymbolicLink() || !txStat.isDirectory()) {
    throw new Error('Relocation transaction directory is not a real directory')
  }
  const realTxDir = resolve(normalizeLocalPath(await ops.realpath(txDirPath)))
  if (
    !pathsEqual(dirname(realTxDir), realTargetRoot, platform) ||
    comparePath(basename(realTxDir), platform) !== comparePath(txDirName, platform)
  ) {
    throw new Error('Relocation transaction directory resolves outside the profile root')
  }
  return true
}

async function resolvePhysicalPathWithinRoot(
  realTargetRoot: string,
  relPath: string,
  txDirName: string,
  ops: RelocateProfileLinkOps,
  platform: NodeJS.Platform
): Promise<string | null> {
  if (!relPath || isAbsolute(normalizeLocalPath(relPath))) return null
  const candidate = resolve(realTargetRoot, relPath)
  if (!isStrictlyInside(realTargetRoot, candidate, platform)) return null
  const rel = relative(realTargetRoot, candidate)
  const segments = rel.split(/[\\/]+/).filter(Boolean)
  if (segments.length === 0 || segments.some(segment => segment === '.' || segment === '..')) {
    return null
  }
  if (comparePath(segments[0], platform) === comparePath(txDirName, platform)) return null
  let current = realTargetRoot
  for (let index = 0; index < segments.length - 1; index++) {
    current = join(current, segments[index])
    const segStat = await statOptional(current, ops)
    if (!segStat || segStat.isSymbolicLink() || !segStat.isDirectory()) return null
  }
  const realParent = resolve(normalizeLocalPath(await ops.realpath(current)))
  if (
    !pathsEqual(realParent, realTargetRoot, platform) &&
    !isStrictlyInside(realTargetRoot, realParent, platform)
  ) {
    return null
  }
  return join(realParent, segments[segments.length - 1])
}

async function replaceProfileLink(
  entryPath: string,
  targetRoot: string,
  txDirPath: string,
  ensureTxDir: () => Promise<void>,
  target: string,
  resolvedFileSource: string | null,
  kind: 'dir' | 'file' | 'missing',
  probe: DanglingLinkProbe,
  privileges: LinkPrivilegeState,
  ops: RelocateProfileLinkOps,
  platform: NodeJS.Platform
): Promise<void> {
  await ensureTxDir()
  const slotId = randomUUID()
  const metaPath = join(txDirPath, `${slotId}.meta`)
  const newPath = join(txDirPath, `${slotId}.new`)
  const oldPath = join(txDirPath, `${slotId}.old`)
  let linkType: 'junction' | 'dir' | 'file' = platform === 'win32' ? 'junction' : 'dir'
  if (kind === 'file') {
    linkType = 'file'
  } else if (kind === 'missing' && platform === 'win32') {
    linkType = await probe.inspect(entryPath)
    if (linkType === 'dir' && privileges.dirSymlinksUnsupported) linkType = 'junction'
  }
  const fileCopySource = resolvedFileSource ?? target
  let swapped = false
  let parked = false
  let restored = false
  try {
    if (platform === 'win32') {
      const relPath = relative(targetRoot, entryPath)
      await ops.writeFile(metaPath, JSON.stringify({ relPath }), { mode: 0o600 })
    }
    if (platform === 'win32' && kind === 'file' && privileges.fileSymlinksUnsupported) {
      await ops.copyFile(fileCopySource, newPath)
    } else {
      try {
        await ops.symlink(target, newPath, linkType)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (platform === 'win32' && code === 'EPERM' && linkType === 'dir') {
          privileges.dirSymlinksUnsupported = true
          await ops.symlink(target, newPath, 'junction')
        } else if (platform === 'win32' && code === 'EPERM' && kind === 'file') {
          privileges.fileSymlinksUnsupported = true
          await ops.copyFile(fileCopySource, newPath)
        } else {
          throw error
        }
      }
    }
    if (platform === 'win32') {
      // Park the original link inside the dedicated transaction directory before promoting
      // newPath so neither a transient error nor a hard crash can lose both links, and
      // user files outside txDir are never misidentified as temporary recovery entries.
      await ops.rename(entryPath, oldPath)
      parked = true
      try {
        await ops.rename(newPath, entryPath)
        swapped = true
      } catch (error) {
        try {
          await ops.rename(oldPath, entryPath)
          restored = true
        } catch {
          // Leave metaPath/oldPath/newPath intact in txDir so the next recovery retry can finish.
        }
        throw error
      }
      await unlinkIfPresent(oldPath, ops)
      await unlinkIfPresent(metaPath, ops)
    } else {
      await ops.rename(newPath, entryPath)
      swapped = true
    }
  } finally {
    if (!swapped && (!parked || restored)) {
      await unlinkIfPresent(newPath, ops).catch(() => {})
      if (platform === 'win32') await unlinkIfPresent(metaPath, ops).catch(() => {})
    }
  }
}

async function recoverTransactionDir(
  realTargetRoot: string,
  txDirName: string,
  txDirPath: string,
  ops: RelocateProfileLinkOps,
  platform: NodeJS.Platform
): Promise<void> {
  if (!(await verifyTxDirWithinRoot(realTargetRoot, txDirName, txDirPath, ops, platform))) return
  let dir: Awaited<ReturnType<typeof opendir>>
  try {
    dir = await ops.opendir(txDirPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const slots = new Map<string, { hasMeta: boolean; hasNew: boolean; hasOld: boolean }>()
  try {
    for (;;) {
      const entry = await dir.read()
      if (!entry) break
      const match = /^(.+)\.(meta|new|old)$/.exec(entry.name)
      if (!match) continue
      const [, slotId, kind] = match
      const slot = slots.get(slotId) ?? { hasMeta: false, hasNew: false, hasOld: false }
      if (kind === 'meta') slot.hasMeta = true
      else if (kind === 'new') slot.hasNew = true
      else slot.hasOld = true
      slots.set(slotId, slot)
    }
  } finally {
    await dir.close().catch(() => {})
  }
  for (const [slotId, slot] of slots) {
    const metaPath = join(txDirPath, `${slotId}.meta`)
    const newPath = join(txDirPath, `${slotId}.new`)
    const oldPath = join(txDirPath, `${slotId}.old`)
    let relPath: string | null = null
    if (slot.hasMeta) {
      const rawMeta = await readRegularFileUtf8(metaPath, ops, 'Relocation slot metadata')
      if (rawMeta !== null) {
        try {
          const parsed = JSON.parse(rawMeta) as { relPath?: unknown }
          if (typeof parsed.relPath === 'string' && parsed.relPath.length > 0) {
            relPath = parsed.relPath
          }
        } catch {
          // Malformed metadata: preserve backups if an original link was already parked.
        }
      }
    }
    if (!relPath) {
      if (slot.hasOld) {
        throw new Error('Cannot recover parked relocation backup with missing or invalid metadata')
      }
      if (slot.hasNew) await unlinkIfPresent(newPath, ops)
      if (slot.hasMeta) await unlinkIfPresent(metaPath, ops)
      continue
    }
    const originalPath = await resolvePhysicalPathWithinRoot(
      realTargetRoot,
      relPath,
      txDirName,
      ops,
      platform
    )
    if (!originalPath) {
      throw new Error('Relocation backup target resolves outside the physical profile tree')
    }
    const existingOriginal = await statOptional(originalPath, ops)
    if (existingOriginal) {
      if (slot.hasNew) await unlinkIfPresent(newPath, ops)
      if (slot.hasOld) await unlinkIfPresent(oldPath, ops)
      await unlinkIfPresent(metaPath, ops)
    } else if (slot.hasNew) {
      await ops.rename(newPath, originalPath)
      if (slot.hasOld) await unlinkIfPresent(oldPath, ops)
      await unlinkIfPresent(metaPath, ops)
    } else if (slot.hasOld) {
      await ops.rename(oldPath, originalPath)
      await unlinkIfPresent(metaPath, ops)
    } else {
      await unlinkIfPresent(metaPath, ops)
    }
  }
}

/** Relocate absolute links inside a moved profile directory so rollback keeps nested aliases valid. */
export async function relocateInternalProfileLinks(
  directory: string,
  oldRoots: string[],
  newRoot: string,
  options: {
    ops?: Partial<RelocateProfileLinkOps>
    platform?: NodeJS.Platform
    probe?: DanglingLinkProbe
    txDir?: string
  } = {}
): Promise<void> {
  const ops: RelocateProfileLinkOps = { ...defaultRelocateOps(), ...options.ops }
  const platform = options.platform ?? process.platform
  const targetRoot = resolve(normalizeLocalPath(newRoot))
  const realTargetRoot = resolve(normalizeLocalPath(await ops.realpath(targetRoot)))
  const sourceRoots = normalizeRoots(oldRoots, targetRoot)
  if (sourceRoots.length === 0) return

  const LINK_CONCURRENCY = 16
  const ownedProbe = !options.probe
  const probe = options.probe ?? createWindowsDanglingLinkProbe()
  const txDirName =
    options.txDir && isValidTxDirName(options.txDir)
      ? options.txDir
      : `${RELOCATION_TX_PREFIX}${randomUUID()}`
  const txDirPath = join(targetRoot, txDirName)
  let txDirReady: Promise<void> | null = null
  const ensureTxDir = () => {
    if (!txDirReady) {
      txDirReady = (async () => {
        if (!(await verifyTxDirWithinRoot(realTargetRoot, txDirName, txDirPath, ops, platform))) {
          await ops.mkdir(txDirPath, { recursive: true, mode: 0o700 })
          await verifyTxDirWithinRoot(realTargetRoot, txDirName, txDirPath, ops, platform)
        }
      })()
    }
    return txDirReady
  }
  const privileges: LinkPrivilegeState = {
    dirSymlinksUnsupported: false,
    fileSymlinksUnsupported: false,
  }
  const activeSwaps = new Map<string, Promise<void>>()
  const lstatStable = async (path: string) => {
    const stat = await ops.lstat(path).catch(() => null)
    if (stat) return stat
    const inflight = activeSwaps.get(path)
    if (!inflight) return null
    await inflight.catch(() => {})
    return ops.lstat(path).catch(() => null)
  }
  const relocateTarget = (rawTarget: string): string | null => {
    if (isUncPath(rawTarget)) return null
    const normalized = normalizeLocalPath(rawTarget)
    if (!isAbsolute(normalized)) return null
    const resolved = resolve(normalized)
    for (const oldRoot of sourceRoots) {
      const rel = relative(oldRoot, resolved)
      if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
        return rel ? join(targetRoot, rel) : targetRoot
      }
    }
    return null
  }

  const resolveRelocatedTarget = async (
    candidate: string,
    depth = 0
  ): Promise<{ kind: 'dir' | 'file' | 'missing'; resolvedPath: string | null }> => {
    if (depth >= 64) return { kind: 'missing', resolvedPath: null }
    const direct = await lstatStable(candidate)
    if (direct) {
      if (direct.isDirectory()) return { kind: 'dir', resolvedPath: candidate }
      if (direct.isFile()) return { kind: 'file', resolvedPath: candidate }
      if (direct.isSymbolicLink()) {
        const nextRaw = await ops.readlink(candidate).catch(() => null)
        if (!nextRaw) return { kind: 'missing', resolvedPath: null }
        const next =
          relocateTarget(nextRaw) ?? resolve(dirname(candidate), normalizeLocalPath(nextRaw))
        return resolveRelocatedTarget(next, depth + 1)
      }
      return { kind: 'missing', resolvedPath: null }
    }
    // An intermediate directory segment inside targetRoot may still be an un-relocated junction
    // pointing into oldRoots while concurrent workers are still running. Resolve it in memory.
    const relFromTarget = relative(targetRoot, candidate)
    if (
      !relFromTarget ||
      relFromTarget === '..' ||
      relFromTarget.startsWith(`..${sep}`) ||
      isAbsolute(relFromTarget)
    ) {
      return { kind: 'missing', resolvedPath: null }
    }
    const segments = relFromTarget.split(/[\\/]+/).filter(Boolean)
    let current = targetRoot
    for (let index = 0; index < segments.length; index++) {
      current = join(current, segments[index])
      const segmentStat = await lstatStable(current)
      if (!segmentStat) return { kind: 'missing', resolvedPath: null }
      if (segmentStat.isSymbolicLink()) {
        const nextRaw = await ops.readlink(current).catch(() => null)
        if (!nextRaw) return { kind: 'missing', resolvedPath: null }
        const nextBase =
          relocateTarget(nextRaw) ?? resolve(dirname(current), normalizeLocalPath(nextRaw))
        const rest = segments.slice(index + 1)
        const nextPath = rest.length > 0 ? join(nextBase, ...rest) : nextBase
        return resolveRelocatedTarget(nextPath, depth + 1)
      }
    }
    return { kind: 'missing', resolvedPath: null }
  }

  const inFlight = new Set<Promise<void>>()
  let firstError: unknown = null
  const scheduleLink = async (entryPath: string): Promise<void> => {
    while (inFlight.size >= LINK_CONCURRENCY && firstError === null) {
      await Promise.race(inFlight).catch(() => {})
    }
    if (firstError !== null) return
    const task = (async () => {
      const rawTarget = await ops.readlink(entryPath)
      const relocated = relocateTarget(rawTarget)
      if (!relocated) return
      const { kind, resolvedPath } = await resolveRelocatedTarget(relocated)
      const swap = replaceProfileLink(
        entryPath,
        targetRoot,
        txDirPath,
        ensureTxDir,
        relocated,
        kind === 'file' ? resolvedPath : null,
        kind,
        probe,
        privileges,
        ops,
        platform
      )
      activeSwaps.set(entryPath, swap)
      try {
        await swap
      } finally {
        if (activeSwaps.get(entryPath) === swap) activeSwaps.delete(entryPath)
      }
    })().catch(error => {
      if (firstError === null) {
        firstError = error
        if (ownedProbe) void probe.close().catch(() => {})
      }
    })
    inFlight.add(task)
    void task.finally(() => {
      inFlight.delete(task)
    })
  }

  const walk = async (currentDir: string, isRoot: boolean): Promise<void> => {
    const dir = await ops.opendir(currentDir, { bufferSize: 128 })
    try {
      while (firstError === null) {
        const entry = await dir.read()
        if (!entry || firstError !== null) break
        if (isRoot && (entry.name === txDirName || entry.name === RELOCATION_JOURNAL)) continue
        const entryPath = join(currentDir, entry.name)
        let isLink = entry.isSymbolicLink()
        let isDir = entry.isDirectory()
        if (!isLink && !isDir && !entry.isFile()) {
          const metadata = await ops.lstat(entryPath)
          isLink = metadata.isSymbolicLink()
          isDir = metadata.isDirectory()
        }
        if (isLink) {
          await scheduleLink(entryPath)
        } else if (isDir) {
          await walk(entryPath, false)
        }
      }
    } finally {
      await dir.close().catch(() => {})
    }
  }

  try {
    await recoverTransactionDir(realTargetRoot, txDirName, txDirPath, ops, platform)
    await walk(directory, true)
  } catch (error) {
    if (firstError === null) firstError = error
  } finally {
    await Promise.allSettled(inFlight)
    if (ownedProbe) await probe.close().catch(() => {})
    if (firstError === null) {
      const safeTxDir = await verifyTxDirWithinRoot(
        realTargetRoot,
        txDirName,
        txDirPath,
        ops,
        platform
      ).catch(() => false)
      if (safeTxDir) {
        await ops.rm(txDirPath, { recursive: true, force: true }).catch(() => {})
      }
    }
  }
  if (firstError !== null) throw firstError
}

async function writeRelocationJournal(
  profileDir: string,
  oldRoots: string[],
  target: string
): Promise<void> {
  const normalizedTarget = resolve(normalizeLocalPath(target))
  const journal: RelocationJournal = {
    version: 2,
    oldRoots: normalizeRoots(oldRoots, normalizedTarget),
    target: normalizedTarget,
    txDir: `${RELOCATION_TX_PREFIX}${randomUUID()}`,
  }
  if (journal.oldRoots.length === 0) return
  await atomicReleaseWrite(join(profileDir, RELOCATION_JOURNAL), JSON.stringify(journal))
}

/** Resume or clear an interrupted profile relocation journal left by a previous crash or retry. */
export async function resumePendingProfileRelocation(profileDir: string): Promise<void> {
  const journalPath = join(profileDir, RELOCATION_JOURNAL)
  const ops = defaultRelocateOps()
  const raw = await readRegularFileUtf8(journalPath, ops, 'Relocation journal')
  if (raw === null) return
  let journal: RelocationJournal
  try {
    const parsed = JSON.parse(raw) as Partial<RelocationJournal>
    if (
      parsed.version !== 2 ||
      !Array.isArray(parsed.oldRoots) ||
      parsed.oldRoots.length === 0 ||
      !parsed.oldRoots.every((entry): entry is string => typeof entry === 'string') ||
      typeof parsed.target !== 'string' ||
      typeof parsed.txDir !== 'string' ||
      !isValidTxDirName(parsed.txDir)
    ) {
      throw new Error('Relocation journal is incomplete or invalid')
    }
    journal = {
      version: 2,
      oldRoots: parsed.oldRoots,
      target: parsed.target,
      txDir: parsed.txDir,
    }
  } catch (error) {
    throw new Error(
      `Cannot resume interrupted profile relocation: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    )
  }
  const platform = process.platform
  const current = resolve(normalizeLocalPath(profileDir))
  const realCurrent = resolve(normalizeLocalPath(await realpath(profileDir)))
  const oldSet = new Set(
    journal.oldRoots.map(entry => comparePath(resolve(normalizeLocalPath(entry)), platform))
  )
  // If profileDir is still at one of the pre-rename roots, the rename never happened.
  if (
    oldSet.has(comparePath(current, platform)) ||
    oldSet.has(comparePath(realCurrent, platform))
  ) {
    await unlinkIfPresent(journalPath, ops)
    return
  }
  // Verify the journal actually belongs to this profile directory before touching txDir or links.
  const journalTarget = resolve(normalizeLocalPath(journal.target))
  const realJournalTargetParent = await realpath(dirname(journalTarget)).catch(() => null)
  const realJournalTarget = realJournalTargetParent
    ? resolve(normalizeLocalPath(join(realJournalTargetParent, basename(journalTarget))))
    : journalTarget
  const matchesTarget =
    pathsEqual(journalTarget, current, platform) ||
    pathsEqual(journalTarget, realCurrent, platform) ||
    pathsEqual(realJournalTarget, current, platform) ||
    pathsEqual(realJournalTarget, realCurrent, platform)
  if (!matchesTarget) {
    throw new Error('Relocation journal target does not match the profile directory')
  }
  await relocateInternalProfileLinks(profileDir, journal.oldRoots, profileDir, {
    txDir: journal.txDir,
  })
  await unlinkIfPresent(journalPath, ops)
}

/** Preserve the running profile only after its writers have stopped. */
export async function retainReleaseProfile(dataDirectory: string, target: string): Promise<void> {
  const pointer = currentCoreProfile(dataDirectory)
  const source = await realpath(pointer)
  await resumePendingProfileRelocation(source)
  const oldRoots = await collectOldProfileRoots(pointer, source)
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  await writeRelocationJournal(source, oldRoots, target)
  await rename(source, target)
  await resumePendingProfileRelocation(target)
  await selectReleaseProfile(dataDirectory, target, join(dirname(target), 'legacy-profile'))
}

async function tryResumeTargetRelocation(target: string): Promise<void> {
  try {
    await resumePendingProfileRelocation(target)
  } catch (error) {
    // Preserve the journal and any parked backups on disk, pause the risky relocation,
    // and let the already-readable profile open normally. Mutating operations
    // (cloneReleaseProfile, retainReleaseProfile, and baseline moves) still enforce
    // strict recovery and refuse unsafe writes.
    const message = error instanceof Error ? error.message : String(error)
    const code = (error as NodeJS.ErrnoException).code
    recordReleaseDiagnostic('profile-relocation-paused', { code, message }, true)
    console.warn(
      '[release] Paused unsafe profile link relocation during launch; journal and backups preserved',
      { code, message }
    )
  }
}

/** Called by the stable entry before either version opens its profile. */
export async function selectReleaseProfile(
  dataDirectory: string,
  target: string,
  baseline: string
): Promise<void> {
  const pointer = currentCoreProfile(dataDirectory)
  if (pathsEqual(pointer, target, process.platform)) {
    await tryResumeTargetRelocation(target)
    return
  }
  await readFile(join(target, 'package.json'))
  let metadata
  try {
    metadata = await lstat(pointer)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (
    metadata?.isSymbolicLink() &&
    pathsEqual(
      resolve(dirname(pointer), normalizeLocalPath(await readlink(pointer))),
      target,
      process.platform
    )
  ) {
    await tryResumeTargetRelocation(target)
    return
  }
  // Switching to a different target (rollback, online update, or installer takeover) must
  // verify target recovery strictly before touching or replacing the existing pointer.
  await resumePendingProfileRelocation(target)
  if (!metadata && !pathsEqual(baseline, target, process.platform)) {
    // Only block on baseline recovery when publishing pointer actually depends on a prior
    // move into baseline (pointer is missing). Healthy already-selected profiles and
    // symlink-to-symlink switches must never be blocked by an unrelated baseline directory.
    await resumePendingProfileRelocation(baseline)
  }
  const temporary = `${pointer}.${randomUUID()}.tmp`
  await mkdir(dirname(pointer), { recursive: true, mode: 0o700 })
  await symlink(target, temporary, process.platform === 'win32' ? 'junction' : 'dir')
  try {
    if (metadata && !metadata.isSymbolicLink()) {
      const physicalOld = await realpath(pointer).catch(() => pointer)
      await resumePendingProfileRelocation(physicalOld)
      await mkdir(dirname(baseline), { recursive: true, mode: 0o700 })
      await writeRelocationJournal(pointer, [pointer, physicalOld], baseline)
      await rename(pointer, baseline)
      await resumePendingProfileRelocation(baseline)
    } else if (process.platform === 'win32' && metadata?.isSymbolicLink()) {
      // Windows cannot replace an existing junction using rename. The release journal
      // remains authoritative, so a crash in this gap recreates the selected junction.
      await unlink(pointer)
    }
    await rename(temporary, pointer)
  } finally {
    await rm(temporary, { force: true })
  }
}
