import * as fsPromises from 'node:fs/promises'
import type { Dirent, Stats } from 'node:fs'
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
import * as pathModule from 'node:path'
import { dirname, join, relative } from 'node:path'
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

test('reports concise operation diagnostics without embedding the inline eval script', async () => {
  const { destination, archive } = await fixture()
  const header = new Header({ path: '../escaped', size: 0, type: 'File' })
  header.encode()
  await writeFile(archive, Buffer.concat([header.block!, Buffer.alloc(1024)]))

  const error = await extractPhysicalRelease(archive, destination).catch(failure => failure)
  expect(error).toBeInstanceOf(Error)
  const prefix = `Physical release extract failed for ${archive} -> ${destination}: `
  expect(error.message.startsWith(prefix)).toBe(true)
  const detail = error.message.slice(prefix.length)
  const causeStderr = typeof error.cause?.stderr === 'string' ? error.cause.stderr.trim() : ''
  expect(causeStderr.length).toBeGreaterThan(0)
  expect(detail).toBe(causeStderr)
  expect(error.message).not.toContain('--eval')
  expect(error.message).not.toContain('copyWindowsTree')
  expect(error.message).not.toContain('process.noAsar')
  expect(error.message.slice(0, 500)).toContain(causeStderr.split(/\r?\n/, 1)[0]!.slice(0, 120))
})

interface VirtualLinkSpec {
  target: string
  kind: 'junction' | 'dir' | 'file'
  /** Real file/dir path to stat/copy when live; omit for dangling links. */
  backingPath?: string
}

/**
 * Overlays synthetic symlink entries onto a real directory tree so link assertions
 * always execute even on unprivileged Windows hosts where creating file/dir symlink
 * fixtures on disk throws EPERM.
 */
function withVirtualSymlinks(
  baseFs: typeof fsPromises,
  links: ReadonlyMap<string, VirtualLinkSpec>
) {
  const byParent = new Map<string, Array<{ name: string; fullPath: string }>>()
  for (const fullPath of links.keys()) {
    const parent = dirname(fullPath)
    const name = pathModule.basename(fullPath)
    const list = byParent.get(parent) ?? []
    list.push({ name, fullPath })
    byParent.set(parent, list)
  }
  const makeLinkDirent = (name: string): Dirent =>
    ({
      name,
      isSymbolicLink: () => true,
      isDirectory: () => false,
      isFile: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      isFIFO: () => false,
      isSocket: () => false,
    }) as Dirent
  const wrappedFs: typeof fsPromises = {
    ...baseFs,
    opendir: async (dirPath, options) => {
      const dir = await baseFs.opendir(dirPath, options)
      const extras = [...(byParent.get(String(dirPath)) ?? [])]
      return new Proxy(dir, {
        get(target, prop, receiver) {
          if (prop === 'read') {
            return async () => {
              const entry = await target.read()
              if (entry) return entry
              const extra = extras.shift()
              return extra ? makeLinkDirent(extra.name) : null
            }
          }
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
    readlink: (async (path: fsPromises.FileHandle | Parameters<typeof fsPromises.readlink>[0]) => {
      const spec = links.get(String(path))
      if (spec) return spec.target
      return baseFs.readlink(path as Parameters<typeof fsPromises.readlink>[0])
    }) as typeof fsPromises.readlink,
    realpath: (async (path: Parameters<typeof fsPromises.realpath>[0]) => {
      const spec = links.get(String(path))
      if (spec) {
        if (!spec.backingPath) {
          throw Object.assign(
            new Error(`ENOENT: no such file or directory, realpath '${String(path)}'`),
            { code: 'ENOENT' }
          )
        }
        return baseFs.realpath(spec.backingPath)
      }
      return baseFs.realpath(path)
    }) as typeof fsPromises.realpath,
    stat: (async (path: Parameters<typeof fsPromises.stat>[0]) => {
      const spec = links.get(String(path))
      if (spec) {
        if (!spec.backingPath) {
          throw Object.assign(
            new Error(`ENOENT: no such file or directory, stat '${String(path)}'`),
            {
              code: 'ENOENT',
            }
          )
        }
        return baseFs.stat(spec.backingPath)
      }
      return baseFs.stat(path)
    }) as typeof fsPromises.stat,
    lstat: (async (path: Parameters<typeof fsPromises.lstat>[0]) => {
      const spec = links.get(String(path))
      if (spec) {
        return {
          isSymbolicLink: () => true,
          isDirectory: () => false,
          isFile: () => false,
        } as Stats
      }
      return baseFs.lstat(path)
    }) as typeof fsPromises.lstat,
    copyFile: async (src, dst) => {
      const spec = links.get(String(src))
      if (spec?.backingPath) {
        await baseFs.copyFile(spec.backingPath, dst)
        return
      }
      await baseFs.copyFile(src, dst)
    },
  }
  const inspectLinkType = async (linkPath: string): Promise<'junction' | 'dir' | 'file'> => {
    const spec = links.get(linkPath)
    if (spec) return spec.kind
    return 'junction'
  }
  return { wrappedFs, inspectLinkType }
}

test('copies Windows release trees with live/dangling junctions (without trailing separator) and internal relative links surviving staging rename without symlink privileges', async () => {
  const { root } = await fixture()
  const source = join(root, 'source-profile')
  const staging = join(root, 'profile.staging')
  const finalProfile = join(root, 'profile')
  const runtimeAjv = join(root, 'managed-runtimes', 'dsh', '.content-test', 'node_modules', 'ajv')
  // Explicitly omit any trailing path separator to mirror Windows junctions stripped by OS/tools.
  const missingJunctionTarget = join(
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

  const virtualLinks = new Map<string, VirtualLinkSpec>([
    [join(pluginModules, 'stale'), { target: missingJunctionTarget, kind: 'junction' }],
    [
      join(source, 'node_modules', 'local-pkg'),
      { target: join('..', '.store', 'local-pkg'), kind: 'dir', backingPath: internalStorePkg },
    ],
    [
      join(source, 'node_modules', 'external-rel'),
      {
        target: relative(join(source, 'node_modules'), runtimeAjv),
        kind: 'dir',
        backingPath: runtimeAjv,
      },
    ],
    [
      join(source, 'linked-file.txt'),
      { target: externalFile, kind: 'file', backingPath: externalFile },
    ],
    [
      join(source, 'linked-file-2.txt'),
      { target: externalFile, kind: 'file', backingPath: externalFile },
    ],
  ])

  const symlinkCalls: Array<{ target: string; path: string; type: string | null | undefined }> = []
  const unprivilegedBaseFs: typeof fsPromises = {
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
  // Remove the on-disk stale entry from virtual overlay duplication by keeping only non-existing virtuals in opendir.
  const overlayLinks = new Map(virtualLinks)
  overlayLinks.delete(join(pluginModules, 'stale'))
  const { wrappedFs, inspectLinkType } = withVirtualSymlinks(unprivilegedBaseFs, overlayLinks)

  await copyWindowsReleaseTree(
    source,
    staging,
    wrappedFs,
    pathModule,
    {
      inspectLinkType: async linkPath => {
        if (linkPath === join(pluginModules, 'stale')) return 'junction'
        return inspectLinkType(linkPath)
      },
      isNetworkDrive: async () => false,
    },
    finalProfile
  )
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

  const copiedLocalPkg = join(finalProfile, 'node_modules', 'local-pkg')
  expect((await lstat(copiedLocalPkg)).isSymbolicLink()).toBe(true)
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

  await writeFile(join(finalProfile, 'package.json'), '{"name":"mutated"}')
  expect(await readFile(join(source, 'package.json'), 'utf8')).toBe('{"name":"profile"}')
})

test('preserves relative, UNC, mapped-network-drive, and dangling file symlinks without converting them into junctions', async () => {
  const { root } = await fixture()
  const source = join(root, 'source-profile')
  const staging = join(root, 'profile.staging')
  const finalProfile = join(root, 'profile')
  const backingRemoteDir = join(root, 'mock-remote-target')
  await mkdir(join(source, '.store', 'local-pkg'), { recursive: true })
  await mkdir(join(source, 'node_modules'), { recursive: true })
  await mkdir(backingRemoteDir, { recursive: true })
  await writeFile(join(source, '.store', 'local-pkg', 'index.js'), 'export const rel = 1')

  const relativeDirTarget = join('..', '.store', 'local-pkg')
  const danglingFileTarget = 'missing-config.json'
  const uncTarget = '\\\\fileserver\\share\\runtime'
  const namespacedUncTarget = '\\\\?\\UNC\\fileserver\\share\\offline'
  const mappedDriveTarget = 'Z:\\shared\\runtime'
  const namespacedMappedDriveTarget = '\\\\?\\Z:\\shared\\offline'

  const virtualLinks = new Map<string, VirtualLinkSpec>([
    [
      join(source, 'node_modules', 'local-pkg'),
      {
        target: relativeDirTarget,
        kind: 'dir',
        backingPath: join(source, '.store', 'local-pkg'),
      },
    ],
    [join(source, 'dangling-file.json'), { target: danglingFileTarget, kind: 'file' }],
    [join(source, 'unc-live'), { target: uncTarget, kind: 'dir', backingPath: backingRemoteDir }],
    [join(source, 'unc-offline'), { target: namespacedUncTarget, kind: 'dir' }],
    [
      join(source, 'mapped-live'),
      { target: mappedDriveTarget, kind: 'dir', backingPath: backingRemoteDir },
    ],
    [join(source, 'mapped-offline'), { target: namespacedMappedDriveTarget, kind: 'dir' }],
  ])

  const symlinkCalls: Array<{ target: string; path: string; type: string | null | undefined }> = []
  let createdRealRelativeLink = false
  const privilegedBaseFs: typeof fsPromises = {
    ...fsPromises,
    symlink: async (target, path, type) => {
      symlinkCalls.push({ target: String(target), path: String(path), type })
      if (String(target) === relativeDirTarget) {
        try {
          await fsPromises.symlink(target, path, type === 'junction' ? 'dir' : type)
          createdRealRelativeLink = true
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
        }
      }
    },
  }
  const { wrappedFs: privilegedFs, inspectLinkType } = withVirtualSymlinks(
    privilegedBaseFs,
    virtualLinks
  )
  const driveQueries: string[] = []
  let probeClosed = false
  const probe = {
    inspectLinkType,
    isNetworkDrive: async (drive: string) => {
      driveQueries.push(drive)
      return drive === 'Z'
    },
    close: async () => {
      probeClosed = true
    },
  }

  await copyWindowsReleaseTree(source, staging, privilegedFs, pathModule, probe)
  await rename(staging, finalProfile)

  expect(probeClosed).toBe(true)
  // Drive Z must be queried once and cached even though both mapped-live and mapped-offline target Z:,
  // and any local drive queried via resolved relative links (e.g. C: on Windows) must also be cached.
  expect(driveQueries.filter(drive => drive === 'Z')).toEqual(['Z'])
  expect(new Set(driveQueries).size).toBe(driveQueries.length)
  expect(symlinkCalls).toContainEqual({
    target: relativeDirTarget,
    path: join(staging, 'node_modules', 'local-pkg'),
    type: 'dir',
  })
  expect(symlinkCalls).toContainEqual({
    target: danglingFileTarget,
    path: join(staging, 'dangling-file.json'),
    type: 'file',
  })
  expect(symlinkCalls).toContainEqual({
    target: uncTarget,
    path: join(staging, 'unc-live'),
    type: 'dir',
  })
  expect(symlinkCalls).toContainEqual({
    target: namespacedUncTarget,
    path: join(staging, 'unc-offline'),
    type: 'dir',
  })
  expect(symlinkCalls).toContainEqual({
    target: mappedDriveTarget,
    path: join(staging, 'mapped-live'),
    type: 'dir',
  })
  expect(symlinkCalls).toContainEqual({
    target: namespacedMappedDriveTarget,
    path: join(staging, 'mapped-offline'),
    type: 'dir',
  })
  expect(symlinkCalls.some(call => call.type === 'junction')).toBe(false)

  // Verify the relative symlink resolves inside finalProfile after staging rename.
  const copiedRelDir = join(finalProfile, 'node_modules', 'local-pkg')
  if (process.platform !== 'win32' || createdRealRelativeLink) {
    expect((await lstat(copiedRelDir)).isSymbolicLink()).toBe(true)
    expect(await readlink(copiedRelDir)).toBe(relativeDirTarget)
    expect(await readFile(join(copiedRelDir, 'index.js'), 'utf8')).toBe('export const rel = 1')
  } else {
    expect(
      await readFile(
        join(pathModule.resolve(dirname(copiedRelDir), relativeDirTarget), 'index.js'),
        'utf8'
      )
    ).toBe('export const rel = 1')
  }

  // Under unprivileged Windows, dangling file, UNC, and mapped-network-drive links must never fall back to junctions.
  for (const [entryName, spec] of [
    ['dangling-file.json', { target: danglingFileTarget, kind: 'file' as const }],
    ['unc-live', { target: uncTarget, kind: 'dir' as const, backingPath: backingRemoteDir }],
    ['unc-offline', { target: namespacedUncTarget, kind: 'dir' as const }],
    [
      'mapped-live',
      { target: mappedDriveTarget, kind: 'dir' as const, backingPath: backingRemoteDir },
    ],
    ['mapped-offline', { target: namespacedMappedDriveTarget, kind: 'dir' as const }],
  ] as const) {
    const singleSource = join(root, `single-${entryName}`)
    const singleTarget = join(root, `single-out-${entryName}`)
    await mkdir(singleSource, { recursive: true })
    const singleLinks = new Map<string, VirtualLinkSpec>([[join(singleSource, entryName), spec]])
    const attemptedTypes: Array<string | null | undefined> = []
    const { wrappedFs: unprivFs, inspectLinkType: singleInspect } = withVirtualSymlinks(
      {
        ...fsPromises,
        symlink: async (_target, _path, type) => {
          attemptedTypes.push(type)
          if (type !== 'junction') {
            throw Object.assign(new Error('EPERM: operation not permitted, symlink'), {
              code: 'EPERM',
            })
          }
        },
      },
      singleLinks
    )
    await expect(
      copyWindowsReleaseTree(singleSource, singleTarget, unprivFs, pathModule, {
        inspectLinkType: singleInspect,
        isNetworkDrive: async drive => drive === 'Z',
      })
    ).rejects.toMatchObject({ code: 'EPERM' })
    expect(attemptedTypes).not.toContain('junction')
  }
})

test('anchors duplicate aliases, multi-layer DAGs, and external junction traversals to finalDestination without recopying files or creating hard links', async () => {
  const { root } = await fixture()
  const source = join(root, 'alias-source')
  const staging = join(root, 'profile.staging')
  const finalProfile = join(root, 'profile')
  const externalShared = join(root, 'external-runtime', 'shared-sub')
  const sharedDir = join(source, '.store', 'shared')
  await mkdir(sharedDir, { recursive: true })
  await mkdir(externalShared, { recursive: true })
  await mkdir(join(source, 'node_modules'), { recursive: true })
  await writeFile(join(sharedDir, 'payload.txt'), 'shared data')
  await writeFile(join(externalShared, 'ext.txt'), 'external data')

  // Build a 6-layer acyclic DAG (layers 0..6) plus duplicate aliases and a relative link crossing an external junction.
  for (let level = 0; level <= 6; level++) {
    await mkdir(join(source, `layer-${level}`), { recursive: true })
  }
  await writeFile(join(source, 'layer-6', 'leaf.txt'), 'deep leaf')

  const links = new Map<string, VirtualLinkSpec>([
    [
      join(source, 'node_modules', 'alias-a'),
      { target: join('..', '.store', 'shared'), kind: 'dir', backingPath: sharedDir },
    ],
    [
      join(source, 'node_modules', 'alias-b'),
      { target: join('..', '.store', 'shared'), kind: 'dir', backingPath: sharedDir },
    ],
    [
      join(source, 'node_modules', 'via-ext-junction'),
      {
        target: join('..', 'ext-junc', 'shared-sub'),
        kind: 'dir',
        backingPath: externalShared,
      },
    ],
    [
      join(source, 'node_modules', 'dangling-internal'),
      { target: join('..', 'missing-internal-dir'), kind: 'dir' },
    ],
  ])
  for (let level = 0; level < 6; level++) {
    const nextDir = join(source, `layer-${level + 1}`)
    links.set(join(source, `layer-${level}`, 'next-a'), {
      target: join('..', `layer-${level + 1}`),
      kind: 'dir',
      backingPath: nextDir,
    })
    links.set(join(source, `layer-${level}`, 'next-b'), {
      target: join('..', `layer-${level + 1}`),
      kind: 'dir',
      backingPath: nextDir,
    })
  }

  let payloadCopies = 0
  let leafCopies = 0
  const { wrappedFs, inspectLinkType } = withVirtualSymlinks(
    {
      ...fsPromises,
      symlink: async (target, path, type) => {
        if (type !== 'junction') {
          throw Object.assign(new Error('EPERM: operation not permitted, symlink'), {
            code: 'EPERM',
          })
        }
        await fsPromises.symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir')
      },
      copyFile: async (src, dst, mode) => {
        if (String(src).endsWith('payload.txt')) payloadCopies++
        if (String(src).endsWith('leaf.txt')) leafCopies++
        await fsPromises.copyFile(src, dst, mode)
      },
    },
    links
  )

  await copyWindowsReleaseTree(
    source,
    staging,
    wrappedFs,
    pathModule,
    { inspectLinkType, isNetworkDrive: async () => false },
    finalProfile
  )
  await rename(staging, finalProfile)

  // Every physical file is copied strictly once; duplicate aliases and the 6-layer DAG resolve through finalProfile junctions.
  expect(payloadCopies).toBe(1)
  expect(leafCopies).toBe(1)
  expect(await readFile(join(finalProfile, 'node_modules', 'alias-a', 'payload.txt'), 'utf8')).toBe(
    'shared data'
  )
  expect(await readFile(join(finalProfile, 'node_modules', 'alias-b', 'payload.txt'), 'utf8')).toBe(
    'shared data'
  )
  expect(
    await readFile(join(finalProfile, 'node_modules', 'via-ext-junction', 'ext.txt'), 'utf8')
  ).toBe('external data')
  expect(
    await readFile(
      join(
        finalProfile,
        'layer-0',
        'next-a',
        'next-b',
        'next-a',
        'next-b',
        'next-a',
        'next-b',
        'leaf.txt'
      ),
      'utf8'
    )
  ).toBe('deep leaf')

  // Mutating the copied profile leaves source isolated (no cross-tree hard links).
  await writeFile(join(finalProfile, '.store', 'shared', 'payload.txt'), 'mutated')
  expect(await readFile(join(source, '.store', 'shared', 'payload.txt'), 'utf8')).toBe(
    'shared data'
  )

  // Consecutive upgrade (v2 -> v3.staging -> v3) when v2 is reached through a symlinked parent
  // directory (so rootSource !== realRootSource) must relocate internal junctions to v3 so pruning
  // the intermediate v2 slot keeps every internal link in v3 readable.
  const slotsAlias = join(root, 'slots-alias')
  await symlink(root, slotsAlias, process.platform === 'win32' ? 'junction' : 'dir')
  const v2ViaAlias = join(slotsAlias, 'profile')
  const stagingV3 = join(root, 'profile-v3.staging')
  const finalV3 = join(root, 'profile-v3')
  const unprivConsecutiveFs: typeof fsPromises = {
    ...fsPromises,
    symlink: async (target, path, type) => {
      if (type !== 'junction') {
        throw Object.assign(new Error('EPERM: operation not permitted, symlink'), {
          code: 'EPERM',
        })
      }
      await fsPromises.symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir')
    },
  }
  await copyWindowsReleaseTree(
    v2ViaAlias,
    stagingV3,
    unprivConsecutiveFs,
    pathModule,
    { inspectLinkType: async () => 'junction', isNetworkDrive: async () => false },
    finalV3
  )
  await rename(stagingV3, finalV3)

  // Prune the intermediate v2 slot and alias; every internal link in v3 must stay readable.
  await rm(slotsAlias, { recursive: true, force: true })
  await rm(finalProfile, { recursive: true, force: true })

  expect(await readFile(join(finalV3, 'node_modules', 'alias-a', 'payload.txt'), 'utf8')).toBe(
    'mutated'
  )
  expect(await readFile(join(finalV3, 'node_modules', 'alias-b', 'payload.txt'), 'utf8')).toBe(
    'mutated'
  )
  expect(await readFile(join(finalV3, 'node_modules', 'via-ext-junction', 'ext.txt'), 'utf8')).toBe(
    'external data'
  )
  expect(
    await readFile(
      join(
        finalV3,
        'layer-0',
        'next-a',
        'next-b',
        'next-a',
        'next-b',
        'next-a',
        'next-b',
        'leaf.txt'
      ),
      'utf8'
    )
  ).toBe('deep leaf')
  const relocatedDangling = await readlink(join(finalV3, 'node_modules', 'dangling-internal'))
  expect(relocatedDangling.replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '')).toBe(
    join(finalV3, 'missing-internal-dir')
  )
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

  // Verify opendir failure waits for sibling mkdir to actually finish before rejecting.
  const failSource = join(root, 'fail-source')
  const failDestination = join(root, 'fail-destination')
  await mkdir(failSource, { recursive: true })
  let mkdirStartedResolve!: () => void
  const mkdirStarted = new Promise<void>(resolve => {
    mkdirStartedResolve = resolve
  })
  let opendirRejectedResolve!: () => void
  const opendirRejected = new Promise<void>(resolve => {
    opendirRejectedResolve = resolve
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
      opendirRejectedResolve()
      throw Object.assign(new Error('simulated opendir failure'), { code: 'EACCES' })
    },
    mkdir: async (path, options) => {
      mkdirStartedResolve()
      await mkdirGate
      const result = await fsPromises.mkdir(path, options)
      mkdirFinished = true
      return result
    },
  }
  let settled = false
  const failPromise = copyWindowsReleaseTree(failSource, failDestination, failingOpendirFs).finally(
    () => {
      settled = true
    }
  )
  await opendirRejected
  // Yield a full macrotask tick so a broken Promise.all would settle before mkdir finishes.
  await new Promise(resolve => setImmediate(resolve))
  expect(settled).toBe(false)
  expect(mkdirFinished).toBe(false)
  releaseMkdir()
  await expect(failPromise).rejects.toMatchObject({ code: 'EACCES' })
  expect(mkdirFinished).toBe(true)
  expect((await lstat(failDestination)).isDirectory()).toBe(true)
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
