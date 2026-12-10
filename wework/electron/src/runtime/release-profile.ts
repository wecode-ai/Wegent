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
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
})

async function unlinkIfPresent(path: string, ops: RelocateProfileLinkOps): Promise<void> {
  try {
    await ops.unlink(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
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
  targetRoot: string,
  txDirName: string,
  txDirPath: string,
  ops: RelocateProfileLinkOps
): Promise<void> {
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
    let originalPath: string | null = null
    if (slot.hasMeta) {
      try {
        const parsed = JSON.parse(await ops.readFile(metaPath, 'utf8')) as { relPath?: unknown }
        if (typeof parsed.relPath === 'string' && parsed.relPath.length > 0) {
          const candidate = resolve(targetRoot, parsed.relPath)
          const rel = relative(targetRoot, candidate)
          if (
            rel &&
            rel !== '..' &&
            !rel.startsWith(`..${sep}`) &&
            !isAbsolute(rel) &&
            rel !== txDirName &&
            !rel.startsWith(`${txDirName}${sep}`)
          ) {
            originalPath = candidate
          }
        }
      } catch {
        // Incomplete or invalid metadata means the crash happened before entryPath was moved.
      }
    }
    if (!originalPath) {
      if (slot.hasNew) await unlinkIfPresent(newPath, ops)
      if (slot.hasOld) await unlinkIfPresent(oldPath, ops)
      if (slot.hasMeta) await unlinkIfPresent(metaPath, ops)
      continue
    }
    const hasOriginal = await ops.lstat(originalPath).then(
      () => true,
      () => false
    )
    if (hasOriginal) {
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
      txDirReady = ops.mkdir(txDirPath, { recursive: true, mode: 0o700 }).then(() => {})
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
    await recoverTransactionDir(targetRoot, txDirName, txDirPath, ops)
    await walk(directory, true)
  } catch (error) {
    if (firstError === null) firstError = error
  } finally {
    await Promise.allSettled(inFlight)
    if (ownedProbe) await probe.close().catch(() => {})
    if (firstError === null) {
      await ops.rm(txDirPath, { recursive: true, force: true }).catch(() => {})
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
  const raw = await optionalText(journalPath)
  if (!raw) return
  let journal: RelocationJournal
  try {
    const parsed = JSON.parse(raw) as Partial<RelocationJournal>
    if (
      parsed.version !== 2 ||
      !Array.isArray(parsed.oldRoots) ||
      typeof parsed.target !== 'string' ||
      typeof parsed.txDir !== 'string' ||
      !isValidTxDirName(parsed.txDir)
    ) {
      await unlinkIfPresent(journalPath, defaultRelocateOps())
      return
    }
    journal = {
      version: 2,
      oldRoots: parsed.oldRoots.filter((entry): entry is string => typeof entry === 'string'),
      target: parsed.target,
      txDir: parsed.txDir,
    }
  } catch {
    await unlinkIfPresent(journalPath, defaultRelocateOps())
    return
  }
  const current = resolve(normalizeLocalPath(profileDir))
  const realCurrent = resolve(
    normalizeLocalPath(await realpath(profileDir).catch(() => profileDir))
  )
  const oldSet = new Set(journal.oldRoots.map(entry => resolve(normalizeLocalPath(entry))))
  // If profileDir is still at one of the pre-rename roots, the rename never happened.
  if (oldSet.has(current) || oldSet.has(realCurrent)) {
    await unlinkIfPresent(journalPath, defaultRelocateOps())
    return
  }
  await relocateInternalProfileLinks(profileDir, journal.oldRoots, profileDir, {
    txDir: journal.txDir,
  })
  await unlinkIfPresent(journalPath, defaultRelocateOps())
}

/** Preserve the running profile only after its writers have stopped. */
export async function retainReleaseProfile(dataDirectory: string, target: string): Promise<void> {
  const pointer = currentCoreProfile(dataDirectory)
  const source = await realpath(pointer)
  await resumePendingProfileRelocation(source)
  const oldRoots = await collectOldProfileRoots(pointer, source)
  await writeRelocationJournal(source, oldRoots, target)
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  await rename(source, target)
  await resumePendingProfileRelocation(target)
  await selectReleaseProfile(dataDirectory, target, join(dirname(target), 'legacy-profile'))
}

/** Called by the stable entry before either version opens its profile. */
export async function selectReleaseProfile(
  dataDirectory: string,
  target: string,
  baseline: string
): Promise<void> {
  if (resolve(baseline) !== resolve(target)) {
    await Promise.all([
      resumePendingProfileRelocation(target),
      resumePendingProfileRelocation(baseline),
    ])
  } else {
    await resumePendingProfileRelocation(target)
  }
  const pointer = currentCoreProfile(dataDirectory)
  if (resolve(pointer) === resolve(target)) return
  await readFile(join(target, 'package.json'))
  let metadata
  try {
    metadata = await lstat(pointer)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (
    metadata?.isSymbolicLink() &&
    resolve(dirname(pointer), await readlink(pointer)) === resolve(target)
  )
    return
  const temporary = `${pointer}.${randomUUID()}.tmp`
  await mkdir(dirname(pointer), { recursive: true, mode: 0o700 })
  await symlink(target, temporary, process.platform === 'win32' ? 'junction' : 'dir')
  try {
    if (metadata && !metadata.isSymbolicLink()) {
      const physicalOld = await realpath(pointer).catch(() => pointer)
      await resumePendingProfileRelocation(physicalOld)
      await writeRelocationJournal(pointer, [pointer, physicalOld], baseline)
      await mkdir(dirname(baseline), { recursive: true, mode: 0o700 })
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
