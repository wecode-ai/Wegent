import { access, lstat, mkdir, realpath, rename } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { atomicReleaseWrite, optionalText, type ReleaseStore } from './release-store.js'
import {
  cloneReleaseProfile,
  currentCoreProfile,
  resumePendingProfileRelocation,
  selectReleaseProfile,
} from './release-profile.js'
import { removePhysicalRelease } from './physical-release-files.js'
import { recordReleaseDiagnostic } from './release-diagnostics.js'

const STAGED_PROFILE_MARKER = 'profile-staged'

/** The marker belongs to the physical installer entry, never to an online-update slot. */
export async function pendingWindowsInstallation(
  store: ReleaseStore,
  executable: string,
  version: string,
  platform = process.platform
): Promise<string | null> {
  if (platform !== 'win32') return null
  const markerPath = join(dirname(executable), 'wework-installed-release')
  let marker: string | null
  try {
    marker = await optionalText(markerPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'READ_FAILED'
    recordReleaseDiagnostic('windows-installation-marker-unreadable', { code }, true)
    console.warn('[release] Ignoring unreadable Windows installation marker', { code })
    return null
  }
  if (!marker) return null
  const [installedVersion, token] = marker.split(/\r?\n/)
  if (installedVersion !== version) return null
  if (!token || !/^\d{15,20}$/.test(token)) {
    recordReleaseDiagnostic('windows-installation-marker-invalid', { version }, true)
    console.warn('[release] Ignoring invalid Windows installation marker', { version })
    return null
  }
  try {
    if ((await optionalText(join(store.root, 'windows-installation'))) === token) return null
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'READ_FAILED'
    recordReleaseDiagnostic('windows-installation-ack-unreadable', { code }, true)
    console.warn('[release] Ignoring unreadable Windows installation acknowledgement', { code })
    return null
  }
  return token
}

export const windowsInstallationId = (version: string, token: string): string =>
  `installed-${version}-${token}`

export async function prepareWindowsInstallationProfile(
  store: ReleaseStore,
  dataDirectory: string,
  installationId: string
): Promise<void> {
  if (await store.activation()) throw new Error('The previous update still requires recovery')
  const active = await store.active()
  if (!active || active.id === installationId) return
  const slotRoot = store.slot(installationId)
  const target = join(slotRoot, 'profile')
  const stagedMarker = join(slotRoot, STAGED_PROFILE_MARKER)
  const staging = join(slotRoot, 'profile.staging')
  const live = currentCoreProfile(dataDirectory)
  const legacy = join(store.root, 'legacy-profile')
  const slotLegacy = join(slotRoot, 'legacy-profile')
  const [selected, staged] = await Promise.all([physicalPath(live), physicalPath(target)])
  if (selected && selected === staged) return
  const hasCompleteTarget =
    (await optionalText(stagedMarker)) === active.id && (await hasProfileManifest(target))
  if (!hasCompleteTarget) {
    const source = await resolveInstallationProfileSource({
      source: active.profileRoot,
      live,
      fallbacks: [legacy, slotLegacy, target],
    })
    if (resolve(source) !== resolve(target)) {
      // Stage into a sibling directory so an interrupted retry never deletes the
      // last valid profile copy before replacement succeeds. Anchor internal
      // relative directory links to the post-rename target path.
      await cloneReleaseProfile(source, staging, { finalDestination: target })
      await removePhysicalRelease(target)
      await rename(staging, target)
    }
    await atomicReleaseWrite(stagedMarker, active.id)
  }
  const [hasLegacy, hasLive] = await Promise.all([entryExists(legacy), entryExists(live)])
  if (hasLegacy && !hasLive) await resumePendingProfileRelocation(legacy)
  const baseline = hasLegacy ? slotLegacy : legacy
  await selectReleaseProfile(dataDirectory, target, baseline)
}

export async function acknowledgeWindowsInstallation(store: ReleaseStore, token: string) {
  await mkdir(store.root, { recursive: true, mode: 0o700 })
  await atomicReleaseWrite(join(store.root, 'windows-installation'), token)
}

async function physicalPath(path: string): Promise<string | null> {
  return realpath(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
}

async function entryExists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  )
}

async function hasProfileManifest(directory: string): Promise<boolean> {
  return access(join(directory, 'package.json')).then(
    () => true,
    error => {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return false
      throw error
    }
  )
}

async function resolveInstallationProfileSource(options: {
  source: string
  live: string
  fallbacks: readonly string[]
}): Promise<string> {
  if (await hasProfileManifest(options.source)) return options.source
  if (resolve(options.source) === resolve(options.live)) {
    for (const candidate of options.fallbacks) {
      if (await hasProfileManifest(candidate)) return candidate
    }
  }
  throw new Error(`Installed release profile source is missing: ${options.source}`)
}
