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
  resumePendingProfileRelocation,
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

test('does not block healthy launches on failing baseline, preserves unknown backups, and enforces real-path boundaries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wework-relocate-safety-'))
  roots.push(root)
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'

  // 1. Healthy already-selected profile and symlink-to-symlink switch must never be blocked
  //    by a broken/failing baseline relocation journal; only missing pointer blocks on baseline.
  const activeTarget = join(root, 'active-profile')
  const nextTarget = join(root, 'next-profile')
  const brokenBaseline = join(root, 'broken-baseline')
  const live = currentCoreProfile(root)
  await mkdir(activeTarget, { recursive: true })
  await mkdir(nextTarget, { recursive: true })
  await mkdir(brokenBaseline, { recursive: true })
  await writeFile(join(activeTarget, 'package.json'), '{"version":"active"}')
  await writeFile(join(nextTarget, 'package.json'), '{"version":"next"}')
  await writeFile(
    join(brokenBaseline, '.wework-profile-relocation.json'),
    JSON.stringify({
      version: 2,
      oldRoots: [live],
      target: join(root, 'other-unrelated-target'),
      txDir: '.wework-profile-relocation-broken',
    })
  )
  await mkdir(join(live, '..'), { recursive: true })
  await symlink(activeTarget, live, linkType)
  // Already selected -> succeeds without touching brokenBaseline.
  await expect(selectReleaseProfile(root, activeTarget, brokenBaseline)).resolves.toBeUndefined()
  // Symlink-to-symlink switch -> succeeds without touching brokenBaseline.
  await expect(selectReleaseProfile(root, nextTarget, brokenBaseline)).resolves.toBeUndefined()
  expect(await readFile(join(live, 'package.json'), 'utf8')).toContain('next')
  // Missing pointer -> publishing depends on baseline recovery, so broken baseline blocks switch.
  await rm(live, { force: true })
  await expect(selectReleaseProfile(root, nextTarget, brokenBaseline)).rejects.toThrow(
    /does not match/i
  )

  // 2. Unreadable or corrupt metadata and non-ENOENT lstat errors must preserve parked backups.
  const backupProfile = join(root, 'backup-profile')
  const oldRoot = join(root, 'old-root')
  const backupTxName = '.wework-profile-relocation-backup-tx'
  const backupTxDir = join(backupProfile, backupTxName)
  await mkdir(join(backupProfile, 'real-dir'), { recursive: true })
  await mkdir(backupTxDir, { recursive: true })
  await writeFile(join(backupProfile, 'real-dir', 'data.txt'), 'ok')
  const metaPath = join(backupTxDir, 'slot-1.meta')
  const newPath = join(backupTxDir, 'slot-1.new')
  const oldPath = join(backupTxDir, 'slot-1.old')
  await writeFile(metaPath, '{corrupt-json')
  await symlink(join(backupProfile, 'real-dir'), newPath, linkType)
  await symlink(join(oldRoot, 'real-dir'), oldPath, linkType)

  await expect(
    relocateInternalProfileLinks(backupProfile, [oldRoot], backupProfile, {
      txDir: backupTxName,
    })
  ).rejects.toThrow(/missing or invalid metadata/i)
  expect((await lstat(oldPath)).isSymbolicLink()).toBe(true)
  expect((await lstat(newPath)).isSymbolicLink()).toBe(true)
  expect((await lstat(metaPath)).isFile()).toBe(true)

  // Valid metadata, but readFile(metaPath) hits EACCES -> preserve all backups.
  await writeFile(metaPath, JSON.stringify({ relPath: 'restored-alias' }))
  await expect(
    relocateInternalProfileLinks(backupProfile, [oldRoot], backupProfile, {
      txDir: backupTxName,
      ops: {
        readFile: async (path, options) => {
          if (String(path) === metaPath) {
            throw Object.assign(new Error('EACCES: cannot read meta'), { code: 'EACCES' })
          }
          return fsPromises.readFile(path, options)
        },
      },
    })
  ).rejects.toMatchObject({ code: 'EACCES' })
  expect((await lstat(oldPath)).isSymbolicLink()).toBe(true)
  expect((await lstat(newPath)).isSymbolicLink()).toBe(true)

  // Valid metadata, but lstat(originalPath) hits EACCES (not ENOENT) -> do not overwrite or delete.
  await expect(
    relocateInternalProfileLinks(backupProfile, [oldRoot], backupProfile, {
      txDir: backupTxName,
      ops: {
        lstat: async path => {
          if (String(path).endsWith('restored-alias')) {
            throw Object.assign(new Error('EACCES: cannot stat original'), { code: 'EACCES' })
          }
          return fsPromises.lstat(path)
        },
      },
    })
  ).rejects.toMatchObject({ code: 'EACCES' })
  expect((await lstat(oldPath)).isSymbolicLink()).toBe(true)
  expect((await lstat(newPath)).isSymbolicLink()).toBe(true)

  // 3. Real-path containment checks: mismatched journal target, symlinked txDir, and
  //    intermediate junction/symlink parent in slot.meta must all be rejected before touching outside.
  const outsideDir = join(root, 'outside-dir')
  await mkdir(outsideDir, { recursive: true })
  await writeFile(join(outsideDir, 'keep.txt'), 'outside-intact')

  // 3a. Mismatched journal target does not touch txDir.
  const foreignProfile = join(root, 'foreign-profile')
  const foreignTx = join(foreignProfile, '.wework-profile-relocation-foreign')
  await mkdir(foreignTx, { recursive: true })
  await writeFile(join(foreignTx, 'keep.txt'), 'foreign-tx-intact')
  await writeFile(
    join(foreignProfile, '.wework-profile-relocation.json'),
    JSON.stringify({
      version: 2,
      oldRoots: [oldRoot],
      target: join(root, 'different-profile'),
      txDir: '.wework-profile-relocation-foreign',
    })
  )
  await expect(resumePendingProfileRelocation(foreignProfile)).rejects.toThrow(/does not match/i)
  expect(await readFile(join(foreignTx, 'keep.txt'), 'utf8')).toBe('foreign-tx-intact')

  // 3a-ii. Empty, corrupt, or non-regular top-level journals must fail and preserve the unfinished
  //        transaction instead of being ignored or deleted.
  const emptyJournalProfile = join(root, 'empty-journal-profile')
  const emptyJournalPath = join(emptyJournalProfile, '.wework-profile-relocation.json')
  const emptyJournalTx = join(emptyJournalProfile, '.wework-profile-relocation-unfinished')
  await mkdir(emptyJournalTx, { recursive: true })
  await writeFile(join(emptyJournalTx, 'slot.old'), 'parked-link')
  await writeFile(emptyJournalPath, '')
  await expect(resumePendingProfileRelocation(emptyJournalProfile)).rejects.toThrow(
    /cannot resume interrupted profile relocation/i
  )
  expect((await lstat(emptyJournalPath)).isFile()).toBe(true)
  expect(await readFile(join(emptyJournalTx, 'slot.old'), 'utf8')).toBe('parked-link')

  await writeFile(emptyJournalPath, '{"version":2,"broken":true}')
  await expect(resumePendingProfileRelocation(emptyJournalProfile)).rejects.toThrow(
    /cannot resume interrupted profile relocation/i
  )
  expect((await lstat(emptyJournalPath)).isFile()).toBe(true)
  expect(await readFile(join(emptyJournalTx, 'slot.old'), 'utf8')).toBe('parked-link')

  // Non-regular journals (directory or symlink/junction) must be rejected before reading.
  const dirJournalProfile = join(root, 'dir-journal-profile')
  const dirJournalPath = join(dirJournalProfile, '.wework-profile-relocation.json')
  await mkdir(dirJournalPath, { recursive: true })
  await expect(resumePendingProfileRelocation(dirJournalProfile)).rejects.toThrow(
    /not a regular file/i
  )
  expect((await lstat(dirJournalPath)).isDirectory()).toBe(true)

  const linkJournalProfile = join(root, 'link-journal-profile')
  const linkJournalPath = join(linkJournalProfile, '.wework-profile-relocation.json')
  await mkdir(linkJournalProfile, { recursive: true })
  await symlink(outsideDir, linkJournalPath, linkType)
  await expect(resumePendingProfileRelocation(linkJournalProfile)).rejects.toThrow(
    /not a regular file/i
  )
  expect((await lstat(linkJournalPath)).isSymbolicLink()).toBe(true)

  // 3a-iii. Corrupt top-level journal on a readable target must NOT block normal startup
  //         via selectReleaseProfile: it pauses risky relocation, keeps journal + txDir intact,
  //         and lets the readable profile open, while mutating cloneReleaseProfile still refuses.
  const readableCorruptRoot = join(root, 'readable-corrupt-launch')
  const readableCorruptTarget = join(readableCorruptRoot, 'active-slot')
  const readableCorruptJournal = join(readableCorruptTarget, '.wework-profile-relocation.json')
  const readableCorruptTx = join(readableCorruptTarget, '.wework-profile-relocation-paused')
  const readableCorruptLive = currentCoreProfile(readableCorruptRoot)
  await mkdir(readableCorruptTx, { recursive: true })
  await writeFile(join(readableCorruptTarget, 'package.json'), '{"version":"readable"}')
  await writeFile(join(readableCorruptTx, 'slot-kept.old'), 'kept-backup')
  await writeFile(readableCorruptJournal, '{corrupt-journal')
  await mkdir(join(readableCorruptLive, '..'), { recursive: true })
  await symlink(readableCorruptTarget, readableCorruptLive, linkType)
  await expect(
    selectReleaseProfile(
      readableCorruptRoot,
      readableCorruptTarget,
      join(readableCorruptRoot, 'legacy')
    )
  ).resolves.toBeUndefined()
  expect(await readFile(join(readableCorruptLive, 'package.json'), 'utf8')).toContain('readable')
  expect(await readFile(readableCorruptJournal, 'utf8')).toBe('{corrupt-journal')
  expect(await readFile(join(readableCorruptTx, 'slot-kept.old'), 'utf8')).toBe('kept-backup')
  await expect(
    cloneReleaseProfile(readableCorruptTarget, join(readableCorruptRoot, 'cloned-slot'))
  ).rejects.toThrow(/cannot resume interrupted profile relocation/i)

  // Switching from a healthy active pointer to a DIFFERENT target whose relocation journal is
  // damaged must fail before touching the existing pointer, keeping the original slot intact.
  const healthyCurrentSlot = join(readableCorruptRoot, 'healthy-current-slot')
  await mkdir(healthyCurrentSlot, { recursive: true })
  await writeFile(join(healthyCurrentSlot, 'package.json'), '{"version":"healthy-current"}')
  await rm(readableCorruptLive, { force: true })
  await symlink(healthyCurrentSlot, readableCorruptLive, linkType)
  await expect(
    selectReleaseProfile(
      readableCorruptRoot,
      readableCorruptTarget,
      join(readableCorruptRoot, 'legacy')
    )
  ).rejects.toThrow(/cannot resume interrupted profile relocation/i)
  expect(await readFile(join(readableCorruptLive, 'package.json'), 'utf8')).toContain(
    'healthy-current'
  )
  expect(await readFile(readableCorruptJournal, 'utf8')).toBe('{corrupt-journal')
  expect(await readFile(join(readableCorruptTx, 'slot-kept.old'), 'utf8')).toBe('kept-backup')

  // 3a-iv. Non-regular .meta inside txDir (symlink/junction or directory) must be rejected
  //        before reading and must preserve parked .old/.new backups intact.
  const nonRegularMetaProfile = join(root, 'nonregular-meta-profile')
  const nonRegularMetaTxName = '.wework-profile-relocation-meta-link'
  const nonRegularMetaTxDir = join(nonRegularMetaProfile, nonRegularMetaTxName)
  const nonRegularMetaPath = join(nonRegularMetaTxDir, 'slot-m.meta')
  const nonRegularOldPath = join(nonRegularMetaTxDir, 'slot-m.old')
  const nonRegularNewPath = join(nonRegularMetaTxDir, 'slot-m.new')
  await mkdir(nonRegularMetaTxDir, { recursive: true })
  await symlink(outsideDir, nonRegularMetaPath, linkType)
  await symlink(oldRoot, nonRegularOldPath, linkType)
  await symlink(nonRegularMetaProfile, nonRegularNewPath, linkType)
  let readMetaCalled = false
  await expect(
    relocateInternalProfileLinks(nonRegularMetaProfile, [oldRoot], nonRegularMetaProfile, {
      txDir: nonRegularMetaTxName,
      ops: {
        readFile: async (path, options) => {
          if (String(path) === nonRegularMetaPath) readMetaCalled = true
          return fsPromises.readFile(path, options)
        },
      },
    })
  ).rejects.toThrow(/not a regular file/i)
  expect(readMetaCalled).toBe(false)
  expect((await lstat(nonRegularOldPath)).isSymbolicLink()).toBe(true)
  expect((await lstat(nonRegularNewPath)).isSymbolicLink()).toBe(true)
  expect((await lstat(nonRegularMetaPath)).isSymbolicLink()).toBe(true)

  // 3b. Symlinked txDir pointing outside must be rejected without touching outsideDir.
  const symlinkTxProfile = join(root, 'symlink-tx-profile')
  const symlinkTxName = '.wework-profile-relocation-escaped'
  await mkdir(symlinkTxProfile, { recursive: true })
  await symlink(outsideDir, join(symlinkTxProfile, symlinkTxName), linkType)
  await expect(
    relocateInternalProfileLinks(symlinkTxProfile, [oldRoot], symlinkTxProfile, {
      txDir: symlinkTxName,
    })
  ).rejects.toThrow(/not a real directory/i)
  expect(await readFile(join(outsideDir, 'keep.txt'), 'utf8')).toBe('outside-intact')

  // 3c. Intermediate junction/symlink parent in meta.relPath must be rejected without writing outside.
  const escapeProfile = join(root, 'escape-profile')
  const escapeTxName = '.wework-profile-relocation-escape-parent'
  const escapeTxDir = join(escapeProfile, escapeTxName)
  await mkdir(escapeTxDir, { recursive: true })
  await symlink(outsideDir, join(escapeProfile, 'escape-parent'), linkType)
  const escapeNew = join(escapeTxDir, 'slot-esc.new')
  const escapeOld = join(escapeTxDir, 'slot-esc.old')
  await writeFile(
    join(escapeTxDir, 'slot-esc.meta'),
    JSON.stringify({ relPath: 'escape-parent/victim-link' })
  )
  await symlink(escapeProfile, escapeNew, linkType)
  await symlink(oldRoot, escapeOld, linkType)
  await expect(
    relocateInternalProfileLinks(escapeProfile, [oldRoot], escapeProfile, {
      txDir: escapeTxName,
    })
  ).rejects.toThrow(/outside the physical profile tree/i)
  await expect(lstat(join(outsideDir, 'victim-link'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await lstat(escapeOld)).isSymbolicLink()).toBe(true)
  expect((await lstat(escapeNew)).isSymbolicLink()).toBe(true)
})
