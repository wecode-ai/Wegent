import * as fsPromises from 'node:fs/promises'
import {
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { Header, create } from 'tar'
import { afterAll, afterEach, expect, test } from 'vitest'
import {
  disableAmbientAsarInterception,
  restoreAmbientAsarInterception,
} from './ambient-asar-fixtures.js'
import { copyWindowsReleaseTree, extractPhysicalRelease } from './physical-release-files.js'

const roots: string[] = []
disableAmbientAsarInterception()
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
afterAll(restoreAmbientAsarInterception)

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'wework-physical-extraction-'))
  roots.push(root)
  const destination = join(root, 'destination')
  await mkdir(destination)
  return { root, destination, archive: join(root, 'release.tar.gz') }
}

test('extracts physical ASAR files and paths beyond Windows MAX_PATH', async () => {
  const { root, destination, archive } = await fixture()
  const source = join(root, 'source')
  const deep = join(...Array.from({ length: 16 }, (_, index) => `nested-package-${index}`), 'file')
  await mkdir(dirname(join(source, deep)), { recursive: true })
  await mkdir(join(source, 'resources'))
  await writeFile(join(source, deep), 'runtime module')
  await writeFile(join(source, 'resources/app.asar'), 'physical ASAR bytes')
  await create({ cwd: source, file: archive, gzip: true }, ['.'])

  await extractPhysicalRelease(archive, destination)

  expect(await readFile(join(destination, deep), 'utf8')).toBe('runtime module')
  expect(await readFile(join(destination, 'resources/app.asar'), 'utf8')).toBe(
    'physical ASAR bytes'
  )
})

test('rejects parent traversal without writing outside the destination', async () => {
  const { root, destination, archive } = await fixture()
  const header = new Header({ path: '../escaped', size: 0, type: 'File' })
  header.encode()
  await writeFile(archive, Buffer.concat([header.block!, Buffer.alloc(1024)]))

  await expect(extractPhysicalRelease(archive, destination)).rejects.toThrow()
  await expect(readFile(join(root, 'escaped'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('rejects absolute archive paths rather than silently stripping their root', async () => {
  const { destination, archive } = await fixture()
  const header = new Header({ path: '/absolute-archive-entry', size: 0, type: 'File' })
  header.encode()
  await writeFile(archive, Buffer.concat([header.block!, Buffer.alloc(1024)]))

  await expect(extractPhysicalRelease(archive, destination)).rejects.toThrow()
})

test('rejects extraction through an archive symlink pointing outside the destination', async () => {
  const { root, destination, archive } = await fixture()
  const outside = join(root, 'outside')
  await mkdir(outside)
  const link = new Header({ path: 'link', type: 'SymbolicLink', linkpath: '../outside', size: 0 })
  const file = new Header({ path: 'link/escaped', type: 'File', size: 0 })
  link.encode()
  file.encode()
  await writeFile(archive, Buffer.concat([link.block!, file.block!, Buffer.alloc(1024)]))

  await expect(extractPhysicalRelease(archive, destination)).rejects.toThrow()
  await expect(readFile(join(outside, 'escaped'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('copies Windows release trees with junctions and internal relative links surviving staging rename without symlink privileges', async () => {
  const { root } = await fixture()
  const source = join(root, 'source-profile')
  const staging = join(root, 'profile.staging')
  const finalProfile = join(root, 'profile')
  const runtimeAjv = join(root, 'managed-runtimes', 'dsh', '.content-test', 'node_modules', 'ajv')
  const missingJunctionTarget = `${join(
    root,
    'managed-runtimes',
    'dsh',
    '.content-pruned',
    'node_modules',
    'old'
  )}${sep}`
  const externalFile = join(root, 'external.txt')
  await mkdir(runtimeAjv, { recursive: true })
  await writeFile(join(runtimeAjv, 'package.json'), '{"name":"ajv"}')
  await writeFile(externalFile, 'external file contents')

  const pluginModules = join(
    source,
    'node_modules',
    '@wegent',
    'dsh-plugin-runtime',
    'node_modules'
  )
  const internalStorePkg = join(source, '.store', 'local-pkg')
  await mkdir(pluginModules, { recursive: true })
  await mkdir(internalStorePkg, { recursive: true })
  await writeFile(join(source, 'package.json'), '{"name":"profile"}')
  await writeFile(join(internalStorePkg, 'index.js'), 'export const ok = true')
  await symlink(
    runtimeAjv,
    join(pluginModules, 'ajv'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  await symlink(
    missingJunctionTarget,
    join(pluginModules, 'stale'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  let createdFixtureSymlinks = false
  try {
    await symlink(
      join('..', '.store', 'local-pkg'),
      join(source, 'node_modules', 'local-pkg'),
      'dir'
    )
    await symlink(
      relative(join(source, 'node_modules'), runtimeAjv),
      join(source, 'node_modules', 'external-rel'),
      'dir'
    )
    await symlink(externalFile, join(source, 'linked-file.txt'), 'file')
    await symlink(externalFile, join(source, 'linked-file-2.txt'), 'file')
    createdFixtureSymlinks = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
  }

  const symlinkCalls: Array<{ target: string; path: string; type: string | null | undefined }> = []
  const unprivilegedWindowsFs: typeof fsPromises = {
    ...fsPromises,
    symlink: async (target, path, type) => {
      symlinkCalls.push({ target: String(target), path: String(path), type })
      if (type !== 'junction') {
        throw Object.assign(new Error('EPERM: operation not permitted, symlink'), {
          code: 'EPERM',
        })
      }
      await fsPromises.symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir')
    },
  }

  await copyWindowsReleaseTree(source, staging, unprivilegedWindowsFs)
  // Mirror windows-release-installation.ts: rename profile.staging -> profile after copy.
  await rename(staging, finalProfile)

  const copiedAjv = join(
    finalProfile,
    'node_modules',
    '@wegent',
    'dsh-plugin-runtime',
    'node_modules',
    'ajv'
  )
  const copiedStale = join(
    finalProfile,
    'node_modules',
    '@wegent',
    'dsh-plugin-runtime',
    'node_modules',
    'stale'
  )
  expect((await lstat(copiedAjv)).isSymbolicLink()).toBe(true)
  expect(await readlink(copiedAjv)).toBe(await readlink(join(pluginModules, 'ajv')))
  expect(await readFile(join(copiedAjv, 'package.json'), 'utf8')).toBe('{"name":"ajv"}')
  expect((await lstat(copiedStale)).isSymbolicLink()).toBe(true)
  expect(await readlink(copiedStale)).toBe(await readlink(join(pluginModules, 'stale')))

  if (createdFixtureSymlinks) {
    const copiedLocalPkg = join(finalProfile, 'node_modules', 'local-pkg')
    expect((await lstat(copiedLocalPkg)).isDirectory()).toBe(true)
    expect(await readFile(join(copiedLocalPkg, 'index.js'), 'utf8')).toBe('export const ok = true')

    const copiedExternalRel = join(finalProfile, 'node_modules', 'external-rel')
    expect((await lstat(copiedExternalRel)).isSymbolicLink()).toBe(true)
    expect(await readFile(join(copiedExternalRel, 'package.json'), 'utf8')).toBe('{"name":"ajv"}')

    expect(symlinkCalls.some(call => call.type === 'file')).toBe(true)
    expect((await lstat(join(finalProfile, 'linked-file.txt'))).isFile()).toBe(true)
    expect((await lstat(join(finalProfile, 'linked-file-2.txt'))).isFile()).toBe(true)
    expect(await readFile(join(finalProfile, 'linked-file.txt'), 'utf8')).toBe(
      'external file contents'
    )
    expect(await readFile(join(finalProfile, 'linked-file-2.txt'), 'utf8')).toBe(
      'external file contents'
    )
  }

  await writeFile(join(finalProfile, 'package.json'), '{"name":"mutated"}')
  expect(await readFile(join(source, 'package.json'), 'utf8')).toBe('{"name":"profile"}')
})

test('preserves relative directory links across staging rename and never turns dangling file links into junctions', async () => {
  const { root } = await fixture()
  const source = join(root, 'source-profile')
  const staging = join(root, 'profile.staging')
  const finalProfile = join(root, 'profile')
  await mkdir(join(source, '.store', 'local-pkg'), { recursive: true })
  await mkdir(join(source, 'node_modules'), { recursive: true })
  await writeFile(join(source, '.store', 'local-pkg', 'index.js'), 'export const rel = 1')

  const relativeDirTarget = join('..', '.store', 'local-pkg')
  const danglingFileTarget = 'missing-config.json'
  try {
    await symlink(relativeDirTarget, join(source, 'node_modules', 'local-pkg'), 'dir')
    await symlink(danglingFileTarget, join(source, 'dangling-file.json'), 'file')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return
    throw error
  }

  const symlinkCalls: Array<{ target: string; type: string | null | undefined }> = []
  const privilegedWindowsFs: typeof fsPromises = {
    ...fsPromises,
    symlink: async (target, path, type) => {
      symlinkCalls.push({ target: String(target), type })
      await fsPromises.symlink(target, path, type === 'junction' ? 'dir' : type)
    },
  }

  await copyWindowsReleaseTree(source, staging, privilegedWindowsFs)
  await rename(staging, finalProfile)

  const copiedRelDir = join(finalProfile, 'node_modules', 'local-pkg')
  expect((await lstat(copiedRelDir)).isSymbolicLink()).toBe(true)
  expect(await readlink(copiedRelDir)).toBe(relativeDirTarget)
  expect(await readFile(join(copiedRelDir, 'index.js'), 'utf8')).toBe('export const rel = 1')

  const copiedDanglingFile = join(finalProfile, 'dangling-file.json')
  expect((await lstat(copiedDanglingFile)).isSymbolicLink()).toBe(true)
  expect(await readlink(copiedDanglingFile)).toBe(danglingFileTarget)
  expect(symlinkCalls).toContainEqual({ target: relativeDirTarget, type: 'dir' })
  expect(symlinkCalls).toContainEqual({ target: danglingFileTarget, type: 'file' })
  expect(symlinkCalls.some(call => call.type === 'junction')).toBe(false)

  // Under unprivileged Windows, a dangling file link must reject with EPERM rather than creating a junction.
  const unprivilegedTarget = join(root, 'unprivileged-staging')
  const attemptedTypes: Array<string | null | undefined> = []
  const unprivilegedFs: typeof fsPromises = {
    ...fsPromises,
    symlink: async (_target, _path, type) => {
      attemptedTypes.push(type)
      if (type !== 'junction') {
        throw Object.assign(new Error('EPERM: operation not permitted, symlink'), { code: 'EPERM' })
      }
    },
  }
  await expect(
    copyWindowsReleaseTree(source, unprivilegedTarget, unprivilegedFs)
  ).rejects.toMatchObject({
    code: 'EPERM',
  })
  expect(attemptedTypes).not.toContain('junction')
})

test('bounds queued entries for wide directories and waits for in-flight mkdir when opendir fails', async () => {
  const { root } = await fixture()
  const wideSource = join(root, 'wide-source')
  const wideDestination = join(root, 'wide-destination')
  await mkdir(wideSource, { recursive: true })
  const fileCount = 150
  await Promise.all(
    Array.from({ length: fileCount }, (_, index) =>
      writeFile(join(wideSource, `entry-${String(index).padStart(3, '0')}.txt`), `v-${index}`)
    )
  )

  let readEntries = 0
  let completedCopies = 0
  let maxPending = 0
  const instrumentedFs: typeof fsPromises = {
    ...fsPromises,
    opendir: async (path, options) => {
      const dir = await fsPromises.opendir(path, options)
      return new Proxy(dir, {
        get(target, prop, receiver) {
          if (prop === 'read') {
            return async () => {
              const entry = await target.read()
              if (entry) {
                readEntries++
                maxPending = Math.max(maxPending, readEntries - completedCopies)
              }
              return entry
            }
          }
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
    copyFile: async (src, dst) => {
      await new Promise(resolve => setTimeout(resolve, 2))
      await fsPromises.copyFile(src, dst)
      completedCopies++
    },
  }

  await copyWindowsReleaseTree(wideSource, wideDestination, instrumentedFs)
  expect(completedCopies).toBe(fileCount)
  // 32 active workers + 64 bounded queue slots + 1 entry currently being read/enqueued.
  expect(maxPending).toBeLessThanOrEqual(97)
  expect(await readFile(join(wideDestination, 'entry-149.txt'), 'utf8')).toBe('v-149')

  // Verify opendir failure waits for sibling mkdir in the same batch before rejecting.
  const failSource = join(root, 'fail-source')
  const failDestination = join(root, 'fail-destination')
  await mkdir(failSource, { recursive: true })
  let mkdirStartedResolve!: () => void
  const mkdirStarted = new Promise<void>(resolve => {
    mkdirStartedResolve = resolve
  })
  let releaseMkdir!: () => void
  const mkdirGate = new Promise<void>(resolve => {
    releaseMkdir = resolve
  })
  let mkdirFinished = false
  const failingOpendirFs: typeof fsPromises = {
    ...fsPromises,
    opendir: async () => {
      await mkdirStarted
      throw Object.assign(new Error('simulated opendir failure'), { code: 'EACCES' })
    },
    mkdir: async (path, options) => {
      mkdirStartedResolve()
      await mkdirGate
      mkdirFinished = true
      return fsPromises.mkdir(path, options)
    },
  }
  let settled = false
  const failPromise = copyWindowsReleaseTree(failSource, failDestination, failingOpendirFs).finally(
    () => {
      settled = true
    }
  )
  await mkdirStarted
  await Promise.resolve()
  expect(settled).toBe(false)
  expect(mkdirFinished).toBe(false)
  releaseMkdir()
  await expect(failPromise).rejects.toMatchObject({ code: 'EACCES' })
  expect(mkdirFinished).toBe(true)
})

test('drains in-flight Windows file copies before rejecting when a worker fails', async () => {
  const { root } = await fixture()
  const source = join(root, 'source')
  const destination = join(root, 'destination')
  await mkdir(source, { recursive: true })
  await Promise.all(
    Array.from({ length: 40 }, (_, index) =>
      writeFile(join(source, `file-${String(index).padStart(2, '0')}.txt`), `content-${index}`)
    )
  )

  let inFlight = 0
  let maxInFlight = 0
  let releaseSlowCopy!: () => void
  const slowCopyStarted = new Promise<void>(resolve => {
    releaseSlowCopy = resolve
  })
  let markFailureStarted!: () => void
  const failureStarted = new Promise<void>(resolve => {
    markFailureStarted = resolve
  })
  let resolveSlowCopy!: () => void
  const slowCopyGate = new Promise<void>(resolve => {
    resolveSlowCopy = resolve
  })

  const controlledFs: typeof fsPromises = {
    ...fsPromises,
    copyFile: async (src, dst) => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        const name = String(src)
        if (name.endsWith('file-00.txt')) {
          releaseSlowCopy()
          await slowCopyGate
        } else if (name.endsWith('file-01.txt')) {
          await slowCopyStarted
          markFailureStarted()
          throw Object.assign(new Error('simulated copy failure'), { code: 'EIO' })
        }
        await fsPromises.copyFile(src, dst)
      } finally {
        inFlight--
      }
    },
  }

  let settled = false
  const copyPromise = copyWindowsReleaseTree(source, destination, controlledFs).finally(() => {
    settled = true
  })

  await failureStarted
  await Promise.resolve()
  expect(settled).toBe(false)
  expect(inFlight).toBeGreaterThan(0)

  resolveSlowCopy()
  await expect(copyPromise).rejects.toMatchObject({ code: 'EIO' })
  expect(inFlight).toBe(0)
  expect(maxInFlight).toBeLessThanOrEqual(32)
})

test('copies a standalone file via the Windows release copier', async () => {
  const { root } = await fixture()
  const sourceFile = join(root, 'source.asar')
  const targetFile = join(root, 'nested', 'target.asar')
  await writeFile(sourceFile, 'physical bytes')

  await copyWindowsReleaseTree(sourceFile, targetFile)

  expect(await readFile(targetFile, 'utf8')).toBe('physical bytes')
})
