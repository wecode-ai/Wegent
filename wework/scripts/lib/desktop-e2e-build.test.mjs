// @vitest-environment node

import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, normalize, resolve } from 'node:path'
import { describe, expect, test, vi } from 'vitest'

import {
  assertCodexFreeDesktopBuild,
  assertCodexFreeDesktopLaunch,
  assertCodexFreeInstallation,
  prepareCodexFreeLinuxCheckpoint,
} from './codex-free-installation.mjs'
import { prepareDesktopE2EBuild, resolvePackagedDesktopE2EBuild } from './desktop-e2e-build.mjs'

describe('resolvePackagedDesktopE2EBuild', () => {
  test.each([
    [
      { arch: 'arm64', platform: 'darwin' },
      {
        appBinary:
          '/repo/wework/electron/release/WeWork-darwin-arm64/WeWork.app/Contents/MacOS/WeWork',
        executorBinary:
          '/repo/wework/electron/release/WeWork-darwin-arm64/WeWork.app/Contents/Resources/bin/wegent-executor',
      },
    ],
    [
      { arch: 'x64', platform: 'linux' },
      {
        appBinary: '/repo/wework/electron/release/WeWork-linux-x64/WeWork',
        executorBinary:
          '/repo/wework/electron/release/WeWork-linux-x64/resources/bin/wegent-executor',
      },
    ],
    [
      { arch: 'x64', platform: 'win32' },
      {
        appBinary: '/repo/wework/electron/release/WeWork-win32-x64/WeWork.exe',
        executorBinary:
          '/repo/wework/electron/release/WeWork-win32-x64/resources/bin/wegent-executor.exe',
      },
    ],
  ])('resolves the packaged binaries for $platform-$arch', (runtime, expected) => {
    expect(resolvePackagedDesktopE2EBuild('/repo/wework', runtime)).toEqual({
      appBinary: normalize(expected.appBinary),
      executorBinary: normalize(expected.executorBinary),
    })
  })
})

describe('prepareDesktopE2EBuild', () => {
  test('builds and validates both binaries when no prebuilt paths are configured', async () => {
    const runBuild = vi.fn()
    const checkAccess = vi.fn()

    await expect(
      prepareDesktopE2EBuild({
        checkAccess,
        environment: {},
        runBuild,
        runtime: { arch: 'arm64', platform: 'darwin' },
        weworkDir: '/repo/wework',
      })
    ).resolves.toEqual({
      appBinary: normalize(
        '/repo/wework/electron/release/WeWork-darwin-arm64/WeWork.app/Contents/MacOS/WeWork'
      ),
      executorBinary: normalize(
        '/repo/wework/electron/release/WeWork-darwin-arm64/WeWork.app/Contents/Resources/bin/wegent-executor'
      ),
    })
    expect(runBuild).toHaveBeenCalledOnce()
    expect(checkAccess).toHaveBeenCalledTimes(2)
    expect(checkAccess).toHaveBeenCalledWith(expect.any(String), constants.X_OK)
  })

  test('reuses and validates a complete configured build without rebuilding', async () => {
    const runBuild = vi.fn()
    const checkAccess = vi.fn()

    await expect(
      prepareDesktopE2EBuild({
        checkAccess,
        environment: {
          WEWORK_E2E_APP_BIN: '/tmp/WeWork',
          WEWORK_E2E_EXECUTOR_BIN: '/tmp/wegent-executor',
        },
        runBuild,
        weworkDir: '/repo/wework',
      })
    ).resolves.toEqual({
      appBinary: resolve('/tmp/WeWork'),
      executorBinary: resolve('/tmp/wegent-executor'),
    })
    expect(runBuild).not.toHaveBeenCalled()
    expect(checkAccess).toHaveBeenCalledTimes(2)
  })

  test('rejects a partial configured build instead of mixing unrelated binaries', async () => {
    await expect(
      prepareDesktopE2EBuild({
        environment: { WEWORK_E2E_APP_BIN: '/tmp/WeWork' },
        runBuild: vi.fn(),
        weworkDir: '/repo/wework',
      })
    ).rejects.toThrow('WEWORK_E2E_APP_BIN and WEWORK_E2E_EXECUTOR_BIN must be configured together')
  })

  test('fails when the build command does not produce an executable application', async () => {
    const checkAccess = vi.fn(async path => {
      if (basename(path) === 'WeWork') throw new Error('missing')
    })

    await expect(
      prepareDesktopE2EBuild({
        checkAccess,
        environment: {},
        runBuild: vi.fn(),
        runtime: { arch: 'x64', platform: 'linux' },
        weworkDir: '/repo/wework',
      })
    ).rejects.toThrow(
      `Wework desktop E2E application is not executable: ${normalize('/repo/wework/electron/release/WeWork-linux-x64/WeWork')}`
    )
  })
})

describe('Codex-free Windows installation', () => {
  test('rejects a packaged Windows command shim missing from components.json', async () => {
    const resources = await mkdtemp(join(tmpdir(), 'codex-free-windows-bundle-'))
    try {
      await mkdir(join(resources, 'bin'))
      await writeFile(join(resources, 'components.json'), JSON.stringify({ components: {} }))
      const shim = join(resources, 'bin', 'codex.bat')
      await writeFile(shim, '@echo off')
      await expect(assertCodexFreeInstallation(resources, {}, 'linux')).rejects.toThrow(
        `bundled Codex asset at ${shim}`
      )
    } finally {
      await rm(resources, { recursive: true, force: true })
    }
  })

  test.each([
    ['USERPROFILE', ['AppData', 'Roaming', 'npm', 'codex.cmd']],
    ['USERPROFILE', ['.cargo', 'bin', 'codex.exe']],
    ['LOCALAPPDATA', ['npm', 'codex.com']],
  ])('rejects a native fallback outside PATH in %s/%j', async (rootVariable, segments) => {
    const root = await mkdtemp(join(tmpdir(), 'codex-free-windows-fallback-'))
    try {
      const resources = join(root, 'resources')
      const environment = {
        PATH: join(root, 'clean-path'),
        USERPROFILE: join(root, 'user'),
        LOCALAPPDATA: join(root, 'local'),
      }
      const fallback = join(environment[rootVariable], ...segments)
      await mkdir(resources)
      await mkdir(environment.PATH)
      await mkdir(dirname(fallback), { recursive: true })
      await writeFile(join(resources, 'components.json'), JSON.stringify({ components: {} }))
      await writeFile(fallback, 'installed Codex launcher')
      await expect(assertCodexFreeInstallation(resources, environment, 'win32')).rejects.toThrow(
        `system fallback executable at ${fallback}`
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe.runIf(process.platform !== 'win32')('Final Codex-free desktop launch', () => {
  test('validates the app copy, final environment and resolved overrides on each launch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-free-launch-'))
    try {
      const appBinary = join(root, 'app-copy', 'WeWork')
      const resources = join(dirname(appBinary), 'resources')
      const bundledExecutor = join(resources, 'bin', 'wegent-executor')
      const replacementExecutor = join(root, 'external-executor')
      const executorLink = join(root, 'executor-link')
      const userData = join(root, 'desktop-user-data')
      const environment = { WEWORK_USER_DATA_DIR: userData, PATH: join(root, 'clean-path') }
      await mkdir(dirname(bundledExecutor), { recursive: true })
      await mkdir(environment.PATH)
      await writeFile(appBinary, 'app')
      await writeFile(bundledExecutor, 'executor')
      await writeFile(replacementExecutor, 'external executor')
      await symlink(bundledExecutor, executorLink)
      await writeFile(
        join(resources, 'components.json'),
        JSON.stringify({
          components: { executor: { path: 'bin/wegent-executor' } },
        })
      )

      const launch = (overrides = {}) =>
        assertCodexFreeDesktopLaunch(appBinary, { ...environment, ...overrides }, 'linux')
      await expect(launch()).resolves.toBeUndefined()
      await expect(
        assertCodexFreeDesktopBuild(
          { appBinary, executorBinary: replacementExecutor },
          environment,
          'linux'
        )
      ).rejects.toThrow('requires the Executor packaged in the same app')
      await expect(
        assertCodexFreeDesktopBuild(
          { appBinary, executorBinary: bundledExecutor },
          { ...environment, CODEX_BIN: '/fixture/codex' },
          'linux'
        )
      ).rejects.toThrow('requires no Codex executable override')
      await expect(launch({ WEWORK_EXECUTOR_PATH: executorLink })).resolves.toBeUndefined()
      for (const key of [
        'WEWORK_EXECUTOR_PATH',
        'WEWORK_EXECUTOR_SIDECAR',
        'WEGENT_EXECUTOR_BINARY',
      ]) {
        await expect(launch({ [key]: replacementExecutor })).rejects.toThrow(
          `requires the packaged Executor in ${key}`
        )
      }
      await expect(launch({ CODEX_BINARY_PATH: '/external/codex' })).rejects.toThrow(
        'requires no Codex executable override'
      )

      const customComponents = join(root, 'replacement-component-data')
      const stateFile = join(customComponents, 'managed-components', 'state.json')
      await mkdir(dirname(stateFile), { recursive: true })
      await writeFile(stateFile, JSON.stringify({ pending: { components: { codex: {} } } }))
      await expect(launch({ WEWORK_COMPONENT_DATA_DIRECTORY: customComponents })).rejects.toThrow(
        'cannot use a managed Codex or Executor component'
      )
      await expect(launch()).resolves.toBeUndefined()

      const alias = join(dirname(appBinary), 'AppAlias')
      await symlink(appBinary, alias)
      await expect(assertCodexFreeDesktopLaunch(alias, environment, 'linux')).rejects.toThrow(
        'requires the app and resources in the same package'
      )

      await rm(bundledExecutor)
      await symlink(replacementExecutor, bundledExecutor)
      await expect(launch()).rejects.toThrow('requires the Executor packaged in the same app')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe.runIf(process.platform !== 'win32')('Linux Core ACP checkpoint installation', () => {
  async function createInstallation(verify) {
    const root = await mkdtemp(join(tmpdir(), 'codex-free-installation-test-'))
    try {
      const app = join(root, 'source')
      const resources = join(app, 'resources')
      const codex = join(resources, 'codex')
      const manifest = {
        components: {
          codex: { path: 'codex', sha256: 'codex-hash' },
          executor: { path: 'bin/wegent-executor', sha256: 'executor-hash' },
        },
      }
      const environment = {
        PATH: join(root, 'path'),
        WEWORK_E2E_APP_BIN: join(app, 'WeWork'),
        WEWORK_E2E_EXECUTOR_BIN: join(resources, 'bin', 'wegent-executor'),
        WEWORK_E2E_CODEX_BIN: join(root, 'external-codex'),
        CODEX_BINARY_PATH: '/explicit/codex',
        CODEX_BIN: '/explicit/alias',
      }
      await mkdir(join(resources, 'bin'), { recursive: true })
      await mkdir(codex)
      await mkdir(environment.PATH)
      await writeFile(environment.WEWORK_E2E_APP_BIN, 'app')
      await writeFile(environment.WEWORK_E2E_EXECUTOR_BIN, 'executor')
      await writeFile(join(codex, 'package'), 'bundled Codex')
      await writeFile(join(resources, 'bin', 'codex'), 'bundled launcher')
      await writeFile(join(resources, 'components.json'), JSON.stringify(manifest))
      await verify({
        root,
        resources,
        codex,
        environment,
        manifest,
        destination: join(root, 'copy'),
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  test('runs without Codex and leaves the shared installation and environment intact', async () => {
    await createInstallation(async ({ resources, codex, environment, manifest, destination }) => {
      const scoped = await prepareCodexFreeLinuxCheckpoint(environment, destination)
      expect(scoped).toEqual({
        PATH: environment.PATH,
        WEWORK_E2E_APP_BIN: join(destination, 'WeWork'),
        WEWORK_E2E_EXECUTOR_BIN: join(destination, 'resources', 'bin', 'wegent-executor'),
        WEWORK_E2E_WITHOUT_CODEX: '1',
      })
      expect(environment.CODEX_BIN).toBe('/explicit/alias')
      expect(environment.WEWORK_E2E_CODEX_BIN).toBeTruthy()
      const copy = join(destination, 'resources')
      await expect(access(join(copy, 'codex'))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(access(join(copy, 'bin', 'codex'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(JSON.parse(await readFile(join(copy, 'components.json'), 'utf8'))).toEqual({
        components: { executor: manifest.components.executor },
      })
      expect(JSON.parse(await readFile(join(resources, 'components.json'), 'utf8'))).toEqual(
        manifest
      )
      expect(await readFile(join(codex, 'package'), 'utf8')).toBe('bundled Codex')
      await writeFile(scoped.WEWORK_E2E_EXECUTOR_BIN, 'copy only')
      expect(await readFile(environment.WEWORK_E2E_EXECUTOR_BIN, 'utf8')).toBe('executor')
    })
  })

  test('rejects links into the removed component and Codex on PATH', async () => {
    await createInstallation(async ({ resources, environment, destination, root }) => {
      await symlink('codex/package', join(resources, 'hidden-codex-link'))
      await expect(prepareCodexFreeLinuxCheckpoint(environment, destination)).rejects.toThrow(
        'escaping package link'
      )
      await rm(join(resources, 'hidden-codex-link'))
      await writeFile(join(environment.PATH, 'codex'), '#!/bin/sh\nexit 0', { mode: 0o755 })
      await expect(
        prepareCodexFreeLinuxCheckpoint(environment, join(root, 'other-copy'))
      ).rejects.toThrow('without Codex on PATH')
    })
  })
})
