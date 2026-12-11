import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { ReleaseStore, type DesktopRelease } from './release-store.js'
import {
  cloneReleaseProfile,
  currentCoreProfile,
  retainReleaseProfile,
  selectReleaseProfile,
} from './release-profile.js'
import { settleReleaseBeforeStartup } from './release-startup-recovery.js'
import {
  acknowledgeWindowsInstallation,
  pendingWindowsInstallation,
  prepareWindowsInstallationProfile,
  windowsInstallationId,
} from './windows-release-installation.js'

const roots: string[] = []
const token = '134000000000012345'

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'wework-windows-install-'))
  roots.push(root)
  const store = new ReleaseStore(join(root, 'releases'))
  const executable = join(root, 'installed with spaces', 'Wework.exe')
  await mkdir(dirname(executable))
  const marker = join(dirname(executable), 'wework-installed-release')
  return { root, store, executable, marker }
}

test('the installer entry takes over once per installation and ignores markers in other versions', async () => {
  const { store, executable, marker } = await fixture()
  await writeFile(marker, `0.6.7\n${token}`)
  await expect(pendingWindowsInstallation(store, executable, '0.6.7', 'win32')).resolves.toBe(token)
  await expect(pendingWindowsInstallation(store, executable, '0.6.6', 'win32')).resolves.toBeNull()
  await acknowledgeWindowsInstallation(store, token)
  await expect(pendingWindowsInstallation(store, executable, '0.6.7', 'win32')).resolves.toBeNull()
  await writeFile(marker, '0.6.8\n134000000000012346')
  await expect(pendingWindowsInstallation(store, executable, '0.6.8', 'win32')).resolves.toBe(
    '134000000000012346'
  )
})

test('settles an unstarted update, then stages a copy of the healthy profile for the installer', async () => {
  const { root, store, executable } = await fixture()
  const source: DesktopRelease = {
    id: 'source',
    version: '0.6.5',
    executable,
    resources: join(root, 'resources'),
    runtimeRoot: join(root, 'runtime'),
    profileRoot: currentCoreProfile(root),
    dataSchema: 1,
    readableDataSchemas: [1],
    schemaVersion: 1,
  }
  const target = { ...source, id: 'target', version: '0.6.6' }
  await mkdir(join(source.profileRoot, 'nested', 'real-dir'), { recursive: true })
  await writeFile(join(source.profileRoot, 'package.json'), '{"name":"preserved-profile"}')
  await writeFile(join(source.profileRoot, 'nested', 'real-dir', 'data.txt'), 'v1-data')
  await symlink(
    join('real-dir'),
    join(source.profileRoot, 'nested', 'alias'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  await store.save(source)
  await store.save(target)
  await writeFile(join(store.root, 'active'), source.id)
  await store.activate(target, 'snapshot')
  const confirmRestore = vi.fn(async () => false)
  await expect(settleReleaseBeforeStartup(store, root, confirmRestore, true)).resolves.toBe(true)
  expect(confirmRestore).not.toHaveBeenCalled()
  await expect(store.activation()).resolves.toBeNull()
  await expect(store.active()).resolves.toMatchObject({ id: source.id })
  const installed = windowsInstallationId('0.6.7', token)
  await prepareWindowsInstallationProfile(store, root, installed)
  const profile = join(store.slot(installed), 'profile')
  // Add an absolute internal junction inside the installed slot (matching unprivileged Windows
  // staging relocation) so retainReleaseProfile must relocate it on online update.
  await symlink(
    join(profile, 'nested', 'real-dir'),
    join(profile, 'nested', 'abs-alias'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  expect(await realpath(currentCoreProfile(root))).toBe(await realpath(profile))
  await expect(readFile(join(profile, 'package.json'), 'utf8')).resolves.toContain(
    'preserved-profile'
  )
  await expect(
    readFile(join(currentCoreProfile(root), 'nested', 'abs-alias', 'data.txt'), 'utf8')
  ).resolves.toBe('v1-data')
  await expect(prepareWindowsInstallationProfile(store, root, installed)).resolves.toBeUndefined()

  // Simulate online update after installer takeover: clone to new slot, retain installed profile
  // as retained-profile-*, switch live to online slot, mutate it, then roll back to retained-profile-*.
  const onlineProfile = join(store.slot('online-0.6.8'), 'profile')
  await cloneReleaseProfile(currentCoreProfile(root), onlineProfile)
  await writeFile(join(onlineProfile, 'nested', 'real-dir', 'data.txt'), 'v2-online-data')
  const retainedProfile = join(store.slot(installed), 'retained-profile-rollback')
  await retainReleaseProfile(root, retainedProfile)
  await selectReleaseProfile(root, onlineProfile, join(store.root, 'legacy-profile'))
  await expect(
    readFile(join(currentCoreProfile(root), 'nested', 'alias', 'data.txt'), 'utf8')
  ).resolves.toBe('v2-online-data')

  await selectReleaseProfile(root, retainedProfile, join(store.root, 'legacy-profile'))
  await rm(onlineProfile, { recursive: true, force: true })
  await expect(
    readFile(join(currentCoreProfile(root), 'nested', 'abs-alias', 'data.txt'), 'utf8')
  ).resolves.toBe('v1-data')
  const retainedAbsTarget = (await readlink(join(retainedProfile, 'nested', 'abs-alias')))
    .replace(/^\\\\\?\\/, '')
    .replace(/[\\/]+$/, '')
  expect(retainedAbsTarget).toBe(join(retainedProfile, 'nested', 'real-dir'))
})

test('keeps the transaction when a data restore requires explicit consent', async () => {
  const { root, store } = await fixture()
  const activation = {
    from: 'source',
    to: 'target',
    token: 'trial',
    snapshot: 'snapshot',
    restoreRequired: true,
  }
  await mkdir(store.root)
  await writeFile(join(store.root, 'activation.json'), JSON.stringify(activation))
  await writeFile(join(store.root, 'data-opened'), activation.token)
  const confirmRestore = vi.fn(async () => false)
  await expect(settleReleaseBeforeStartup(store, root, confirmRestore, true)).resolves.toBe(false)
  expect(confirmRestore).toHaveBeenCalledOnce()
  await expect(store.activation()).resolves.toEqual(activation)
})

test('ignores malformed or unreadable Windows installation markers without blocking startup', async () => {
  const { store, executable, marker } = await fixture()
  await writeFile(marker, '0.6.7\nnot-a-filetime-token')
  await expect(pendingWindowsInstallation(store, executable, '0.6.7', 'win32')).resolves.toBeNull()
  await expect(readFile(marker, 'utf8')).resolves.toBe('0.6.7\nnot-a-filetime-token')

  await rm(marker, { force: true })
  await mkdir(marker)
  await expect(pendingWindowsInstallation(store, executable, '0.6.7', 'win32')).resolves.toBeNull()
})

test('recovers profile switching after an interruption between moving live to legacy and publishing the link', async () => {
  const { root, store, executable } = await fixture()
  const live = currentCoreProfile(root)
  const source: DesktopRelease = {
    id: 'source',
    version: '0.6.5',
    executable,
    resources: join(root, 'resources'),
    runtimeRoot: join(root, 'runtime'),
    profileRoot: live,
    dataSchema: 1,
    readableDataSchemas: [1],
    schemaVersion: 1,
  }
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await mkdir(join(live, 'nested', 'real-dir'), { recursive: true })
  await writeFile(join(live, 'package.json'), '{"name":"interrupted-profile"}')
  await writeFile(join(live, 'nested', 'real-dir', 'data.txt'), 'legacy-only-payload')
  await symlink(join(live, 'nested', 'real-dir'), join(live, 'nested', 'alias'), linkType)
  await store.save(source)
  await writeFile(join(store.root, 'active'), source.id)

  const installed = windowsInstallationId('0.6.7', token)
  const slotProfile = join(store.slot(installed), 'profile')
  const legacyProfile = join(store.root, 'legacy-profile')
  // Simulate an interruption right after staging completed and live was moved
  // to legacy-profile, before link relocation finished and before selectReleaseProfile published the symlink.
  await mkdir(join(slotProfile, 'nested', 'real-dir'), { recursive: true })
  await writeFile(join(slotProfile, 'package.json'), '{"name":"staged-profile"}')
  await writeFile(join(slotProfile, 'nested', 'real-dir', 'data.txt'), 'staged-new-payload')
  await writeFile(join(store.slot(installed), 'profile-staged'), source.id)
  await rename(live, legacyProfile)
  await writeFile(
    join(legacyProfile, '.wework-profile-relocation.json'),
    JSON.stringify({
      version: 2,
      oldRoots: [live],
      target: legacyProfile,
      txDir: '.wework-profile-relocation-interrupted-legacy',
    })
  )

  await expect(prepareWindowsInstallationProfile(store, root, installed)).resolves.toBeUndefined()
  expect(await realpath(live)).toBe(await realpath(slotProfile))
  await expect(readFile(join(slotProfile, 'package.json'), 'utf8')).resolves.toContain(
    'staged-profile'
  )
  // Retrying installation takeover must relocate legacy-profile before publishing wework-core
  // so legacy-profile's alias stays isolated from the new staged profile.
  await expect(readFile(join(legacyProfile, 'nested', 'alias', 'data.txt'), 'utf8')).resolves.toBe(
    'legacy-only-payload'
  )
  await expect(lstat(join(legacyProfile, '.wework-profile-relocation.json'))).rejects.toMatchObject(
    { code: 'ENOENT' }
  )

  // Also verify recovery if the staged marker and target were missing while legacy holds the source.
  const installedFromLegacy = windowsInstallationId('0.6.8', '134000000000012346')
  const legacyTarget = join(store.slot(installedFromLegacy), 'profile')
  await rm(live, { force: true })
  await expect(
    prepareWindowsInstallationProfile(store, root, installedFromLegacy)
  ).resolves.toBeUndefined()
  expect(await realpath(live)).toBe(await realpath(legacyTarget))
  await expect(readFile(join(legacyTarget, 'package.json'), 'utf8')).resolves.toContain(
    'interrupted-profile'
  )
})
