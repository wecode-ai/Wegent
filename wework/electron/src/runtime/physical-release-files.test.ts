import * as fsPromises from 'node:fs/promises'
import { lstat, mkdtemp, mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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

test('copies Windows release trees with directory junctions without symlink privileges', async () => {
  const { root } = await fixture()
  const source = join(root, 'source-profile')
  const destination = join(root, 'staged-profile')
  const runtimeAjv = join(root, 'managed-runtimes', 'dsh', '.content-test', 'node_modules', 'ajv')
  const missingTarget = join(
    root,
    'managed-runtimes',
    'dsh',
    '.content-pruned',
    'node_modules',
    'old'
  )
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
  await mkdir(pluginModules, { recursive: true })
  await writeFile(join(source, 'package.json'), '{"name":"profile"}')
  await symlink(
    runtimeAjv,
    join(pluginModules, 'ajv'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  await symlink(
    missingTarget,
    join(pluginModules, 'stale'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  if (process.platform !== 'win32') {
    await symlink(externalFile, join(source, 'linked-file.txt'), 'file')
    await symlink(externalFile, join(source, 'linked-file-2.txt'), 'file')
  }

  const symlinkTypes: Array<string | null | undefined> = []
  const unprivilegedWindowsFs: typeof fsPromises = {
    ...fsPromises,
    symlink: async (target, path, type) => {
      symlinkTypes.push(type)
      if (type !== 'junction') {
        const error = Object.assign(new Error(`EPERM: operation not permitted, symlink`), {
          code: 'EPERM',
        })
        throw error
      }
      await fsPromises.symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir')
    },
  }

  await copyWindowsReleaseTree(source, destination, unprivilegedWindowsFs)

  const copiedAjv = join(
    destination,
    'node_modules',
    '@wegent',
    'dsh-plugin-runtime',
    'node_modules',
    'ajv'
  )
  const copiedStale = join(
    destination,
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
  expect(symlinkTypes.filter(type => type === 'junction')).toHaveLength(2)

  if (process.platform !== 'win32') {
    expect(symlinkTypes).toContain('file')
    expect((await lstat(join(destination, 'linked-file.txt'))).isFile()).toBe(true)
    expect((await lstat(join(destination, 'linked-file-2.txt'))).isFile()).toBe(true)
    expect(await readFile(join(destination, 'linked-file.txt'), 'utf8')).toBe(
      'external file contents'
    )
    expect(await readFile(join(destination, 'linked-file-2.txt'), 'utf8')).toBe(
      'external file contents'
    )
  }

  await writeFile(join(destination, 'package.json'), '{"name":"mutated"}')
  expect(await readFile(join(source, 'package.json'), 'utf8')).toBe('{"name":"profile"}')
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
