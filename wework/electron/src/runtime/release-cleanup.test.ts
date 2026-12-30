import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, toNamespacedPath } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { macosInstallationStage } from './macos-installation-paths.js'
import * as physicalRelease from './physical-release-files.js'
import { atomicReleaseWrite, ReleaseStore, type DesktopRelease } from './release-store.js'

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'wework-cleanup-test-'))
  roots.push(root)
  const store = new ReleaseStore(join(root, 'releases'))
  const release = (id: string): DesktopRelease => ({
    schemaVersion: 1,
    id,
    version: '1.1.0',
    executable: join(root, 'installed', 'host'),
    resources: join(root, 'installed', 'resources'),
    runtimeRoot: join(root, 'runtimes'),
    profileRoot: join(root, 'profile'),
    dataSchema: 1,
    readableDataSchemas: [1],
  })
  const current = release('current')
  await mkdir(current.profileRoot, { recursive: true })
  await writeFile(join(current.profileRoot, 'package.json'), '{}')
  for (const id of ['current', 'owner', 'unused']) await store.save(release(id))
  await atomicReleaseWrite(join(store.root, 'active'), current.id)
  return { root, store, current, release }
}

async function link(target: string, path: string): Promise<void> {
  await symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir')
}

test.each([
  'profileRoot',
  'runtimeRoot',
  'resources',
  'executable',
  'componentDataDirectory',
] as const)('cleanup preserves the slot owning a surviving %s reference', async field => {
  const { store, current } = await fixture()
  const owned = join(store.slot('owner'), 'data')
  await mkdir(owned)
  await writeFile(join(owned, 'keep'), 'live data')
  await writeFile(join(owned, 'package.json'), '{}')
  await store.save({ ...current, [field]: owned })

  expect(await store.prune()).toEqual({ status: 'completed' })

  expect(await readFile(join(owned, 'keep'), 'utf8')).toBe('live data')
  await expect(store.read('unused')).rejects.toMatchObject({ code: 'ENOENT' })
})

test('cleanup recognizes a component owner at the slot root', async () => {
  const { store, current } = await fixture()
  await store.save({ ...current, componentDataDirectory: store.slot('owner') })

  expect(await store.prune()).toEqual({ status: 'completed' })

  expect((await store.read('owner')).id).toBe('owner')
  await expect(store.read('unused')).rejects.toMatchObject({ code: 'ENOENT' })
})

test('cleanup recognizes native namespaced paths for a component owner', async () => {
  const { store, current } = await fixture()
  await store.save({ ...current, componentDataDirectory: toNamespacedPath(store.slot('owner')) })

  expect(await store.prune()).toEqual({ status: 'completed' })

  expect((await store.read('owner')).id).toBe('owner')
  await expect(store.read('unused')).rejects.toMatchObject({ code: 'ENOENT' })
})

test('cleanup traverses shared and cyclic dependencies and expires them when unreferenced', async () => {
  const { store, current, release } = await fixture()
  await store.save({ ...release('owner'), runtimeRoot: join(store.slot('dependency'), 'runtimes') })
  await store.save({ ...release('dependency'), retainedRelease: 'owner' })
  await store.save({ ...current, profileRoot: join(store.slot('owner'), 'profile') })
  await mkdir(join(store.slot('owner'), 'profile'))
  await writeFile(join(store.slot('owner'), 'profile', 'package.json'), '{}')

  expect(await store.prune()).toEqual({ status: 'completed' })
  expect((await store.read('dependency')).id).toBe('dependency')

  await store.save(current)
  expect(await store.prune()).toEqual({ status: 'completed' })
  await expect(store.read('owner')).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(store.read('dependency')).rejects.toMatchObject({ code: 'ENOENT' })
})

test('cleanup resolves a store alias and a profile alias to their physical owner', async () => {
  const { root, store, current } = await fixture()
  const profile = join(store.slot('owner'), 'profile')
  await mkdir(profile)
  await writeFile(join(profile, 'package.json'), '{"preserved":true}')
  const profileAlias = join(root, 'live-profile')
  await link(profile, profileAlias)
  await store.save({ ...current, profileRoot: profileAlias })
  const storeAlias = join(root, 'release-alias')
  await link(store.root, storeAlias)

  expect(await new ReleaseStore(storeAlias).prune()).toEqual({ status: 'completed' })

  expect(await realpath(profileAlias)).toBe(await realpath(profile))
  expect(await readFile(join(profileAlias, 'package.json'), 'utf8')).toContain('preserved')
  await expect(store.read('unused')).rejects.toMatchObject({ code: 'ENOENT' })
})

test('cleanup retains every intermediate profile link owner', async () => {
  const { store, current, release } = await fixture()
  for (const id of ['intermediate', 'physical']) await store.save(release(id))
  const profile = join(store.slot('physical'), 'profile')
  await mkdir(profile)
  await writeFile(join(profile, 'package.json'), '{}')
  await link(profile, join(store.slot('intermediate'), 'profile'))
  await link(join(store.slot('intermediate'), 'profile'), join(store.slot('owner'), 'profile'))
  await store.save({ ...current, profileRoot: join(store.slot('owner'), 'profile') })

  expect(await store.prune()).toEqual({ status: 'completed' })

  for (const id of ['owner', 'intermediate', 'physical']) expect((await store.read(id)).id).toBe(id)
  expect(await readFile(join(store.slot('owner'), 'profile', 'package.json'), 'utf8')).toBe('{}')
})

test.each(['marker', 'preserved-data'] as const)(
  'cleanup retains dependencies of newer data referenced by %s',
  async source => {
    const { store, release } = await fixture()
    await store.save({
      ...release('owner'),
      profileRoot: join(store.slot('dependency'), 'profile'),
    })
    await store.save(release('dependency'))
    if (source === 'marker')
      await atomicReleaseWrite(join(store.slot('owner'), 'preserved-data-snapshot'), 'saved')
    else {
      const preserved = join(store.root, 'preserved-data', 'saved')
      await mkdir(preserved, { recursive: true })
      await atomicReleaseWrite(join(preserved, 'retained-release'), 'owner')
    }
    await mkdir(join(store.root, 'snapshots', 'saved'), { recursive: true })
    await writeFile(join(store.root, 'snapshots', 'saved', 'keep'), 'snapshot')

    expect(await store.prune()).toEqual({ status: 'completed' })

    expect((await store.read('dependency')).id).toBe('dependency')
    expect(await readFile(join(store.root, 'snapshots', 'saved', 'keep'), 'utf8')).toBe('snapshot')
    await expect(store.read('unused')).rejects.toMatchObject({ code: 'ENOENT' })
  }
)

test.each([
  'missing-owner',
  'corrupt-owner',
  'missing-profile',
  'broken-link',
  'corrupt-marker',
  'corrupt-activation',
] as const)('cleanup makes no deletions when ownership is uncertain: %s', async failure => {
  const { store, current } = await fixture()
  const profile = join(store.slot('owner'), 'profile')
  await store.save(
    failure === 'broken-link'
      ? { ...current, componentDataDirectory: profile }
      : { ...current, profileRoot: profile }
  )
  if (failure !== 'broken-link' && failure !== 'missing-profile') {
    await mkdir(profile)
    await writeFile(join(profile, 'package.json'), '{}')
  }
  if (failure === 'missing-owner') await rm(join(store.slot('owner'), 'release.json'))
  if (failure === 'corrupt-owner') await writeFile(join(store.slot('owner'), 'release.json'), '{}')
  if (failure === 'broken-link') await link(join(store.root, 'absent'), profile)
  if (failure === 'corrupt-marker')
    await atomicReleaseWrite(join(store.slot('owner'), 'preserved-data-snapshot'), '{')
  if (failure === 'corrupt-activation')
    await atomicReleaseWrite(join(store.root, 'last-activation.json'), '{}')
  const marker = join(store.slot('unused'), 'preserved-data-snapshot')
  const markerValue = JSON.stringify({
    kind: 'macos-source-owner',
    owner: 'expired',
    snapshot: 'old',
  })
  await atomicReleaseWrite(marker, markerValue)
  const snapshot = join(store.root, 'snapshots', 'obsolete')
  await mkdir(snapshot, { recursive: true })
  await writeFile(join(snapshot, 'keep'), 'must survive')

  expect(await store.prune()).toMatchObject({
    status: 'skipped',
    reason:
      failure === 'broken-link' ? 'Release cleanup encountered a broken link' : expect.any(String),
  })

  expect((await store.read('unused')).id).toBe('unused')
  expect(await readFile(marker, 'utf8')).toBe(markerValue)
  expect(await readFile(join(snapshot, 'keep'), 'utf8')).toBe('must survive')
  expect((await store.active())?.id).toBe('current')
})

test('cleanup continues removing remaining obsolete slots and snapshots when one slot fails', async () => {
  const { store, release } = await fixture()
  await store.save(release('locked-old'))
  await store.save(release('removable-old'))
  const snapshot = join(store.root, 'snapshots', 'obsolete')
  await mkdir(snapshot, { recursive: true })
  await writeFile(join(snapshot, 'keep'), 'stale')
  const lockedPath = store.slot('locked-old')
  const originalRemove = physicalRelease.removePhysicalRelease
  vi.spyOn(physicalRelease, 'removePhysicalRelease').mockImplementation(async path => {
    if (path === lockedPath)
      throw new Error(`Physical release remove failed for ${path}: EPERM: operation not permitted`)
    return originalRemove(path)
  })

  const result = await store.prune()

  expect(result).toEqual({
    status: 'partial',
    failures: [
      {
        kind: 'release',
        path: lockedPath,
        reason: `Physical release remove failed for ${lockedPath}: EPERM: operation not permitted`,
      },
    ],
  })
  expect((await store.read('locked-old')).id).toBe('locked-old')
  await expect(store.read('removable-old')).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(store.read('unused')).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(readFile(join(snapshot, 'keep'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test.runIf(process.platform !== 'win32')(
  'cleanup retains an obsolete slot when its macOS installation stage fails to delete',
  async () => {
    const { root, store, current, release } = await fixture()
    const installed = join(root, 'Applications', 'WeWork.app')
    const executable = join(installed, 'Contents', 'MacOS', 'WeWork')
    await mkdir(dirname(executable), { recursive: true })
    await writeFile(executable, '')
    await store.save({ ...current, executable })
    await atomicReleaseWrite(join(store.root, 'macos-application'), installed)
    await store.save(release('staged-old'))
    const stageDir = dirname(macosInstallationStage(executable, 'staged-old'))
    await mkdir(stageDir, { recursive: true })
    await atomicReleaseWrite(
      join(stageDir, 'release-owner.json'),
      JSON.stringify({
        schemaVersion: 1,
        storeRoot: await realpath(store.root),
        releaseId: 'staged-old',
      })
    )
    const originalRemove = physicalRelease.removePhysicalRelease
    vi.spyOn(physicalRelease, 'removePhysicalRelease').mockImplementation(async (path, options) => {
      if (path === stageDir)
        throw new Error(`Physical release remove failed for ${path}: EACCES: permission denied`)
      return originalRemove(path, options)
    })

    const result = await store.prune()

    expect(result).toEqual({
      status: 'partial',
      failures: [
        {
          kind: 'release',
          path: stageDir,
          reason: `Physical release remove failed for ${stageDir}: EACCES: permission denied`,
        },
      ],
    })
    // Retaining staged-old keeps it discoverable for future prunes and prevents
    // pruneAbandonedStages from treating stageDir as an orphaned stage.
    expect((await store.read('staged-old')).id).toBe('staged-old')
    expect(await readFile(join(stageDir, 'release-owner.json'), 'utf8')).toContain('staged-old')
    await expect(store.read('unused')).rejects.toMatchObject({ code: 'ENOENT' })
  }
)

test('cleanup stops once its total time budget is exhausted', async () => {
  const { store, release } = await fixture()
  await store.save(release('slow-1'))
  await store.save(release('slow-2'))
  let clock = 1_000
  const calls: Array<{ path: string; timeoutMs?: number }> = []
  vi.spyOn(physicalRelease, 'removePhysicalRelease').mockImplementation(async (path, options) => {
    calls.push({ path, timeoutMs: options?.timeoutMs })
    clock += 600
    throw new Error(`Physical release remove failed for ${path}: EBUSY`)
  })

  const result = await store.prune({ budgetMs: 500, now: () => clock })

  expect(calls).toHaveLength(1)
  expect(calls[0]?.timeoutMs).toBe(500)
  expect(result).toMatchObject({
    status: 'partial',
    failures: [
      { kind: 'release', path: calls[0]!.path, reason: expect.stringContaining('EBUSY') },
      { kind: 'release', reason: expect.stringContaining('time budget (500ms) exhausted') },
    ],
  })
})
