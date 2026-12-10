import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  cloneReleaseProfile,
  currentCoreProfile,
  profileRevision,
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
    // Nested chained internal junctions + dangling internal junction + external junction.
    await symlink(join(source, 'nested', 'real-dir'), join(source, 'nested', 'alias-1'), linkType)
    await symlink(join(source, 'nested', 'alias-1'), join(source, 'alias-2'), linkType)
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

    // Simulate online update switching to a new slot, mutating it, then rolling back to retained-profile.
    const target = join(root, 'target-profile')
    await mkdir(join(target, 'nested', 'real-dir'), { recursive: true })
    await writeFile(join(target, 'package.json'), '{"version":"target"}')
    await writeFile(join(target, 'nested', 'real-dir', 'data.txt'), 'target-alias-payload')
    await symlink(join(target, 'nested', 'real-dir'), join(target, 'alias-2'), linkType)
    await selectReleaseProfile(root, target, join(root, 'legacy'))
    expect(await readFile(join(live, 'alias-2', 'data.txt'), 'utf8')).toBe('target-alias-payload')

    await selectReleaseProfile(root, baseline, join(root, 'legacy'))
    await rm(target, { recursive: true, force: true })
    expect(await readFile(join(live, 'package.json'), 'utf8')).toBe('{"version":"running"}')
    expect(await readFile(join(live, 'alias-2', 'data.txt'), 'utf8')).toBe('running-alias-payload')
    expect(await readFile(join(live, 'external-link', 'ext.txt'), 'utf8')).toBe('external-payload')
    const relocatedAlias = (await readlink(join(baseline, 'alias-2')))
      .replace(/^\\\\\?\\/, '')
      .replace(/[\\/]+$/, '')
    expect(relocatedAlias).toBe(join(baseline, 'nested', 'alias-1'))
    const danglingTarget = (await readlink(join(baseline, 'dangling-internal')))
      .replace(/^\\\\\?\\/, '')
      .replace(/[\\/]+$/, '')
    expect(danglingTarget).toBe(join(baseline, 'missing-dir'))
  }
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
