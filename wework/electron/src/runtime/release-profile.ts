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
import { optionalText } from './release-store.js'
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
  const before = await profileRevision(source)
  await removePhysicalRelease(target)
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  await copyPhysicalRelease(await realpath(source), target, options)
  if (before !== (await profileRevision(source)))
    throw new Error('Plugins changed while preparing the update; prepare again')
  return before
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
  const roots = [realSource]
  const metadata = await lstat(pointer).catch(() => null)
  if (metadata?.isSymbolicLink()) {
    const linkTarget = await readlink(pointer).catch(() => null)
    if (linkTarget) roots.push(resolve(dirname(pointer), normalizeLocalPath(linkTarget)))
  } else {
    roots.push(pointer)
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

async function replaceProfileLink(
  entryPath: string,
  target: string,
  kind: 'dir' | 'file' | 'missing',
  probe: DanglingLinkProbe,
  privileges: LinkPrivilegeState
): Promise<void> {
  const temporary = `${entryPath}.${randomUUID()}.tmp`
  let linkType: 'junction' | 'dir' | 'file' = process.platform === 'win32' ? 'junction' : 'dir'
  if (kind === 'file') {
    linkType = 'file'
  } else if (kind === 'missing' && process.platform === 'win32') {
    linkType = await probe.inspect(entryPath)
    if (linkType === 'dir' && privileges.dirSymlinksUnsupported) linkType = 'junction'
  }
  let renamed = false
  try {
    if (process.platform === 'win32' && kind === 'file' && privileges.fileSymlinksUnsupported) {
      await copyFile(target, temporary)
    } else {
      try {
        await symlink(target, temporary, linkType)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (process.platform === 'win32' && code === 'EPERM' && linkType === 'dir') {
          privileges.dirSymlinksUnsupported = true
          await symlink(target, temporary, 'junction')
        } else if (process.platform === 'win32' && code === 'EPERM' && kind === 'file') {
          privileges.fileSymlinksUnsupported = true
          await copyFile(target, temporary)
        } else {
          throw error
        }
      }
    }
    if (process.platform === 'win32') await unlink(entryPath)
    await rename(temporary, entryPath)
    renamed = true
  } finally {
    if (!renamed) await rm(temporary, { force: true })
  }
}

/** Relocate absolute links inside a moved profile directory so rollback keeps nested aliases valid. */
export async function relocateInternalProfileLinks(
  directory: string,
  oldRoots: string[],
  newRoot: string
): Promise<void> {
  const targetRoot = resolve(normalizeLocalPath(newRoot))
  const sourceRoots = normalizeRoots(oldRoots, targetRoot)
  if (sourceRoots.length === 0) return

  const LINK_CONCURRENCY = 16
  const probe = createWindowsDanglingLinkProbe()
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

  const resolveRelocatedKind = async (
    candidate: string,
    depth = 0
  ): Promise<'dir' | 'file' | 'missing'> => {
    const metadata = await lstat(candidate).catch(() => null)
    if (!metadata) return 'missing'
    if (metadata.isDirectory()) return 'dir'
    if (metadata.isFile()) return 'file'
    if (metadata.isSymbolicLink() && depth < 64) {
      const nextRaw = await readlink(candidate).catch(() => null)
      if (!nextRaw) return 'missing'
      const next =
        relocateTarget(nextRaw) ?? resolve(dirname(candidate), normalizeLocalPath(nextRaw))
      return resolveRelocatedKind(next, depth + 1)
    }
    return 'missing'
  }

  const inFlight = new Set<Promise<void>>()
  let firstError: unknown = null
  const scheduleLink = async (entryPath: string): Promise<void> => {
    while (inFlight.size >= LINK_CONCURRENCY && firstError === null) {
      await Promise.race(inFlight).catch(() => {})
    }
    if (firstError !== null) return
    const task = (async () => {
      const rawTarget = await readlink(entryPath)
      const relocated = relocateTarget(rawTarget)
      if (!relocated) return
      const kind = await resolveRelocatedKind(relocated)
      await replaceProfileLink(entryPath, relocated, kind, probe, privileges)
    })().catch(error => {
      if (firstError === null) firstError = error
    })
    inFlight.add(task)
    void task.finally(() => inFlight.delete(task))
  }

  const walk = async (currentDir: string): Promise<void> => {
    const dir = await opendir(currentDir, { bufferSize: 128 })
    try {
      while (firstError === null) {
        const entry = await dir.read()
        if (!entry || firstError !== null) break
        const entryPath = join(currentDir, entry.name)
        let isLink = entry.isSymbolicLink()
        let isDir = entry.isDirectory()
        if (!isLink && !isDir && !entry.isFile()) {
          const metadata = await lstat(entryPath)
          isLink = metadata.isSymbolicLink()
          isDir = metadata.isDirectory()
        }
        if (isLink) {
          await scheduleLink(entryPath)
        } else if (isDir) {
          await walk(entryPath)
        }
      }
    } finally {
      await dir.close().catch(() => {})
    }
  }

  try {
    await walk(directory)
  } catch (error) {
    if (firstError === null) firstError = error
  } finally {
    await Promise.allSettled(inFlight)
    await probe.close().catch(() => {})
  }
  if (firstError !== null) throw firstError
}

/** Preserve the running profile only after its writers have stopped. */
export async function retainReleaseProfile(dataDirectory: string, target: string): Promise<void> {
  const pointer = currentCoreProfile(dataDirectory)
  const source = await realpath(pointer)
  const oldRoots = await collectOldProfileRoots(pointer, source)
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  await rename(source, target)
  await relocateInternalProfileLinks(target, oldRoots, target)
  await selectReleaseProfile(dataDirectory, target, join(dirname(target), 'legacy-profile'))
}

/** Called by the stable entry before either version opens its profile. */
export async function selectReleaseProfile(
  dataDirectory: string,
  target: string,
  baseline: string
): Promise<void> {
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
      await mkdir(dirname(baseline), { recursive: true, mode: 0o700 })
      await rename(pointer, baseline)
      await relocateInternalProfileLinks(baseline, [pointer, physicalOld], baseline)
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
