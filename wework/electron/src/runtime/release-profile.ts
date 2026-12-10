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
const RELOCATE_NEW_SUFFIX = '.wework-relocate-new.tmp'
const RELOCATE_OLD_SUFFIX = '.wework-relocate-old.tmp'

interface RelocationJournal {
  version: 1
  oldRoots: string[]
  target: string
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
  opendir: typeof opendir
  readlink: typeof readlink
  rename: typeof rename
  rm: typeof rm
  symlink: typeof symlink
  unlink: typeof unlink
}

const defaultRelocateOps = (): RelocateProfileLinkOps => ({
  copyFile,
  lstat,
  opendir,
  readlink,
  rename,
  rm,
  symlink,
  unlink,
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
  target: string,
  resolvedFileSource: string | null,
  kind: 'dir' | 'file' | 'missing',
  probe: DanglingLinkProbe,
  privileges: LinkPrivilegeState,
  ops: RelocateProfileLinkOps,
  platform: NodeJS.Platform
): Promise<void> {
  const newTemp = `${entryPath}${RELOCATE_NEW_SUFFIX}`
  const oldTemp = `${entryPath}${RELOCATE_OLD_SUFFIX}`
  let linkType: 'junction' | 'dir' | 'file' = platform === 'win32' ? 'junction' : 'dir'
  if (kind === 'file') {
    linkType = 'file'
  } else if (kind === 'missing' && platform === 'win32') {
    linkType = await probe.inspect(entryPath)
    if (linkType === 'dir' && privileges.dirSymlinksUnsupported) linkType = 'junction'
  }
  const fileCopySource = resolvedFileSource ?? target
  await unlinkIfPresent(newTemp, ops)
  let swapped = false
  try {
    if (platform === 'win32' && kind === 'file' && privileges.fileSymlinksUnsupported) {
      await ops.copyFile(fileCopySource, newTemp)
    } else {
      try {
        await ops.symlink(target, newTemp, linkType)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (platform === 'win32' && code === 'EPERM' && linkType === 'dir') {
          privileges.dirSymlinksUnsupported = true
          await ops.symlink(target, newTemp, 'junction')
        } else if (platform === 'win32' && code === 'EPERM' && kind === 'file') {
          privileges.fileSymlinksUnsupported = true
          await ops.copyFile(fileCopySource, newTemp)
        } else {
          throw error
        }
      }
    }
    if (platform === 'win32') {
      // Park the original link beside entryPath before promoting newTemp so neither a transient
      // rename error nor a mid-swap crash can lose both the old and new links.
      await unlinkIfPresent(oldTemp, ops)
      await ops.rename(entryPath, oldTemp)
      try {
        await ops.rename(newTemp, entryPath)
        swapped = true
      } catch (error) {
        await ops.rename(oldTemp, entryPath).catch(() => {})
        throw error
      }
      await unlinkIfPresent(oldTemp, ops)
    } else {
      await ops.rename(newTemp, entryPath)
      swapped = true
    }
  } finally {
    if (!swapped) await unlinkIfPresent(newTemp, ops).catch(() => {})
  }
}

async function recoverPendingTempEntry(
  entryPath: string,
  ops: RelocateProfileLinkOps
): Promise<string | null> {
  const isNew = entryPath.endsWith(RELOCATE_NEW_SUFFIX)
  const isOld = entryPath.endsWith(RELOCATE_OLD_SUFFIX)
  if (!isNew && !isOld) return null
  const originalPath = entryPath.slice(
    0,
    -(isNew ? RELOCATE_NEW_SUFFIX.length : RELOCATE_OLD_SUFFIX.length)
  )
  const newTemp = `${originalPath}${RELOCATE_NEW_SUFFIX}`
  const oldTemp = `${originalPath}${RELOCATE_OLD_SUFFIX}`
  const [hasOriginal, hasNew, hasOld] = await Promise.all([
    ops.lstat(originalPath).then(
      () => true,
      () => false
    ),
    ops.lstat(newTemp).then(
      () => true,
      () => false
    ),
    ops.lstat(oldTemp).then(
      () => true,
      () => false
    ),
  ])
  if (hasOriginal) {
    if (hasNew) await unlinkIfPresent(newTemp, ops)
    if (hasOld) await unlinkIfPresent(oldTemp, ops)
    return originalPath
  }
  if (hasNew) {
    await ops.rename(newTemp, originalPath)
    if (hasOld) await unlinkIfPresent(oldTemp, ops)
    return originalPath
  }
  if (hasOld) {
    await ops.rename(oldTemp, originalPath)
    return originalPath
  }
  return null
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
  const privileges: LinkPrivilegeState = {
    dirSymlinksUnsupported: false,
    fileSymlinksUnsupported: false,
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
    const direct = await ops.lstat(candidate).catch(() => null)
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
      const segmentStat = await ops.lstat(current).catch(() => null)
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
  const activeTasks = new Map<string, Promise<void>>()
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
      await replaceProfileLink(
        entryPath,
        relocated,
        kind === 'file' ? resolvedPath : null,
        kind,
        probe,
        privileges,
        ops,
        platform
      )
    })().catch(error => {
      if (firstError === null) {
        firstError = error
        if (ownedProbe) void probe.close().catch(() => {})
      }
    })
    inFlight.add(task)
    activeTasks.set(entryPath, task)
    void task.finally(() => {
      inFlight.delete(task)
      if (activeTasks.get(entryPath) === task) activeTasks.delete(entryPath)
    })
  }

  const walk = async (currentDir: string): Promise<void> => {
    const recoveredLinks = new Set<string>()
    const seenLinks = new Set<string>()
    const dir = await ops.opendir(currentDir, { bufferSize: 128 })
    try {
      while (firstError === null) {
        const entry = await dir.read()
        if (!entry || firstError !== null) break
        const entryPath = join(currentDir, entry.name)
        if (entry.name.endsWith(RELOCATE_NEW_SUFFIX) || entry.name.endsWith(RELOCATE_OLD_SUFFIX)) {
          const suffixLength = entry.name.endsWith(RELOCATE_NEW_SUFFIX)
            ? RELOCATE_NEW_SUFFIX.length
            : RELOCATE_OLD_SUFFIX.length
          const originalPath = entryPath.slice(0, -suffixLength)
          const active = activeTasks.get(originalPath)
          if (active) await active
          const recovered = await recoverPendingTempEntry(entryPath, ops)
          if (recovered) recoveredLinks.add(recovered)
          continue
        }
        let isLink = entry.isSymbolicLink()
        let isDir = entry.isDirectory()
        if (!isLink && !isDir && !entry.isFile()) {
          const metadata = await ops.lstat(entryPath)
          isLink = metadata.isSymbolicLink()
          isDir = metadata.isDirectory()
        }
        if (isLink) {
          seenLinks.add(entryPath)
          await scheduleLink(entryPath)
        } else if (isDir) {
          await walk(entryPath)
        }
      }
    } finally {
      await dir.close().catch(() => {})
    }
    for (const recovered of recoveredLinks) {
      if (firstError !== null || seenLinks.has(recovered)) continue
      const metadata = await ops.lstat(recovered).catch(() => null)
      if (metadata?.isSymbolicLink()) await scheduleLink(recovered)
    }
  }

  try {
    await walk(directory)
  } catch (error) {
    if (firstError === null) firstError = error
  } finally {
    await Promise.allSettled(inFlight)
    if (ownedProbe) await probe.close().catch(() => {})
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
    version: 1,
    oldRoots: normalizeRoots(oldRoots, normalizedTarget),
    target: normalizedTarget,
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
      parsed.version !== 1 ||
      !Array.isArray(parsed.oldRoots) ||
      typeof parsed.target !== 'string'
    ) {
      await unlinkIfPresent(journalPath, defaultRelocateOps())
      return
    }
    journal = {
      version: 1,
      oldRoots: parsed.oldRoots.filter((entry): entry is string => typeof entry === 'string'),
      target: parsed.target,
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
  await relocateInternalProfileLinks(profileDir, journal.oldRoots, profileDir)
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
  await resumePendingProfileRelocation(target)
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
