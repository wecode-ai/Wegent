import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  resolveAllowedMacApplicationPath,
  resolveContainedMacBundleFilePath,
} from './mac-application-icon-path.js'

describe.skipIf(process.platform === 'win32')('macOS application icon paths', () => {
  test('rejects an application symlink that resolves outside approved roots', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-mac-icon-policy-'))
    const allowedRoot = join(directory, 'Applications')
    const outsideApplication = join(directory, 'Downloads', 'Zed.app')
    const linkedApplication = join(allowedRoot, 'Zed.app')
    try {
      await mkdir(outsideApplication, { recursive: true })
      await mkdir(allowedRoot, { recursive: true })
      await symlink(outsideApplication, linkedApplication, 'dir')

      await expect(
        resolveAllowedMacApplicationPath(linkedApplication, {
          homeDirectory: directory,
          allowedRoots: [allowedRoot],
        })
      ).resolves.toBeNull()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('allows a bundled file inside the app but rejects a linked resource escape', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-mac-icon-policy-'))
    const allowedRoot = join(directory, 'Applications')
    const applicationPath = join(allowedRoot, 'Zed.app')
    const infoPlistPath = join(applicationPath, 'Contents', 'Info.plist')
    const iconPath = join(applicationPath, 'Contents', 'Resources', 'AppIcon.icns')
    const outsideIconPath = join(directory, 'Downloads', 'AppIcon.icns')
    try {
      await mkdir(join(applicationPath, 'Contents', 'Resources'), { recursive: true })
      await mkdir(join(directory, 'Downloads'), { recursive: true })
      await writeFile(infoPlistPath, '<plist />')
      await writeFile(outsideIconPath, 'outside')
      await symlink(outsideIconPath, iconPath, 'file')

      const realApplicationPath = await resolveAllowedMacApplicationPath(applicationPath, {
        homeDirectory: directory,
        allowedRoots: [allowedRoot],
      })
      expect(realApplicationPath).toBe(await realpath(applicationPath))
      await expect(
        resolveContainedMacBundleFilePath(realApplicationPath!, 'Contents', 'Info.plist')
      ).resolves.toBe(await realpath(infoPlistPath))
      await expect(
        resolveContainedMacBundleFilePath(
          realApplicationPath!,
          'Contents',
          'Resources',
          'AppIcon.icns'
        )
      ).resolves.toBeNull()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
