import * as fsPromises from 'node:fs/promises'
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  cloneReleaseProfile,
  currentCoreProfile,
  profileRevision,
  relocateInternalProfileLinks,
  retainReleaseProfile,
  selectReleaseProfile,
} from './release-profile.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

test.each([false, true])(
  'retains the stopped profile itself and relocates nested internal junctions for rollback (existing pointer: %s)',
  async pointer => {
    const root = await mkdtemp(join(tmpdir(), 'wework-retain-profile-'))
    roots.push(root)
    const live = currentCoreProfile(root)
    const source = pointer ? join(root, 'original-profile') : live
    const external = join(root, 'external-runtime')
    await mkdir(join(source, 'nested', 'real-dir'), { recursive: true })
    await mkdir(external, { recursive: true })
    await writeFile(join(source, 'package.json'), '{"version":"running"}')
    await writeFile(join(source, 'nested', 'real-dir', 'data.txt'), 'running-alias-payload')
    await writeFile(join(external, 'ext.txt'), 'external-payload')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    // Nested chained internal junctions + logical wework-core entry alias + dangling internal + external junction.
    await symlink(join(source, 'nested', 'real-dir'), join(source, 'nested', 'alias-1'), linkType)
    await symlink(join(source, 'nested', 'alias-1'), join(source, 'alias-2'), linkType)
    await symlink(join(live, 'nested', 'real-dir'), join(source, 'logical-alias'), linkType)
    await symlink(join(source, 'missing-dir'), join(source, 'dangling-internal'), linkType)
    await symlink(external, join(source, 'external-link'), linkType)
    if (pointer) {
      await mkdir(join(live, '..'), { recursive: true })
      await symlink(source, live, linkType)
    }
    const before = await lstat(source, { bigint: true })
    const baseline = join(root, 'retained-profile-1')
    await retainReleaseProfile(root, baseline)
    const retained = await lstat(baseline, { bigint: true })
    expect(retained.dev).toBe(before.dev)
    expect(retained.ino).toBe(before.ino)
    expect(await readFile(join(live, 'package.json'), 'utf8')).toContain('running')
    expect(await readFile(join(live, 'alias-2', 'data.txt'), 'utf8')).toBe('running-alias-payload')
    expect(await readFile(join(live, 'logical-alias', 'data.txt'), 'utf8')).toBe(
      'running-alias-payload'
    )

    // Simulate online update switching to a new slot, mutating it, then rolling back to retained-profile.
    const target = join(root, 'target-profile')
    await mkdir(join(target, 'nested', 'real-dir'), { recursive: true })
    await writeFile(join(target, 'package.json'), '{"version":"target"}')
    await writeFile(join(target, 'nested', 'real-dir', 'data.txt'), 'target-alias-payload')
    await symlink(join(target, 'nested', 'real-dir'), join(target, 'alias-2'), linkType)
    await selectReleaseProfile(root, target, join(root, 'legacy'))
    expect(await readFile(join(live, 'alias-2', 'data.txt'), 'utf8')).toBe('target-alias-payload')
    // Retained copy's logical-alias must stay isolated from the newly active target slot.
    expect(await readFile(join(baseline, 'logical-alias', 'data.txt'), 'utf8')).toBe(
      'running-alias-payload'
    )

    await selectReleaseProfile(root, baseline, join(root, 'legacy'))
    await rm(target, { recursive: true, force: true })
    expect(await readFile(join(live, 'package.json'), 'utf8')).toBe('{"version":"running"}')
    expect(await readFile(join(live, 'alias-2', 'data.txt'), 'utf8')).toBe('running-alias-payload')
    expect(await readFile(join(live, 'logical-alias', 'data.txt'), 'utf8')).toBe(
      'running-alias-payload'
    )
    expect(await readFile(join(live, 'external-link', 'ext.txt'), 'utf8')).toBe('external-payload')
    const relocatedAlias = (await readlink(join(baseline, 'alias-2')))
      .replace(/^\\\\\?\\/, '')
      .replace(/[\\/]+$/, '')
    expect(relocatedAlias).toBe(join(baseline, 'nested', 'alias-1'))
    const relocatedLogical = (await readlink(join(baseline, 'logical-alias')))
      .replace(/^\\\\\?\\/, '')
      .replace(/[\\/]+$/, '')
    expect(relocatedLogical).toBe(join(baseline, 'nested', 'real-dir'))
    const danglingTarget = (await readlink(join(baseline, 'dangling-internal')))
      .replace(/^\\\\\?\\/, '')
      .replace(/[\\/]+$/, '')
    expect(danglingTarget).toBe(join(baseline, 'missing-dir'))
  },
  20_000
)

test('reconstructs a missing profile pointer and switches it on subsequent launches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wework-profile-'))
  roots.push(root)
  const target = join(root, 'release-profile')
  const baseline = join(root, 'legacy-profile')
  await mkdir(target)
  await writeFile(join(target, 'package.json'), '{"version":"2"}')
  await selectReleaseProfile(root, target, baseline)
  const pointer = currentCoreProfile(root)
  expect((await lstat(pointer)).isSymbolicLink()).toBe(true)
  expect(await readFile(join(pointer, 'package.json'), 'utf8')).toContain('"2"')
  const other = join(root, 'other-profile')
  await mkdir(other)
  await writeFile(join(other, 'package.json'), '{"version":"3"}')
  await selectReleaseProfile(root, other, baseline)
  expect(await readFile(join(pointer, 'package.json'), 'utf8')).toContain('"3"')
  await selectReleaseProfile(root, other, baseline)
  expect(await readFile(join(pointer, 'package.json'), 'utf8')).toContain('"3"')
})

test('preserves the original physical profile before selecting a release', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wework-profile-'))
  roots.push(root)
  const original = currentCoreProfile(root)
  await mkdir(original, { recursive: true })
  await writeFile(join(original, 'package.json'), '{"version":"1"}')
  const target = join(root, 'release-profile')
  await mkdir(target)
  await writeFile(join(target, 'package.json'), '{"version":"2"}')
  const baseline = join(root, 'legacy-profile')
  await selectReleaseProfile(root, target, baseline)
  expect((await lstat(baseline)).isDirectory()).toBe(true)
  expect(await readFile(join(baseline, 'package.json'), 'utf8')).toContain('"1"')
  expect(await readFile(join(original, 'package.json'), 'utf8')).toContain('"2"')
})

test('cloning an active profile pointer isolates rollback changes from the live release', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wework-profile-clone-'))
  roots.push(root)
  const live = join(root, 'live-profile')
  await mkdir(live)
  await writeFile(join(live, 'package.json'), '{"version":"new"}')
  const component = join(root, 'component')
  await mkdir(component)
  await symlink(
    component,
    join(live, 'component'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  const pointer = join(root, 'active-profile')
  await symlink(live, pointer, process.platform === 'win32' ? 'junction' : 'dir')
  const before = await profileRevision(pointer)
  const cloned = join(root, 'rollback-profile')
  expect(await cloneReleaseProfile(pointer, cloned)).toBe(before)
  expect((await lstat(cloned)).isSymbolicLink()).toBe(false)
  expect(await readlink(join(cloned, 'component'))).toBe(await readlink(join(live, 'component')))
  await writeFile(join(cloned, 'package.json'), '{"version":"old"}')
  expect(await readFile(join(pointer, 'package.json'), 'utf8')).toBe('{"version":"new"}')
  expect(await profileRevision(pointer)).toBe(before)
})

test('preserves and resumes interrupted link relocation on transient failure or crash, and copies resolved file chains without EPERM races', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wework-relocate-recovery-'))
  roots.push(root)
  const oldRoot = join(root, 'old-profile')
  const movedProfile = join(root, 'retained-profile-crash')
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await mkdir(join(movedProfile, 'nested', 'real-dir'), { recursive: true })
  await writeFile(join(movedProfile, 'package.json'), '{"version":"recovered"}')
  await writeFile(join(movedProfile, 'nested', 'real-dir', 'leaf.txt'), 'leaf-payload')

  // 1. Transient Windows swap failure: rename(newTemp -> entryPath) fails after entryPath was parked
  //    at oldTemp. Original link must be restored intact, never deleted.
  const aliasPath = join(movedProfile, 'nested', 'alias-dir')
  await symlink(join(oldRoot, 'nested', 'real-dir'), aliasPath, linkType)
  let injectedFailure = false
  await expect(
    relocateInternalProfileLinks(movedProfile, [oldRoot], movedProfile, {
      platform: 'win32',
      ops: {
        symlink: (target, path, type) =>
          fsPromises.symlink(
            target,
            path,
            process.platform === 'win32' ? type : type === 'junction' ? 'dir' : type
          ),
        rename: async (src, dst) => {
          if (!injectedFailure && String(dst) === aliasPath) {
            injectedFailure = true
            throw Object.assign(new Error('EACCES: transient rename failure'), { code: 'EACCES' })
          }
          await fsPromises.rename(src, dst)
        },
      },
    })
  ).rejects.toMatchObject({ code: 'EACCES' })
  // Original link survived the failed swap.
  expect((await lstat(aliasPath)).isSymbolicLink()).toBe(true)
  expect((await readlink(aliasPath)).replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '')).toBe(
    join(oldRoot, 'nested', 'real-dir')
  )

  // 2. Crash mid-swap inside a dedicated transaction dir + un-relocated sibling + journal on disk:
  //    selectReleaseProfile resumes and recovers both links, removes txDir/journal, and never
  //    deletes or renames ordinary user files whose names happen to match old temp suffixes.
  const txDirName = '.wework-profile-relocation-crash-tx'
  const txDirPath = join(movedProfile, txDirName)
  const slotId = 'slot-mid-swap'
  await mkdir(txDirPath, { recursive: true })
  await writeFile(join(txDirPath, `${slotId}.meta`), JSON.stringify({ relPath: 'mid-swap-alias' }))
  await symlink(
    join(movedProfile, 'nested', 'real-dir'),
    join(txDirPath, `${slotId}.new`),
    linkType
  )
  await symlink(join(oldRoot, 'nested', 'real-dir'), join(txDirPath, `${slotId}.old`), linkType)
  const userNewLikeFile = join(movedProfile, 'user-note.wework-relocate-new.tmp')
  const userOldLikeFile = join(movedProfile, 'user-note.wework-relocate-old.tmp')
  await writeFile(userNewLikeFile, 'keep-user-new-like-file')
  await writeFile(userOldLikeFile, 'keep-user-old-like-file')
  await writeFile(
    join(movedProfile, '.wework-profile-relocation.json'),
    JSON.stringify({ version: 2, oldRoots: [oldRoot], target: movedProfile, txDir: txDirName })
  )
  await selectReleaseProfile(root, movedProfile, join(root, 'legacy'))
  const live = currentCoreProfile(root)
  expect(await readFile(join(live, 'mid-swap-alias', 'leaf.txt'), 'utf8')).toBe('leaf-payload')
  expect(await readFile(join(live, 'nested', 'alias-dir', 'leaf.txt'), 'utf8')).toBe('leaf-payload')
  expect(await readFile(userNewLikeFile, 'utf8')).toBe('keep-user-new-like-file')
  expect(await readFile(userOldLikeFile, 'utf8')).toBe('keep-user-old-like-file')
  await expect(lstat(join(movedProfile, 'user-note'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(lstat(join(movedProfile, '.wework-profile-relocation.json'))).rejects.toMatchObject({
    code: 'ENOENT',
  })
  await expect(lstat(txDirPath)).rejects.toMatchObject({ code: 'ENOENT' })

  // 2b. Interruption right after moving wework-core into baseline (pointer missing, baseline
  //     relocation unfinished): retrying selectReleaseProfile must recover baseline before
  //     publishing wework-core -> target so baseline's aliases stay isolated from target.
  const retryRoot = await mkdtemp(join(tmpdir(), 'wework-select-retry-'))
  roots.push(retryRoot)
  const retryLive = currentCoreProfile(retryRoot)
  const retryBaseline = join(retryRoot, 'legacy-profile')
  const retryTarget = join(retryRoot, 'target-profile')
  await mkdir(join(retryBaseline, 'nested', 'real-dir'), { recursive: true })
  await writeFile(join(retryBaseline, 'package.json'), '{"version":"old"}')
  await writeFile(join(retryBaseline, 'nested', 'real-dir', 'data.txt'), 'baseline-only-data')
  await symlink(
    join(retryLive, 'nested', 'real-dir'),
    join(retryBaseline, 'nested', 'alias'),
    linkType
  )
  await writeFile(
    join(retryBaseline, '.wework-profile-relocation.json'),
    JSON.stringify({
      version: 2,
      oldRoots: [retryLive],
      target: retryBaseline,
      txDir: '.wework-profile-relocation-retry-baseline',
    })
  )
  await mkdir(join(retryTarget, 'nested', 'real-dir'), { recursive: true })
  await writeFile(join(retryTarget, 'package.json'), '{"version":"new"}')
  await writeFile(join(retryTarget, 'nested', 'real-dir', 'data.txt'), 'target-new-data')
  await selectReleaseProfile(retryRoot, retryTarget, retryBaseline)
  expect(await readFile(join(retryLive, 'nested', 'real-dir', 'data.txt'), 'utf8')).toBe(
    'target-new-data'
  )
  expect(await readFile(join(retryBaseline, 'nested', 'alias', 'data.txt'), 'utf8')).toBe(
    'baseline-only-data'
  )
  await expect(lstat(join(retryBaseline, '.wework-profile-relocation.json'))).rejects.toMatchObject(
    { code: 'ENOENT' }
  )

  // 3. File link chain crossing an un-relocated directory alias under unprivileged Windows EPERM:
  //    fallback copyFile must read the resolved final physical file, never the stale intermediate alias.
  const chainRoot = join(root, 'chain-profile')
  const staleDirAlias = join(chainRoot, 'dir-alias')
  const fileLink = join(chainRoot, 'a-file-link.txt')
  const copiedSources: string[] = []
  await mkdir(join(chainRoot, 'real-dir'), { recursive: true })
  await writeFile(join(chainRoot, 'real-dir', 'leaf.txt'), 'chain-file-data')
  await symlink(join(oldRoot, 'real-dir'), staleDirAlias, linkType)
  // Simulate a file symlink pointing through the still-stale dir-alias into oldRoot.
  await relocateInternalProfileLinks(chainRoot, [oldRoot], chainRoot, {
    platform: 'win32',
    ops: {
      opendir: async (path, opts) => {
        const dir = await fsPromises.opendir(path, opts)
        let injected = false
        return new Proxy(dir, {
          get(target, prop, receiver) {
            if (prop === 'read' && String(path) === chainRoot) {
              return async () => {
                if (!injected) {
                  injected = true
                  return {
                    name: 'a-file-link.txt',
                    isSymbolicLink: () => true,
                    isDirectory: () => false,
                    isFile: () => false,
                  }
                }
                return target.read()
              }
            }
            const value = Reflect.get(target, prop, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      },
      readlink: async path => {
        if (String(path) === fileLink) return join(oldRoot, 'dir-alias', 'leaf.txt')
        return fsPromises.readlink(path)
      },
      symlink: async (target, path, type) => {
        if (type === 'file') {
          throw Object.assign(new Error('EPERM: operation not permitted, symlink'), {
            code: 'EPERM',
          })
        }
        await fsPromises.symlink(
          target,
          path,
          process.platform === 'win32' ? type : type === 'junction' ? 'dir' : type
        )
      },
      copyFile: async (src, dst) => {
        copiedSources.push(String(src))
        await fsPromises.copyFile(src, dst)
      },
      rename: async (src, dst) => {
        if (String(src) === fileLink) return
        await fsPromises.rename(src, dst)
      },
    },
  })
  expect(copiedSources).toEqual([join(chainRoot, 'real-dir', 'leaf.txt')])
  expect(await readFile(fileLink, 'utf8')).toBe('chain-file-data')
  expect(await readFile(join(chainRoot, 'dir-alias', 'leaf.txt'), 'utf8')).toBe('chain-file-data')
})
